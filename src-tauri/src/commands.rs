// 薄 I/O 层:把前端需要的文件/路径/CLI 检测/拉取模型/打开链接映射到 Rust 命令。
// 所有命令返回 Result<T, String>,错误消息直接展示给用户。

use std::fs;
use std::path::Path;
use std::time::Duration;

use tauri::Manager;

/// 用户主目录。
#[tauri::command]
pub fn home_dir() -> Result<String, String> {
    dirs_home().ok_or_else(|| "无法解析用户主目录".to_string())
}

/// 跨平台路径拼接(替代 tauri-plugin-path 的 join,避免 ACL 限制)。
#[tauri::command]
pub fn path_join(parts: Vec<String>) -> Result<String, String> {
    let mut p = std::path::PathBuf::new();
    for part in parts {
        if !part.is_empty() {
            p.push(part);
        }
    }
    Ok(p.to_string_lossy().to_string())
}

/// 应用自身配置目录(跨平台标准目录:macOS `~/Library/Application Support/<id>`,
/// Windows `%APPDATA%/<id>`,Linux `~/.config/<id>`)。
#[tauri::command]
pub fn config_dir(app: tauri::AppHandle) -> Result<String, String> {
    app.path()
        .app_config_dir()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn read_file(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| format!("读取失败 {}: {}", path, e))
}

/// 写文本文件;mode 可选(如 0o600)。已存在文件的权限用 chmod 单独修正。
#[tauri::command]
pub fn write_file(path: String, content: String, mode: Option<u32>) -> Result<(), String> {
    if let Some(parent) = Path::new(&path).parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("创建目录失败 {}: {}", parent.display(), e))?;
        }
    }
    fs::write(&path, content).map_err(|e| format!("写入失败 {}: {}", path, e))?;
    if let Some(m) = mode {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(m))
                .map_err(|e| format!("设置权限失败 {}: {}", path, e))?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn chmod(path: String, mode: u32) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(mode))
            .map_err(|e| format!("设置权限失败 {}: {}", path, e))?;
    }
    Ok(())
}

/// 重命名文件;目标已存在时报错(不覆盖)。
#[tauri::command]
pub fn rename_file(from: String, to: String) -> Result<(), String> {
    if Path::new(&to).exists() {
        return Err(format!("目标已存在: {}", to));
    }
    fs::rename(&from, &to).map_err(|e| format!("重命名失败 {} -> {}: {}", from, to, e))
}

/// 删除文件。
#[tauri::command]
pub fn delete_file(path: String) -> Result<(), String> {
    fs::remove_file(&path).map_err(|e| format!("删除失败 {}: {}", path, e))
}

/// 按扩展名校验配置格式(JSON/TOML/YAML);备份文件带 .bak-* 后缀
/// (如 settings.json.bak-20260814),按 .bak- 之前的原扩展名校验。
/// 未知类型不校验。错误消息直接展示给用户。
#[tauri::command]
pub fn validate_config(path: String, content: String) -> Result<(), String> {
    let base = path.split(".bak-").next().unwrap_or(&path);
    let ext = Path::new(base)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    match ext.as_str() {
        "json" => serde_json::from_str::<serde_json::Value>(&content)
            .map(|_| ())
            .map_err(|e| format!("JSON 格式错误: {}", e)),
        "toml" => toml::from_str::<toml::Value>(&content)
            .map(|_| ())
            .map_err(|e| format!("TOML 格式错误: {}", e)),
        "yaml" | "yml" => serde_yaml::from_str::<serde_yaml::Value>(&content)
            .map(|_| ())
            .map_err(|e| format!("YAML 格式错误: {}", e)),
        _ => Ok(()),
    }
}

// ---------------------------------------------------------------------------
// Codex Responses 转换代理(本地 HTTP 服务,独立进程常驻)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn proxy_start(
    app: tauri::AppHandle,
    port: u16,
    upstream_base_url: String,
    convert_pattern: String,
    models_json_path: Option<String>,
) -> Result<serde_json::Value, String> {
    let cfg_dir = app.path().app_config_dir().map_err(|e| e.to_string())?.to_string_lossy().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let (st, note) = crate::proxy::start_auto(
            &cfg_dir,
            port,
            &upstream_base_url,
            &convert_pattern,
            models_json_path.as_deref(),
        )?;
        Ok(serde_json::json!({
            "port": st.port, "pid": st.pid,
            "upstream": st.upstream, "pattern": st.pattern,
            "bindIps": st.bind_ips, "codexHost": st.codex_host,
            "modelsJsonPath": st.models_json_path,
            "hijackWarning": note,
        }))
    })
    .await
    .map_err(|e| format!("代理任务失败: {e}"))?
}

