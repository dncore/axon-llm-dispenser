// 调试模式:仅监听 127.0.0.1 的本地 HTTP 接口,MCP / 脚本可读取 app 配置(默认脱敏)、
// 前端推送的日志与 Agent 状态,并把白名单动作排给前端执行(前端轮询 /commands 并回报结果)。
// 不开调试模式时完全不监听端口。

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::extract::{Path as AxumPath, Query, State as AxumState};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};

pub const DEFAULT_PORT: u16 = 17324;
const MAX_LOGS: usize = 800;

/// 允许 MCP 触发的动作(必须由前端执行,且只读/低风险)。
pub const ALLOWED_ACTIONS: [&str; 5] = ["snapshot_agents", "detect_agent", "refresh_models", "get_state", "ping"];

#[derive(Default)]
struct Inner {
    logs: VecDeque<String>,
    agents: Value,
    queue: VecDeque<Pending>,
    results: HashMap<String, Reply>,
    next_id: u64,
    port: Option<u16>,
}

struct Pending {
    id: String,
    action: String,
    args: Value,
}

struct Reply {
    done: bool,
    ok: bool,
    result: Value,
}

struct Server {
    handle: tauri::async_runtime::JoinHandle<()>,
}

/// 由 Tauri 管理的调试服务状态。
#[derive(Clone, Default)]
pub struct DebugState {
    inner: Arc<Mutex<Inner>>,
    server: Arc<Mutex<Option<Server>>>,
}

#[derive(Clone)]
struct ServerCtx {
    inner: Arc<Mutex<Inner>>,
    cfg_dir: PathBuf,
    version: String,
    port: u16,
}

impl DebugState {
    fn start(&self, port: u16, cfg_dir: PathBuf, version: String) -> Result<(), String> {
        self.stop();
        let listener = tauri::async_runtime::block_on(async move {
            tokio::net::TcpListener::bind(("127.0.0.1", port)).await
        })
        .map_err(|e| format!("调试端口 {port} 绑定失败: {e}"))?;
        let port = listener.local_addr().map(|a| a.port()).unwrap_or(port);
        let ctx = ServerCtx { inner: self.inner.clone(), cfg_dir, version, port };
        let app = Router::new()
            .route("/health", get(health))
            .route("/config", get(config))
            .route("/logs", get(logs))
            .route("/agents", get(agents))
            .route("/action", post(enqueue))
            .route("/action/:id", get(action_result))
            .with_state(ctx);
        let handle = tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        if let Ok(mut guard) = self.server.lock() {
            *guard = Some(Server { handle });
        }
        if let Ok(mut inner) = self.inner.lock() {
            inner.port = Some(port);
        }
        Ok(())
    }

    fn stop(&self) {
        if let Ok(mut guard) = self.server.lock() {
            if let Some(s) = guard.take() {
                s.handle.abort();
            }
        }
        if let Ok(mut inner) = self.inner.lock() {
            inner.port = None;
        }
    }

    fn running(&self) -> Option<u16> {
        let has_server = self.server.lock().map(|g| g.is_some()).unwrap_or(false);
        if !has_server {
            return None;
        }
        self.inner.lock().ok().and_then(|i| i.port)
    }
}

// ---------------------------------------------------------------------------
// HTTP 处理
// ---------------------------------------------------------------------------

async fn health(AxumState(ctx): AxumState<ServerCtx>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "version": ctx.version,
        "port": ctx.port,
        "pid": std::process::id(),
        "actions": ALLOWED_ACTIONS,
    }))
}

fn mask_token(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= 10 {
        return "****".to_string();
    }
    let head: String = chars[..6].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

fn mask_value(v: &mut Value) {
    match v {
        Value::Object(map) => {
            for (k, val) in map.iter_mut() {
                let key = k.to_ascii_lowercase();
                if matches!(
                    key.as_str(),
                    "apikey" | "api_key" | "anthropic_auth_token" | "token" | "experimental_bearer_token"
                ) {
                    if let Some(s) = val.as_str() {
                        *val = json!(mask_token(s));
                    }
                } else {
                    mask_value(val);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(mask_value),
        _ => {}
    }
}

/// GET /config[?reveal=1] — app 配置(默认把密钥替换成掩码)。
async fn config(
    AxumState(ctx): AxumState<ServerCtx>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let path = ctx.cfg_dir.join("config.json");
    let text = std::fs::read_to_string(&path)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("读取 {} 失败: {e}", path.display())))?;
    let mut v: Value = serde_json::from_str(&text)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("config.json 解析失败: {e}")))?;
    let reveal = q.get("reveal").map(|s| s == "1" || s == "true").unwrap_or(false);
    if !reveal {
        mask_value(&mut v);
    }
    Ok(Json(v))
}

