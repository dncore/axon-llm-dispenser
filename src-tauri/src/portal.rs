//! 「AI 应用门户」对接:飞书扫码登录 → 读取个人 API Key;带会话读取模型价格(输入/输出 每 1M tokens)。
//!
//! 门户地址与域名不在仓库里硬编码:由构建期注入(BRAND.portalUrl)/用户在弹窗里填写后传入。
//! 登录走系统内嵌 webview:门户登录页的飞书授权地址由登录页 HTML 现场解析(`手动登录` 链接),
//! 扫码完成后在门户页面同源调用 `/api/tops/user/api-key` 取 Key,经回环 HTTP 回传给本进程;
//! 同时把 UID 会话(31 天)落盘,后续可静默取 Key、静默刷新价格而不用再扫码。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// 门户登录窗口的标签(关闭它=取消登录;事件拦截里按这个标签放行关闭)。
pub const LOGIN_WINDOW_LABEL: &str = "portal-login";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(240);
const POLL_INTERVAL_MS: u64 = 1200;

const SESSION_FILE: &str = "portal-session.json";
const PRICING_CACHE_FILE: &str = "portal-pricing-cache.json";

/// 门户模型价格:每 1M tokens(单位由门户定义,界面按门户值原样展示)。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ModelPrice {
    pub input: f64,
    pub output: f64,
}

/// 落盘的门户会话(只存 UID;API Key 只进连接配置,不在这里重复存)。
#[derive(Debug, Clone, Serialize, Deserialize)]
struct PortalSession {
    portal: String,
    uid: String,
    saved_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PricingCache {
    portal: String,
    fetched_at: String,
    source: String,
    models: std::collections::BTreeMap<String, ModelPrice>,
}

// ---------------------------------------------------------------------------
// 纯函数(可单测)
// ---------------------------------------------------------------------------

/// 归一门户地址:允许只写 `host:port`;只保留 `scheme://host[:port]`(去掉路径/查询/末尾斜杠)。
pub fn normalize_portal_base(raw: &str) -> Result<String, String> {
    let t = raw.trim();
    if t.is_empty() {
        return Err("请填写门户地址".to_string());
    }
    let with_scheme = if t.contains("://") { t.to_string() } else { format!("http://{t}") };
    let url = tauri::Url::parse(&with_scheme).map_err(|e| format!("门户地址无效: {e}"))?;
    let host = url.host_str().ok_or_else(|| "门户地址缺少主机名".to_string())?;
    let scheme = url.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("门户地址只支持 http(s)".to_string());
    }
    let mut out = format!("{scheme}://{host}");
    if let Some(port) = url.port() {
        out.push_str(&format!(":{port}"));
    }
    Ok(out)
}

/// 从门户登录页 HTML 里解析「飞书授权地址」:
/// 优先拿页面上的 `手动登录` 链接(已经是带 client_id/redirect_uri 的完整 authorize URL);
/// 拿不到时用页面里的 `appID: "cli_…"` 拼一个(OAuth 回调固定为 `{base}/feishu/auth/callback`)。
pub fn discover_auth_url(html: &str, base: &str) -> Option<String> {
    // 1) 页面里的完整 authorize 链接(HTML 里 & 会写成 &amp;)
    if let Some(pos) = html.find("accounts.feishu.cn/open-apis/authen/v1/authorize") {
        let start = html[..pos].rfind("https://").map(|i| i)?;
        let rest = &html[start..];
        let end = rest
            .find(|c: char| c == '"' || c == '\'' || c == '<' || c == ' ' || c == '\n')
            .unwrap_or(rest.len());
        let url = rest[..end].replace("&amp;", "&");
        if url.contains("client_id=") || url.contains("app_id=") {
            return Some(url);
        }
    }
    // 2) 回退:用 appID 拼授权地址
    let app_id = extract_app_id(html)?;
    let mut q = vec![
        format!("client_id={app_id}"),
        "response_type=code".to_string(),
        format!("redirect_uri={}", urlencode(&format!("{base}/feishu/auth/callback"))),
        "scope=contact:user.employee_id:readonly".to_string(),
        "prompt=consent".to_string(),
        "state=LOGIN".to_string(),
    ];
    q.sort();
    Some(format!(
        "https://accounts.feishu.cn/open-apis/authen/v1/authorize?{}",
        q.join("&")
    ))
}