#[tauri::command]
pub async fn proxy_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let cfg_dir = app.path().app_config_dir().map_err(|e| e.to_string())?.to_string_lossy().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let state = crate::proxy::read_state(&cfg_dir);
        let running = state.as_ref().map(|s| crate::proxy::health_check(&s.codex_host, s.port)).unwrap_or(false);
        let hijack = if running { !crate::proxy::probe_with_default_proxy(&format!("http://localhost:{}/healthz", state.as_ref().map(|s| s.port).unwrap_or(0))) } else { false };
        Ok(serde_json::json!({
            "running": running,
            "port": state.as_ref().map(|s| s.port),
            "pid": state.as_ref().map(|s| s.pid),
            "upstream": state.as_ref().map(|s| s.upstream.clone()),
            "pattern": state.as_ref().map(|s| s.pattern.clone()),
            "codexHost": state.as_ref().map(|s| s.codex_host.clone()),
            "modelsJsonPath": state.as_ref().and_then(|s| s.models_json_path.clone()),
            "hijackWarning": if hijack { state.as_ref().map(|s| format!("检测到系统/环境代理劫持 localhost,Codex 可能无法连接本机代理(当前地址 {}:{})", s.codex_host, s.port)) } else { None },
        }))
    })
    .await
    .map_err(|e| format!("代理任务失败: {e}"))?
}

#[tauri::command]
pub async fn proxy_stop(app: tauri::AppHandle) -> Result<(), String> {
    let cfg_dir = app.path().app_config_dir().map_err(|e| e.to_string())?.to_string_lossy().to_string();
    tauri::async_runtime::spawn_blocking(move || crate::proxy::stop(&cfg_dir))
        .await
        .map_err(|e| format!("代理任务失败: {e}"))?
}

// ---------------------------------------------------------------------------
// Claude Anthropic↔Chat 转换代理(与 Codex 代理并列,独立进程/独立端口)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn claude_proxy_start(
    app: tauri::AppHandle,
    port: u16,
    upstream_base_url: String,
    settings_path: String,
) -> Result<serde_json::Value, String> {
    let cfg_dir = app.path().app_config_dir().map_err(|e| e.to_string())?.to_string_lossy().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let (st, note) = crate::claude_proxy::start_auto(&cfg_dir, port, &upstream_base_url, &settings_path)?;
        Ok(serde_json::json!({
            "port": st.port, "pid": st.pid,
            "upstream": st.upstream, "host": st.host,
            "bindIps": st.bind_ips,
            "settingsPath": st.settings_path,
            "hijackWarning": note,
        }))
    })
    .await
    .map_err(|e| format!("Claude 代理任务失败: {e}"))?
}

#[tauri::command]
pub async fn claude_proxy_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let cfg_dir = app.path().app_config_dir().map_err(|e| e.to_string())?.to_string_lossy().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        match crate::claude_proxy::status(&cfg_dir) {
            Some((st, running)) => Ok(serde_json::json!({
                "running": running,
                "port": st.port,
                "pid": st.pid,
                "upstream": st.upstream,
                "host": st.host,
                "settingsPath": st.settings_path,
            })),
            None => Ok(serde_json::json!({ "running": false })),
        }
    })
    .await
    .map_err(|e| format!("Claude 代理任务失败: {e}"))?
}