/// GET /logs?limit=200 — 前端推送的最近日志(新的在前)。
async fn logs(
    AxumState(ctx): AxumState<ServerCtx>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let limit = q.get("limit").and_then(|s| s.parse::<usize>().ok()).unwrap_or(200).min(MAX_LOGS);
    let inner = ctx.inner.lock().map_err(|_| ()).ok();
    let lines: Vec<String> = inner
        .map(|i| i.logs.iter().rev().take(limit).cloned().collect())
        .unwrap_or_default();
    Json(json!({ "lines": lines }))
}

/// GET /agents — 前端最近一次推送的 Agent 配置检测快照。
async fn agents(AxumState(ctx): AxumState<ServerCtx>) -> Json<Value> {
    let v = ctx
        .inner
        .lock()
        .map(|i| i.agents.clone())
        .unwrap_or_else(|_| json!({ "tools": [] }));
    Json(v)
}

#[derive(serde::Deserialize)]
struct ActionBody {
    action: String,
    #[serde(default)]
    args: Value,
}

/// POST /action {action, args?} — 入队一个白名单动作,返回 id;用 /action/:id 轮询结果。
async fn enqueue(
    AxumState(ctx): AxumState<ServerCtx>,
    Json(body): Json<ActionBody>,
) -> Result<Json<Value>, (StatusCode, String)> {
    if !ALLOWED_ACTIONS.contains(&body.action.as_str()) {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("不支持的动作 {};可用: {}", body.action, ALLOWED_ACTIONS.join(", ")),
        ));
    }
    let id = {
        let mut inner = ctx
            .inner
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "state poisoned".to_string()))?;
        inner.next_id += 1;
        let id = format!("cmd-{}", inner.next_id);
        inner.results.insert(id.clone(), Reply { done: false, ok: false, result: Value::Null });
        inner.queue.push_back(Pending { id: id.clone(), action: body.action, args: body.args });
        id
    };
    Ok(Json(json!({ "id": id })))
}

/// GET /action/:id — pending / done。
async fn action_result(
    AxumState(ctx): AxumState<ServerCtx>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let inner = ctx
        .inner
        .lock()
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "state poisoned".to_string()))?;
    if let Some(r) = inner.results.get(&id) {
        let status = if r.done { "done" } else { "pending" };
        Ok(Json(json!({ "status": status, "ok": r.ok, "result": r.result })))
    } else {
        Err((StatusCode::NOT_FOUND, format!("未知动作 {id}")))
    }
}

// ---------------------------------------------------------------------------
// Tauri 命令
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn debug_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, DebugState>,
    port: Option<u16>,
) -> Result<Value, String> {
    use tauri::Manager;
    let port = port.unwrap_or(DEFAULT_PORT);
    let cfg_dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let version = app.package_info().version.to_string();
    state.start(port, cfg_dir, version)?;
    let actual = state.running().unwrap_or(port);
    Ok(json!({ "running": true, "port": actual, "url": format!("http://127.0.0.1:{actual}") }))
}

#[tauri::command]
pub fn debug_stop(state: tauri::State<'_, DebugState>) -> Value {
    state.stop();
    json!({ "running": false })
}

#[tauri::command]
pub fn debug_status(state: tauri::State<'_, DebugState>) -> Value {
    match state.running() {
        Some(port) => json!({ "running": true, "port": port, "url": format!("http://127.0.0.1:{port}") }),
        None => json!({ "running": false }),
    }
}

#[tauri::command]
pub fn debug_push_log(state: tauri::State<'_, DebugState>, lines: Vec<String>) {
    if let Ok(mut inner) = state.inner.lock() {
        for line in lines {
            inner.logs.push_front(line);
        }
        while inner.logs.len() > MAX_LOGS {
            inner.logs.pop_back();
        }
    }
}