fn extract_app_id(html: &str) -> Option<String> {
    // 形如 appID: "cli_xxx" / appId='cli_xxx' / client_id=cli_xxx
    for pat in ["appID:\"", "appID: \"", "app_id=\"", "client_id="] {
        if let Some(i) = html.find(pat) {
            let rest = &html[i + pat.len()..];
            let end = rest
                .find(|c: char| c == '&' || c == '"' || c == '\'' || c == '<' || c == ' ' || c == '\n')
                .unwrap_or(rest.len());
            let id = rest[..end].trim();
            if id.starts_with("cli_") && id.len() > 4 {
                return Some(id.to_string());
            }
        }
    }
    None
}

fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// 从门户 `/api/tops/user/api-key` 的响应里取 API Key(兼容几种字段名与 data 包裹)。
pub fn extract_api_key(v: &Value) -> Option<String> {
    fn pick(v: &Value) -> Option<String> {
        for k in ["api_key", "apiKey", "key"] {
            if let Some(s) = v.get(k).and_then(|x| x.as_str()) {
                let t = s.trim();
                if !t.is_empty() {
                    return Some(t.to_string());
                }
            }
        }
        None
    }
    pick(v).or_else(|| v.get("data").and_then(pick))
}

/// 从 `document.cookie` 字符串里取 UID 会话值。
pub fn extract_uid(cookie: &str) -> Option<String> {
    for part in cookie.split(';') {
        let part = part.trim();
        let Some((k, v)) = part.split_once('=') else { continue };
        if k.eq_ignore_ascii_case("UID") {
            let v = v.trim();
            if v.len() >= 4 && v.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.') {
                return Some(v.to_string());
            }
        }
    }
    None
}