#[tauri::command]
pub async fn claude_proxy_stop(app: tauri::AppHandle) -> Result<(), String> {
    let cfg_dir = app.path().app_config_dir().map_err(|e| e.to_string())?.to_string_lossy().to_string();
    tauri::async_runtime::spawn_blocking(move || crate::claude_proxy::stop(&cfg_dir))
        .await
        .map_err(|e| format!("Claude 代理任务失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::{expand_home, gateway_error_message, has_glob, validate_config};

    #[test]
    fn gateway_error_message_reads_both_envelopes() {
        // 网关层(FastAPI)与搜索服务(DeepSeek 风格)两种错误体
        assert_eq!(
            gateway_error_message(r#"{"detail":"Authorization header required"}"#),
            "Authorization header required"
        );
        assert_eq!(
            gateway_error_message(r#"{"error":{"message":"'count' must be between 1 and 50"}}"#),
            "'count' must be between 1 and 50"
        );
        // 非 JSON:原文 + 截断到 200 字
        assert_eq!(gateway_error_message("plain text"), "plain text");
        assert_eq!(gateway_error_message(&"x".repeat(300)).chars().count(), 201);
    }

    #[test]
    fn expand_home_and_glob_detection() {
        let p = expand_home("~/foo/bar");
        assert!(!p.starts_with('~'), "tilde should be expanded: {p}");
        assert!(p.ends_with("/foo/bar"));
        assert!(expand_home("/opt/x") == "/opt/x");
        assert!(has_glob("~/nvm/*/bin") && has_glob("a?b") && has_glob("x[0-9]"));
        assert!(!has_glob("/usr/local/bin"));
    }

    #[test]
    fn backup_paths_validate_by_original_extension() {
        // 备份文件名(.bak-* 后缀)按原扩展名校验
        assert!(validate_config("settings.json.bak-20260814-101010".into(), "{\"a\": 1}".into()).is_ok());
        let err = validate_config("settings.json.bak-20260814-101010".into(), "{\"a\": 1,}".into()).unwrap_err();
        assert!(err.contains("JSON"), "trailing comma should fail: {err}");
        assert!(validate_config("config.toml.bak-2".into(), "a = 1".into()).is_ok());
        assert!(validate_config("config.toml.bak-2".into(), "a = [".into()).is_err());
        assert!(validate_config("settings.yaml.bak-3".into(), "a: 1".into()).is_ok());
        assert!(validate_config("settings.yaml.bak-3".into(), "a: [".into()).is_err());
        // 还原前备份(.bak-pre-restore-*)同样按原扩展名
        let err = validate_config("settings.json.bak-pre-restore-123".into(), "{\"a\":}".into()).unwrap_err();
        assert!(err.contains("JSON"));
        // 普通路径行为不变;未知类型不校验
        assert!(validate_config("settings.json".into(), "{\"a\": 1}".into()).is_ok());
        assert!(validate_config("settings.json".into(), "bad".into()).is_err());
        assert!(validate_config("note.txt".into(), "anything".into()).is_ok());
    }
}

#[tauri::command]
pub fn exists(path: String) -> bool {
    Path::new(&path).exists()
}

/// 列出目录内容(名称/大小/修改时间),用于备份列表。
#[tauri::command]
pub fn read_dir(path: String) -> Result<Vec<serde_json::Value>, String> {
    let entries = fs::read_dir(&path).map_err(|e| format!("读取目录失败 {}: {}", path, e))?;
    let mut out = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let meta = entry.metadata().map_err(|e| e.to_string())?;
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        out.push(serde_json::json!({
            "name": entry.file_name().to_string_lossy().to_string(),
            "isFile": meta.is_file(),
            "size": meta.len(),
            "mtimeMs": mtime,
        }));
    }
    Ok(out)
}

#[tauri::command]
pub fn mkdir(path: String, recursive: bool) -> Result<(), String> {
    if recursive {
        fs::create_dir_all(&path).map_err(|e| format!("创建目录失败 {}: {}", path, e))
    } else {
        fs::create_dir(&path).map_err(|e| format!("创建目录失败 {}: {}", path, e))
    }
}

/// 在 PATH 中查找 CLI(不执行任何命令,纯文件系统检查)。
#[tauri::command]
pub fn detect_cli(name: String) -> Option<String> {
    let path_var = std::env::var("PATH").ok()?;
    let exts: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".bat", ""]
    } else {
        &[""]
    };
    for dir in path_var.split(if cfg!(windows) { ';' } else { ':' }) {
        if dir.is_empty() {
            continue;
        }
        for ext in exts {
            let full = Path::new(dir).join(format!("{}{}", name, ext));
            if full.is_file() {
                return Some(full.to_string_lossy().to_string());
            }
        }
    }
    None
}

/// 检测 CLI:先查 PATH,再查候选目录(支持 `~` 前缀与 glob 通配,
/// 如 `~/.nvm/versions/node/*/bin`),覆盖 npm/版本管理器/Homebrew/官方安装器。
#[tauri::command]
pub fn detect_cli_in(name: String, dirs: Vec<String>) -> Option<String> {
    if let Some(p) = detect_cli(name.clone()) {
        return Some(p);
    }
    let exts: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".bat", ""]
    } else {
        &[""]
    };
    for dir in dirs {
        let dir = expand_home(&dir);
        if has_glob(&dir) {
            if let Ok(paths) = glob::glob(&dir) {
                for p in paths.flatten() {
                    if !p.is_dir() {
                        continue;
                    }
                    for ext in exts {
                        let full = p.join(format!("{}{}", name, ext));
                        if full.is_file() {
                            return Some(full.to_string_lossy().to_string());
                        }
                    }
                }
            }
        } else {
            for ext in exts {
                let full = Path::new(&dir).join(format!("{}{}", name, ext));
                if full.is_file() {
                    return Some(full.to_string_lossy().to_string());
                }
            }
        }
    }
    None
}