#[tauri::command]
pub fn debug_push_agents(state: tauri::State<'_, DebugState>, agents: Value) {
    if let Ok(mut inner) = state.inner.lock() {
        inner.agents = agents;
    }
}

#[tauri::command]
pub fn debug_poll_commands(state: tauri::State<'_, DebugState>) -> Vec<Value> {
    let mut out = Vec::new();
    if let Ok(mut inner) = state.inner.lock() {
        while let Some(p) = inner.queue.pop_front() {
            out.push(json!({ "id": p.id, "action": p.action, "args": p.args }));
        }
    }
    out
}

#[tauri::command]
pub fn debug_post_result(state: tauri::State<'_, DebugState>, id: String, ok: bool, result: Value) {
    if let Ok(mut inner) = state.inner.lock() {
        inner.results.insert(id, Reply { done: true, ok, result });
    }
}

#[cfg(test)]
impl DebugState {
    fn test_poll(&self) -> Vec<Value> {
        let mut out = Vec::new();
        if let Ok(mut inner) = self.inner.lock() {
            while let Some(p) = inner.queue.pop_front() {
                out.push(json!({ "id": p.id, "action": p.action, "args": p.args }));
            }
        }
        out
    }

    fn test_push_log(&self, lines: Vec<String>) {
        if let Ok(mut inner) = self.inner.lock() {
            for line in lines {
                inner.logs.push_front(line);
            }
        }
    }

    fn test_post_result(&self, id: String, ok: bool, result: Value) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.results.insert(id, Reply { done: true, ok, result });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpStream;

    fn request(port: u16, method: &str, path: &str, body: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
        let req = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(req.as_bytes()).expect("write");
        let mut out = String::new();
        stream.read_to_string(&mut out).expect("read");
        out
    }

    fn get(port: u16, path: &str) -> String {
        request(port, "GET", path, "")
    }

    fn post(port: u16, path: &str, body: &str) -> String {
        request(port, "POST", path, body)
    }

    fn json_body(resp: &str) -> Value {
        let body = resp.split("\r\n\r\n").nth(1).unwrap_or("");
        serde_json::from_str(body).expect("json body")
    }

    #[test]
    fn serves_health_config_logs_and_action_queue() {
        let dir = std::env::temp_dir().join(format!("axon-debug-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("config.json"),
            r#"{"provider":"axon","apiKey":"sk-1234567890abcdef","profiles":[{"apiKey":"sk-abcdefghijklmnop"}],"debug":{"enabled":false,"port":17324}}"#,
        )
        .unwrap();

        let state = DebugState::default();
        state.start(0, dir.clone(), "9.9.9".to_string()).expect("start");
        let port = state.running().expect("running");

        let health = json_body(&get(port, "/health"));
        assert_eq!(health["ok"], true);
        assert_eq!(health["version"], "9.9.9");

        // 默认脱敏;reveal=1 返回原值
        let masked = get(port, "/config");
        assert!(!masked.contains("sk-1234567890abcdef"));
        assert!(masked.contains("sk-123…cdef"));
        let raw = get(port, "/config?reveal=1");
        assert!(raw.contains("sk-1234567890abcdef"));

        state.test_push_log(vec!["line-1".to_string(), "line-2".to_string()]);
        let logs = json_body(&get(port, "/logs?limit=10"));
        assert_eq!(logs["lines"][0], "line-1");

        let enq = json_body(&post(port, "/action", r#"{"action":"ping","args":{}}"#));
        let id = enq["id"].as_str().unwrap().to_string();
        assert_eq!(json_body(&get(port, &format!("/action/{id}")) )["status"], "pending");
        let cmds = state.test_poll();
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0]["action"], "ping");
        state.test_post_result(id.clone(), true, json!({"pong": true}));
        let done = json_body(&get(port, &format!("/action/{id}")));
        assert_eq!(done["status"], "done");
        assert_eq!(done["result"]["pong"], true);

        // 非白名单动作被拒绝
        let bad = post(port, "/action", r#"{"action":"rm -rf"}"#);
        assert!(bad.starts_with("HTTP/1.1 400"));

        state.stop();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