fn as_f64(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

fn find_price(container: &Value, keys: &[&str]) -> Option<f64> {
    let obj = container.as_object()?;
    for k in keys {
        if let Some(v) = obj.get(*k) {
            if let Some(n) = as_f64(v) {
                return Some(n);
            }
        }
    }
    None
}

const INPUT_KEYS: [&str; 7] = [
    "input_price_per_1m_tokens",
    "input_price",
    "inputPrice",
    "input_cost",
    "price_input",
    "prompt_price",
    "input_cost_per_1m_tokens",
];
const OUTPUT_KEYS: [&str; 7] = [
    "output_price_per_1m_tokens",
    "output_price",
    "outputPrice",
    "output_cost",
    "price_output",
    "completion_price",
    "output_cost_per_1m_tokens",
];

fn price_of_item(item: &Value) -> Option<ModelPrice> {
    let mut input = find_price(item, &INPUT_KEYS);
    let mut output = find_price(item, &OUTPUT_KEYS);
    // 常见嵌套:pricing / price / cost: { input, output }
    for sub in ["pricing", "price", "cost"] {
        if let Some(inner) = item.get(sub) {
            if input.is_none() {
                input = find_price(inner, &["input", "in", "prompt", "input_price", "inputPrice"]);
            }
            if output.is_none() {
                output = find_price(inner, &["output", "out", "completion", "output_price", "outputPrice"]);
            }
        }
    }
    let input = input?;
    let output = output?;
    Some(ModelPrice { input, output })
}

fn id_of_item(item: &Value) -> Option<String> {
    for k in ["model_id", "id", "model", "name", "model_name", "modelId"] {
        if let Some(s) = item.get(k).and_then(|v| v.as_str()) {
            let t = s.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    None
}

/// 把门户返回的 JSON 解析成 `模型 id → 价格`:
/// 兼容顶层数组 / `data` 数组 / `models` 数组 / `data.models` 数组 / 以模型 id 为键的对象。
pub fn parse_pricing(json: &Value) -> Vec<(String, ModelPrice)> {
    fn add(
        out: &mut Vec<(String, ModelPrice)>,
        seen: &mut std::collections::HashSet<String>,
        id: String,
        p: ModelPrice,
    ) {
        if seen.insert(id.clone()) {
            out.push((id, p));
        }
    }
    fn visit_array(
        arr: &[Value],
        out: &mut Vec<(String, ModelPrice)>,
        seen: &mut std::collections::HashSet<String>,
    ) {
        for item in arr {
            if let (Some(id), Some(p)) = (id_of_item(item), price_of_item(item)) {
                add(out, seen, id, p);
            }
        }
    }
    fn visit_object(
        obj: &serde_json::Map<String, Value>,
        out: &mut Vec<(String, ModelPrice)>,
        seen: &mut std::collections::HashSet<String>,
    ) {
        for (k, v) in obj {
            if let Some(p) = price_of_item(v) {
                add(out, seen, k.clone(), p);
            }
        }
    }

    let mut out: Vec<(String, ModelPrice)> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    if let Some(arr) = json.as_array() {
        visit_array(arr, &mut out, &mut seen);
    } else if let Some(obj) = json.as_object() {
        for key in ["data", "models", "items", "list", "results"] {
            match obj.get(key) {
                Some(Value::Array(arr)) => visit_array(arr, &mut out, &mut seen),
                Some(Value::Object(m)) => visit_object(m, &mut out, &mut seen),
                _ => {}
            }
        }
        // data 里再包一层(如 {data:{models:[...]}})
        if let Some(Value::Object(data)) = obj.get("data") {
            for key in ["models", "items", "list", "results"] {
                if let Some(Value::Array(arr)) = data.get(key) {
                    visit_array(arr, &mut out, &mut seen);
                }
            }
        }
        if out.is_empty() {
            visit_object(obj, &mut out, &mut seen);
        }
    }
    out
}

/// 注入到门户页面里的探测脚本:同源请求 `/api/tops/user/api-key`,
/// 有 Key 就把 {api_key, cookie, href} POST 回本进程的回环地址。只用同源门户与本机回环地址。
pub fn capture_script(portal_host: &str, port: u16, nonce: &str) -> String {
    let host = serde_json::to_string(portal_host).unwrap_or_else(|_| "\"\"".into());
    // nonce 只允许字母数字(URL 路径里直接用,不加引号)
    let nonce: String = nonce.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    format!(
        r#"(function(){{
  try {{
    var host = String(location.hostname || "").toLowerCase();
    var want = {host};
    if (!want || host !== want) return;
    if (window.__axonPortalProbe) return;
    window.__axonPortalProbe = true;
    fetch("/api/tops/user/api-key", {{ credentials: "same-origin", headers: {{ "Accept": "application/json" }} }})
      .then(function (r) {{ return r.ok ? r.json() : null; }})
      .then(function (j) {{
        if (!j) {{ window.__axonPortalProbe = false; return; }}
        var k = j.api_key || j.apiKey || j.key || (j.data && (j.data.api_key || j.data.apiKey || j.data.key)) || "";
        if (!k) {{ window.__axonPortalProbe = false; return; }}
        return fetch("http://127.0.0.1:{port}/portal-capture/{nonce}", {{
          method: "POST",
          headers: {{ "Content-Type": "text/plain" }},
          body: JSON.stringify({{ api_key: k, cookie: document.cookie, href: String(location.href) }})
        }}).then(function () {{}}, function () {{ window.__axonPortalProbe = false; }});
      }})
      .catch(function () {{ window.__axonPortalProbe = false; }});
  }} catch (e) {{ window.__axonPortalProbe = false; }}
}})();"#,
        host = host,
        port = port,
        nonce = nonce,
    )
}