/// 展开路径开头的 ~ 为用户主目录(其余部分原样返回)。
fn expand_home(p: &str) -> String {
    if let Some(rest) = p.strip_prefix("~/") {
        if let Some(home) = dirs_home() {
            return format!("{}/{}", home, rest);
        }
    }
    p.to_string()
}

fn has_glob(s: &str) -> bool {
    s.contains(['*', '?', '['])
}

/// GET {base_url}/models,带 Bearer 鉴权,返回 [{id, ownedBy}] 列表(去重排序)。
/// async 命令:阻塞 HTTP 放到后台线程,避免卡住 UI;显式关闭环境代理检测,
/// 防止内网网关被本机 http_proxy 代理劫持导致连接被重置。
#[tauri::command]
pub async fn fetch_models(base_url: String, api_key: String) -> Result<Vec<serde_json::Value>, String> {
    tauri::async_runtime::spawn_blocking(move || fetch_models_blocking(base_url, api_key))
        .await
        .map_err(|e| format!("请求任务失败: {}", e))?
}

fn fetch_models_blocking(base_url: String, api_key: String) -> Result<Vec<serde_json::Value>, String> {
    let url = format!("{}/models", base_url.trim_end_matches('/'));
    let agent = ureq::AgentBuilder::new()
        .try_proxy_from_env(false) // 强制不走环境/系统代理,直连网关
        .timeout(Duration::from_secs(15))
        .build();
    let mut req = agent.get(&url);
    if !api_key.is_empty() {
        req = req.set("Authorization", &format!("Bearer {}", api_key));
    }
    let body = req
        .call()
        .map_err(|e| format!("请求 {} 失败: {}", url, e))?
        .into_string()
        .map_err(|e| e.to_string())?;

    let json: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("响应不是合法 JSON: {}", e))?;

    let rows: Vec<&serde_json::Value> = if let Some(data) = json.get("data").and_then(|d| d.as_array()) {
        data.iter().collect()
    } else if let Some(arr) = json.as_array() {
        arr.iter().collect()
    } else {
        return Err("响应中未找到 models 列表(data 数组或顶层数组)".to_string());
    };

    let mut out: Vec<serde_json::Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for row in rows {
        let Some(id) = row.get("id").and_then(|v| v.as_str()) else { continue };
        if !seen.insert(id.to_string()) {
            continue;
        }
        let owned_by = row.get("owned_by").and_then(|v| v.as_str()).map(|s| s.to_string());
        out.push(serde_json::json!({"id": id, "ownedBy": owned_by}));
    }
    out.sort_by(|a, b| a["id"].as_str().unwrap_or("").cmp(b["id"].as_str().unwrap_or("")));
    Ok(out)
}

/// POST {base}/search 探测网关的网页搜索端点(算力平台 /api/v1/tools)。
/// 返回 {ok, status, message, sample}:HTTP 错误码照常返回(不抛错),只有网络层失败才返回 Err,
/// 这样前端能区分「端点不存在(404)」「Key 无效(401)」「额度不足(402)」「限流(429)」。
#[tauri::command]
pub async fn probe_tools_endpoint(base: String, api_key: String) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || probe_tools_blocking(base, api_key))
        .await
        .map_err(|e| format!("请求任务失败: {}", e))?
}

fn probe_tools_blocking(base: String, api_key: String) -> Result<serde_json::Value, String> {
    let url = format!("{}/search", base.trim_end_matches('/'));
    let agent = ureq::AgentBuilder::new()
        .try_proxy_from_env(false) // 内网平台,不能走系统代理
        .timeout(Duration::from_secs(20))
        .build();
    let body = serde_json::json!({"query": "deepseek", "count": 1, "need_content": false});
    let resp = agent
        .post(&url)
        .set("Authorization", &format!("Bearer {}", api_key))
        .set("Content-Type", "application/json")
        .send_json(body);
    match resp {
        Ok(r) => {
            let status = r.status();
            let text = r.into_string().unwrap_or_default();
            let sample = serde_json::from_str::<serde_json::Value>(&text)
                .ok()
                .and_then(|v| {
                    v.get("results")?
                        .as_array()?
                        .first()?
                        .get("title")?
                        .as_str()
                        .map(|s| s.to_string())
                });
            Ok(serde_json::json!({"ok": true, "status": status, "message": "", "sample": sample}))
        }
        Err(ureq::Error::Status(code, r)) => {
            let text = r.into_string().unwrap_or_default();
            Ok(serde_json::json!({
                "ok": false,
                "status": code,
                "message": gateway_error_message(&text),
                "sample": null
            }))
        }
        Err(e) => Err(format!("请求 {} 失败: {}", url, e)),
    }
}

/// GET {endpoint} 探测网关的 OpenAI 兼容生图端点(只探测路由是否存在,不触发生成)。
/// 路由存在时 FastAPI 对 GET 返回 405 Method Not Allowed(实际生成走 POST)。
/// 返回 {ok, status, message, sample}:HTTP 错误码照常返回(不抛错),只有网络层失败才返回 Err。
#[tauri::command]
pub async fn probe_images_endpoint(endpoint: String, api_key: String) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || probe_images_blocking(endpoint, api_key))
        .await
        .map_err(|e| format!("请求任务失败: {}", e))?
}

fn probe_images_blocking(endpoint: String, api_key: String) -> Result<serde_json::Value, String> {
    let url = endpoint.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(format!("生图端点不是 http(s) URL: {url}"));
    }
    let agent = ureq::AgentBuilder::new()
        .try_proxy_from_env(false) // 内网平台,不能走系统代理
        .timeout(Duration::from_secs(20))
        .build();
    let resp = agent
        .get(&url)
        .set("Authorization", &format!("Bearer {}", api_key))
        .call();
    match resp {
        Ok(r) => Ok(serde_json::json!({
            "ok": true,
            "status": r.status(),
            "message": "",
            "sample": null
        })),
        Err(ureq::Error::Status(code, r)) => {
            let text = r.into_string().unwrap_or_default();
            if code == 405 {
                // GET 不允许 = 路由存在(生成走 POST)
                return Ok(serde_json::json!({
                    "ok": true,
                    "status": code,
                    "message": "路由存在,生成走 POST",
                    "sample": null
                }));
            }
            Ok(serde_json::json!({
                "ok": false,
                "status": code,
                "message": gateway_error_message(&text),
                "sample": null
            }))
        }
        Err(e) => Err(format!("请求 {} 失败: {}", url, e)),
    }
}

/// 平台错误体:网关层是 FastAPI 的 {"detail": "..."},搜索服务是 {"error":{"message":"..."}}。
fn gateway_error_message(body: &str) -> String {
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok();
    let msg = parsed
        .as_ref()
        .and_then(|v| v.get("detail").and_then(|d| d.as_str()))
        .or_else(|| {
            parsed
                .as_ref()
                .and_then(|v| v.get("error")?.get("message")?.as_str())
        })
        .unwrap_or_else(|| body.trim());
    let chars: Vec<char> = msg.chars().collect();
    if chars.len() > 200 {
        format!("{}…", chars[..200].iter().collect::<String>())
    } else {
        msg.to_string()
    }
}

/// 打开浏览器(检查更新跳转)。
#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    let cmd = if cfg!(target_os = "macos") {
        ("open", vec![url.as_str()])
    } else if cfg!(windows) {
        ("cmd", vec!["/c", "start", "", url.as_str()])
    } else {
        ("xdg-open", vec![url.as_str()])
    };
    std::process::Command::new(cmd.0)
        .args(cmd.1)
        .spawn()
        .map_err(|e| format!("打开浏览器失败: {}", e))?;
    Ok(())
}

/// 跨平台主目录(不额外引 dirs crate,直接读 HOME/USERPROFILE)。
fn dirs_home() -> Option<String> {
    if let Ok(home) = std::env::var("HOME") {
        if !home.is_empty() {
            return Some(home);
        }
    }
    #[cfg(windows)]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            if !profile.is_empty() {
                return Some(profile);
            }
        }
    }
    None
}

/// 返回应用版本号(读 package_info.version,绕过 ACL 限制)。
#[tauri::command]
pub fn app_version(app: tauri::AppHandle) -> Result<String, String> {
    Ok(app.package_info().version.to_string())
}

/// 当前可执行文件绝对路径:MCP 配置的 command 指向 app 自身,由 `--mcp-search` 子命令
/// 提供内置搜索服务(不依赖 Node.js / npm)。
#[tauri::command]
pub fn self_exe_path() -> Result<String, String> {
    std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| format!("定位自身可执行文件失败: {e}"))
}