/// 门户模型价格候选接口(不同部署版本路径可能不同,按序探测,取第一个能解析出价格的)。
pub const PRICING_PATHS: [&str; 14] = [
    "/api/tops/models",
    "/api/tops/model-center/models",
    "/api/tops/models/pricing",
    "/api/tops/models/prices",
    "/api/tops/models/price",
    "/api/tops/model-prices",
    "/api/tops/model_prices",
    "/api/tops/model-pricing",
    "/api/tops/model_pricing",
    "/api/tops/pricing",
    "/api/tops/prices",
    "/api/tops/catalog/models",
    "/api/tops/model-list",
    "/api/tops/user/models",
];

// ---------------------------------------------------------------------------
// 会话 / 缓存文件
// ---------------------------------------------------------------------------

fn cfg_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_config_dir().map_err(|e| e.to_string())
}

fn session_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(cfg_dir(app)?.join(SESSION_FILE))
}

fn pricing_cache_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(cfg_dir(app)?.join(PRICING_CACHE_FILE))
}

fn write_private(path: &std::path::Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(path, content).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn load_session(app: &AppHandle) -> Option<PortalSession> {
    let p = session_path(app).ok()?;
    let raw = std::fs::read_to_string(p).ok()?;
    serde_json::from_str(&raw).ok()
}

fn save_session(app: &AppHandle, s: &PortalSession) -> Result<(), String> {
    let p = session_path(app)?;
    write_private(&p, &serde_json::to_string_pretty(s).map_err(|e| e.to_string())?)
}

fn load_pricing_cache(app: &AppHandle) -> Option<PricingCache> {
    let p = pricing_cache_path(app).ok()?;
    let raw = std::fs::read_to_string(p).ok()?;
    serde_json::from_str(&raw).ok()
}

fn save_pricing_cache(app: &AppHandle, c: &PricingCache) -> Result<(), String> {
    let p = pricing_cache_path(app)?;
    write_private(&p, &serde_json::to_string_pretty(c).map_err(|e| e.to_string())?)
}

fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339()
}

// ---------------------------------------------------------------------------
// HTTP(在 spawn_blocking 里跑,ureq 是阻塞的)
// ---------------------------------------------------------------------------

fn http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .try_proxy_from_env(false)
        .timeout(Duration::from_secs(15))
        .build()
}

/// 取门户登录页并解析出飞书授权地址。
fn fetch_auth_url(base: &str) -> Result<String, String> {
    let url = format!("{base}/feishu/login");
    let resp = http_agent()
        .get(&url)
        .set("Accept", "text/html")
        .call()
        .map_err(|e| format!("访问门户失败: {e}"))?;
    let html = resp.into_string().map_err(|e| e.to_string())?;
    discover_auth_url(&html, base).ok_or_else(|| "门户登录页里找不到飞书授权入口".to_string())
}

/// 带 UID 会话调门户:取 API Key(静默刷新用;会话失效返回 None)。
fn fetch_key(portal: &str, uid: &str) -> Option<String> {
    let url = format!("{}/api/tops/user/api-key", portal.trim_end_matches('/'));
    let resp = http_agent()
        .get(&url)
        .set("Cookie", &format!("UID={uid}"))
        .set("Accept", "application/json")
        .call()
        .ok()?;
    let body = resp.into_string().ok()?;
    let v: Value = serde_json::from_str(&body).ok()?;
    extract_api_key(&v)
}

struct ProbeResult {
    source: Option<String>,
    models: std::collections::BTreeMap<String, ModelPrice>,
    tried: Vec<(String, u16)>,
}

/// 依次探测候选价格接口;返回第一个能解析出价格的。
fn probe_pricing(portal: &str, uid: &str) -> ProbeResult {
    let agent = http_agent();
    let mut tried = Vec::new();
    for path in PRICING_PATHS {
        let url = format!("{}{}", portal.trim_end_matches('/'), path);
        let resp = agent
            .get(&url)
            .set("Cookie", &format!("UID={uid}"))
            .set("Accept", "application/json")
            .call();
        match resp {
            Ok(r) => {
                let status = r.status();
                tried.push((path.to_string(), status));
                let body = r.into_string().unwrap_or_default();
                if let Ok(v) = serde_json::from_str::<Value>(&body) {
                    let rows = parse_pricing(&v);
                    if !rows.is_empty() {
                        let models: std::collections::BTreeMap<String, ModelPrice> = rows.into_iter().collect();
                        return ProbeResult { source: Some(path.to_string()), models, tried };
                    }
                }
            }
            Err(ureq::Error::Status(code, _)) => tried.push((path.to_string(), code)),
            Err(_) => tried.push((path.to_string(), 0)),
        }
    }
    ProbeResult { source: None, models: Default::default(), tried }
}

// ---------------------------------------------------------------------------
// 回环捕获服务(webview 页面把抓到的 Key POST 回来)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct CaptureState {
    nonce: String,
    tx: tokio::sync::mpsc::Sender<String>,
}

async fn capture_handler(
    axum::extract::State(st): axum::extract::State<CaptureState>,
    axum::extract::Path(nonce): axum::extract::Path<String>,
    body: String,
) -> (axum::http::StatusCode, &'static str) {
    if nonce != st.nonce {
        return (axum::http::StatusCode::FORBIDDEN, "bad nonce");
    }
    let _ = st.tx.send(body).await;
    (axum::http::StatusCode::OK, "ok")
}

fn random_hex(n: usize) -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    // 只做回环端口上的防误触 nonce,不要求密码学强度:时间 + 进程号 + 计数混一点
    let mut seed = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)
        ^ ((std::process::id() as u128) << 32);
    let mut out = String::new();
    let hex = b"0123456789abcdef";
    for _ in 0..n {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        out.push(hex[((seed >> 64) % 16) as usize] as char);
    }
    out
}

// ---------------------------------------------------------------------------
// Tauri 命令
// ---------------------------------------------------------------------------

/// 飞书扫码登录:弹出内嵌窗口打开门户的飞书授权页;扫码完成后自动读回 API Key。
/// 返回 `{ apiKey, portal, hasSession }`。用户关闭窗口/超时会返回错误。
#[tauri::command]
pub async fn portal_login(app: AppHandle, portal_base: String) -> Result<Value, String> {
    let base = normalize_portal_base(&portal_base)?;
    let base_for_fetch = base.clone();
    let auth_url = tauri::async_runtime::spawn_blocking(move || fetch_auth_url(&base_for_fetch))
        .await
        .map_err(|e| format!("任务失败: {e}"))??;
    let url = tauri::Url::parse(&auth_url).map_err(|e| format!("授权地址无效: {e}"))?;
    let portal_host = tauri::Url::parse(&base)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_lowercase()))
        .unwrap_or_default();

    // 关掉上一次残留的登录窗口
    if let Some(w) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
        let _ = w.close();
    }

    // 在主线城创建登录窗口
    let (win_tx, win_rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let app_for_win = app.clone();
    let url_for_win = url.clone();
    app.run_on_main_thread(move || {
        let res = WebviewWindowBuilder::new(&app_for_win, LOGIN_WINDOW_LABEL, WebviewUrl::External(url_for_win))
            .title("飞书扫码登录 · Axon")
            .inner_size(520.0, 760.0)
            .min_inner_size(420.0, 560.0)
            .center()
            .build()
            .map(|_| ())
            .map_err(|e| e.to_string());
        let _ = win_tx.send(res);
    })
    .map_err(|e| e.to_string())?;
    win_rx.await.map_err(|e| e.to_string())??;

    // 回环捕获服务(随机端口 + nonce 路径)
    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(1);
    let nonce = random_hex(24);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| format!("回环端口绑定失败: {e}"))?;
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    let router = axum::Router::new()
        .route("/portal-capture/:nonce", axum::routing::post(capture_handler))
        .with_state(CaptureState { nonce: nonce.clone(), tx });
    let server = tauri::async_runtime::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let script = capture_script(&portal_host, port, &nonce);
    let started = std::time::Instant::now();
    let mut payload: Option<String> = None;
    let mut failure: Option<String> = None;

    loop {
        let Some(win) = app.get_webview_window(LOGIN_WINDOW_LABEL) else {
            failure = Some("登录窗口已关闭".to_string());
            break;
        };
        let _ = win.eval(script.clone());
        tokio::select! {
            got = rx.recv() => {
                if let Some(body) = got {
                    payload = Some(body);
                    break;
                }
            }
            _ = tokio::time::sleep(Duration::from_millis(POLL_INTERVAL_MS)) => {}
        }
        if started.elapsed() > LOGIN_TIMEOUT {
            failure = Some("登录超时,请重试".to_string());
            break;
        }
    }

    server.abort();
    if let Some(w) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
        let _ = w.close();
    }

    if let Some(err) = failure {
        return Err(err);
    }
    let body = payload.unwrap_or_default();
    let v: Value = serde_json::from_str(&body).map_err(|_| "门户回传数据无效".to_string())?;
    let api_key = extract_api_key(&v).ok_or_else(|| "门户没有返回 API Key".to_string())?;
    let uid = v.get("cookie").and_then(|c| c.as_str()).and_then(extract_uid);
    let mut has_session = false;
    if let Some(uid) = uid {
        if save_session(&app, &PortalSession { portal: base.clone(), uid, saved_at: now_rfc3339() }).is_ok() {
            has_session = true;
        }
    }
    Ok(json!({
        "apiKey": api_key,
        "portal": base,
        "hasSession": has_session,
    }))
}

/// 用已存会话静默取 Key(不用再扫码);没有会话/会话过期返回 null。
#[tauri::command]
pub async fn portal_key(app: AppHandle, portal_base: String) -> Result<Option<String>, String> {
    let base = normalize_portal_base(&portal_base)?;
    let Some(s) = load_session(&app) else { return Ok(None) };
    if s.portal != base {
        return Ok(None);
    }
    let uid = s.uid.clone();
    let key = tauri::async_runtime::spawn_blocking(move || fetch_key(&base, &uid))
        .await
        .map_err(|e| e.to_string())?;
    Ok(key)
}

/// 读门户模型价格(输入/输出 每 1M tokens)。
/// `refresh=false` 时优先返回 24h 内的本地缓存;无缓存/强制刷新时用已存会话实时拉。
/// 返回 `{ ok, models: { id: { input, output } }, source?, fetchedAt?, cached?, error?, tried? }`。
#[tauri::command]
pub async fn portal_pricing(
    app: AppHandle,
    portal_base: String,
    refresh: Option<bool>,
) -> Result<Value, String> {
    let base = normalize_portal_base(&portal_base)?;
    let refresh = refresh.unwrap_or(false);
    if !refresh {
        if let Some(c) = load_pricing_cache(&app) {
            if c.portal == base && !c.models.is_empty() {
                return Ok(json!({
                    "ok": true,
                    "cached": true,
                    "models": c.models,
                    "source": c.source,
                    "fetchedAt": c.fetched_at,
                }));
            }
        }
    }
    let Some(s) = load_session(&app) else {
        return Ok(json!({ "ok": false, "error": "no-session" }));
    };
    if s.portal != base {
        return Ok(json!({ "ok": false, "error": "no-session" }));
    }
    let uid = s.uid.clone();
    let base_for_probe = base.clone();
    let res = tauri::async_runtime::spawn_blocking(move || probe_pricing(&base_for_probe, &uid))
        .await
        .map_err(|e| e.to_string())?;
    if res.models.is_empty() {
        let tried: Vec<Value> = res.tried.into_iter().map(|(p, c)| json!({"path": p, "status": c})).collect();
        return Ok(json!({ "ok": false, "error": "pricing endpoint not found", "tried": tried }));
    }
    let fetched_at = now_rfc3339();
    let cache = PricingCache {
        portal: base.clone(),
        fetched_at: fetched_at.clone(),
        source: res.source.clone().unwrap_or_default(),
        models: res.models.clone(),
    };
    let _ = save_pricing_cache(&app, &cache);
    Ok(json!({
        "ok": true,
        "cached": false,
        "models": res.models,
        "source": res.source,
        "fetchedAt": fetched_at,
    }))
}

/// 退出门户登录(删掉会话与价格缓存)。
#[tauri::command]
pub fn portal_logout(app: AppHandle) -> Result<(), String> {
    if let Ok(p) = session_path(&app) {
        let _ = std::fs::remove_file(p);
    }
    if let Ok(p) = pricing_cache_path(&app) {
        let _ = std::fs::remove_file(p);
    }
    Ok(())
}

/// 门户会话状态(连接管理里显示「已登录/未登录」)。
#[tauri::command]
pub fn portal_status(app: AppHandle, portal_base: Option<String>) -> Result<Value, String> {
    let base = portal_base
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .and_then(|s| normalize_portal_base(s).ok());
    match load_session(&app) {
        Some(s) => {
            let matches = base.map(|b| b == s.portal).unwrap_or(true);
            Ok(json!({
                "hasSession": matches,
                "portal": s.portal,
                "savedAt": s.saved_at,
            }))
        }
        None => Ok(json!({ "hasSession": false })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_portal_base_shapes() {
        assert_eq!(normalize_portal_base("portal.example:8090").unwrap(), "http://portal.example:8090");
        assert_eq!(normalize_portal_base("http://portal.example:8090/portal/?lang=zh-CN").unwrap(), "http://portal.example:8090");
        assert_eq!(normalize_portal_base("https://portal.example/").unwrap(), "https://portal.example");
        assert!(normalize_portal_base("   ").is_err());
        assert!(normalize_portal_base("ftp://portal.example").is_err());
    }

    #[test]
    fn discover_auth_url_prefers_manual_link() {
        let html = r#"<p v-show="loginStatus === 'error'">x</p>
        <a v-show="loginStatus === 'error'" href="https://accounts.feishu.cn/open-apis/authen/v1/authorize?client_id=cli_abc&amp;response_type=code&amp;redirect_uri=http%3A%2F%2Fportal.example%3A8090%2Ffeishu%2Fauth%2Fcallback&amp;scope=contact%3Auser.employee_id%3Areadonly&amp;prompt=consent&amp;state=LOGIN" class="refresh-btn">手动登录</a>"#;
        let url = discover_auth_url(html, "http://portal.example:8090").unwrap();
        assert!(url.starts_with("https://accounts.feishu.cn/open-apis/authen/v1/authorize?"));
        assert!(url.contains("client_id=cli_abc"));
        assert!(!url.contains("&amp;"));
    }

    #[test]
    fn discover_auth_url_falls_back_to_app_id() {
        let html = r#"appID: "cli_xyz123", scopeList: ["contact:user.employee_id:readonly"]"#;
        let url = discover_auth_url(html, "http://portal.example:8090").unwrap();
        assert!(url.contains("client_id=cli_xyz123"));
        assert!(url.contains("redirect_uri=http%3A%2F%2Fportal.example%3A8090%2Ffeishu%2Fauth%2Fcallback"));
        assert!(discover_auth_url("<html>nothing</html>", "http://x").is_none());
    }

    #[test]
    fn extract_api_key_shapes() {
        assert_eq!(extract_api_key(&json!({"api_key": " user_abc "})).unwrap(), "user_abc");
        assert_eq!(extract_api_key(&json!({"data": {"apiKey": "user_xyz"}})).unwrap(), "user_xyz");
        assert_eq!(extract_api_key(&json!({"key": "k1"})).unwrap(), "k1");
        assert!(extract_api_key(&json!({"foo": 1})).is_none());
        assert!(extract_api_key(&json!({"api_key": "  "})).is_none());
    }

    #[test]
    fn extract_uid_from_cookie() {
        assert_eq!(extract_uid("UID=abc123def456; Path=/; HttpOnly").unwrap(), "abc123def456");
        assert_eq!(extract_uid("a=1; uid=zz99; b=2").unwrap(), "zz99");
        assert!(extract_uid("a=1; b=2").is_none());
        assert!(extract_uid("UID=; Path=/").is_none());
    }

    #[test]
    fn parse_pricing_handles_common_shapes() {
        // 顶层数组 + 下划线字段(与网关 relay 的 ModelResponse 同形)
        let rows = parse_pricing(&json!([
            {"model_id": "deepseek-v4-flash", "input_price_per_1m_tokens": 1.0, "output_price_per_1m_tokens": 2.0},
            {"model_id": "gpt-6-luna", "input_price_per_1m_tokens": 0.5, "output_price_per_1m_tokens": 1.5}
        ]));
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].0, "deepseek-v4-flash");
        assert_eq!(rows[0].1, ModelPrice { input: 1.0, output: 2.0 });

        // data 包裹 + camelCase
        let rows = parse_pricing(&json!({"data": [
            {"id": "m1", "inputPrice": "3.5", "outputPrice": 7},
            {"id": "m2", "pricing": {"input": 1.25, "output": 2.5}}
        ]}));
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].1, ModelPrice { input: 3.5, output: 7.0 });
        assert_eq!(rows[1].1, ModelPrice { input: 1.25, output: 2.5 });

        // 以模型 id 为键的对象
        let rows = parse_pricing(&json!({"data": {
            "glm-5": {"input_price": 6, "output_price": 22},
            "kimi-k3": {"price": {"input": 4, "output": 21}}
        }}));
        assert_eq!(rows.len(), 2);
        // 完全不是价格结构 → 空
        assert!(parse_pricing(&json!({"ok": true, "data": [{"id": "m", "input": ["text"]}]})).is_empty());
    }

    #[test]
    fn capture_script_embeds_host_port_nonce() {
        let s = capture_script("portal.example", 12345, "deadbeef");
        assert!(s.contains("\"portal.example\""));
        assert!(s.contains("127.0.0.1:12345/portal-capture/deadbeef"));
        assert!(s.contains("/api/tops/user/api-key"));
        assert!(s.contains("document.cookie"));
    }

    #[tokio::test]
    async fn probe_pricing_walks_candidates_and_finds_working_endpoint() {
        use axum::{routing::get, Router};
        // 模拟门户:第一个候选 404,第二个候选返回带价格的数据
        let app = Router::new()
            .route("/api/tops/models", get(|| async { (axum::http::StatusCode::NOT_FOUND, "{}") }))
            .route(
                "/api/tops/model-center/models",
                get(|| async {
                    axum::Json(json!({"data": [{"id": "deepseek-v4-flash", "inputPrice": 1.0, "outputPrice": 2.0}]}))
                }),
            )
            .route("/api/tops/models/pricing", get(|| async { "not found" }));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base = format!("http://{addr}");
        let res = tokio::task::spawn_blocking(move || probe_pricing(&base, "uid123")).await.unwrap();
        assert_eq!(res.source.as_deref(), Some("/api/tops/model-center/models"));
        assert_eq!(res.models.get("deepseek-v4-flash").unwrap().input, 1.0);
        assert!(res.tried.iter().any(|(p, c)| p == "/api/tops/models" && *c == 404));
    }
}
