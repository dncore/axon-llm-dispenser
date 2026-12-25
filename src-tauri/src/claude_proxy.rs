//! 本地 Claude (Anthropic Messages) → OpenAI Chat Completions 转换代理。
//!
//! 背景:Claude Code 只说 Anthropic Messages 协议;不少 OpenAI 兼容网关(或本项目的
//! 自建网关)并不提供等价的 `/api/anthropic` 端点,或者模型命名/能力与 Claude 的角色
//! 体系对不上。做法与 cc-switch / magpie 一致:Claude Code 的 `ANTHROPIC_BASE_URL`
//! 指向本机代理,代理把请求翻译成 `/chat/completions` 发给网关,再把响应(含 SSE)
//! 翻译回 Anthropic Messages。
//!
//! 模型映射分两层(参考 cc-switch 的 model_mapper / magpie 的 model-map):
//!   1. 去掉 Claude Code 的上下文后缀 `[1m]` / `[200k]`;
//!   2. 按角色关键字(opus/sonnet/haiku/fable/subagent)映射到 `~/.claude/settings.json`
//!      里 `ANTHROPIC_DEFAULT_*_MODEL` / `ANTHROPIC_MODEL` 配置的网关模型。
//! 因此「Claude 模型映射」弹窗就是映射表本身,代理不再引入第二套配置。

use std::collections::HashMap;
use std::net::SocketAddr;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const DEFAULT_PORT: u16 = 17322;
/// 与 Codex 代理一致:大上下文 + base64 图片的请求体可达数 MiB。
pub const MAX_REQUEST_BODY_BYTES: usize = 64 * 1024 * 1024;
const STREAM_FIRST_BYTE_TIMEOUT: Duration = Duration::from_secs(120);

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn next_id(prefix: &str) -> String {
    let n = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{prefix}{ts:x}{n:x}")
}

// ---------------------------------------------------------------------------
// HTTP 服务
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct ClaudeProxyState {
    pub upstream_base_url: String,
    /// Claude Code 的 settings.json:代理按需读取其中的角色模型映射。
    pub settings_path: String,
    pub client: reqwest::Client,
}

pub fn build_app(upstream_base_url: String, settings_path: String) -> Router {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(600))
        .build()
        .unwrap_or_default();
    let state = ClaudeProxyState { upstream_base_url, settings_path, client };
    Router::new()
        .route("/healthz", get(handle_health))
        .route("/v1/messages", post(handle_messages))
        .route("/v1/messages/count_tokens", post(handle_count_tokens))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BODY_BYTES))
        .with_state(state)
}

async fn handle_health() -> Json<Value> {
    Json(json!({"ok": true}))
}

/// Anthropic 错误信封(Claude Code 按这个结构展示)。
fn anthropic_err(status: u16, error_type: &str, msg: String) -> Response {
    let code = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    (
        code,
        Json(json!({
            "type": "error",
            "error": {"type": error_type, "message": msg}
        })),
    )
        .into_response()
}

/// 上游错误体尽量原样塞进 message(便于用户在 Claude Code 里看到网关原文)。
/// 信封解析复用 proxy 的 upstream_error_text:error.message、FastAPI 的
/// detail.message / detail 字符串(2026-12-25 加)、以及嵌套 JSON 串都认。
fn error_from_upstream(status: StatusCode, body: &str) -> Response {
    let detail: String = {
        let extracted = crate::proxy::upstream_error_text(body.as_bytes());
        let src = if extracted.is_empty() { body } else { extracted.as_str() };
        src.chars().take(800).collect()
    };
    let kind = if status.as_u16() == 429 {
        "rate_limit_error"
    } else if status.is_client_error() {
        "invalid_request_error"
    } else {
        "api_error"
    };
    anthropic_err(status.as_u16(), kind, detail)
}

/// Claude Code 用 `x-api-key`(Anthropic 风格);网关用 Bearer。两者都转发,
/// 让网关按自己的鉴权方式取其一。
fn upstream_auth(headers: &HeaderMap) -> Option<String> {
    if let Some(v) = headers.get("x-api-key").and_then(|v| v.to_str().ok()) {
        if !v.trim().is_empty() {
            return Some(format!("Bearer {}", v.trim()));
        }
    }
    headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
}

/// POST /v1/messages
async fn handle_messages(
    State(st): State<ClaudeProxyState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let requested = body.get("model").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let model = resolve_model(&requested, &st.settings_path);
    let stream_req = body.get("stream").and_then(|v| v.as_bool()).unwrap_or(false);
    let input_est = estimate_input_tokens(&body);

    let chat = anthropic_to_chat(&body, &model);
    let target = format!("{}/chat/completions", st.upstream_base_url.trim_end_matches('/'));

    let mut req = st.client.post(&target).json(&chat);
    if let Some(auth) = upstream_auth(&headers) {
        req = req.header(header::AUTHORIZATION, auth);
    }

    // 流式请求给「回响应头」设 deadline:网关挂起时不要让 Claude Code 无限等待。
    let sent = if stream_req {
        match tokio::time::timeout(STREAM_FIRST_BYTE_TIMEOUT, req.send()).await {
            Ok(r) => r,
            Err(_) => {
                return anthropic_err(
                    504,
                    "api_error",
                    format!(
                        "upstream returned no response headers within {}s (gateway hang)",
                        STREAM_FIRST_BYTE_TIMEOUT.as_secs()
                    ),
                );
            }
        }
    } else {
        req.send().await
    };
    let upstream = match sent {
        Ok(r) => r,
        Err(e) => return anthropic_err(502, "api_error", format!("upstream connect failed: {e}")),
    };

    if !upstream.status().is_success() {
        let status = upstream.status();
        let text = upstream.text().await.unwrap_or_default();
        return error_from_upstream(status, &text);
    }

    if stream_req {
        let out = transform_chat_sse_anthropic(upstream.bytes_stream(), requested, input_est);
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream")
            .header(header::CACHE_CONTROL, "no-cache")
            .header(header::CONNECTION, "keep-alive")
            .body(Body::from_stream(out.map(Ok::<Bytes, std::convert::Infallible>)))
            .unwrap_or_else(|e| anthropic_err(500, "api_error", format!("build stream failed: {e}")))
    } else {
        match upstream.json::<Value>().await {
            Ok(chat) => Json(chat_to_anthropic(&chat, &requested)).into_response(),
            Err(e) => anthropic_err(502, "api_error", format!("upstream returned malformed JSON: {e}")),
        }
    }
}

/// POST /v1/messages/count_tokens:Claude Code 用来估算上下文占用。
/// 网关没有等价接口,这里按字符数做保守估算(中英混排够用)。
async fn handle_count_tokens(Json(body): Json<Value>) -> Json<Value> {
    Json(json!({"input_tokens": estimate_input_tokens(&body)}))
}

fn estimate_input_tokens(body: &Value) -> u64 {
    fn walk(v: &Value, cjk: &mut u64, ascii: &mut u64) {
        match v {
            Value::String(s) => {
                for ch in s.chars() {
                    if (ch as u32) > 0x2E80 {
                        *cjk += 1;
                    } else {
                        *ascii += 1;
                    }
                }
            }
            Value::Array(a) => a.iter().for_each(|x| walk(x, cjk, ascii)),
            Value::Object(o) => o.values().for_each(|x| walk(x, cjk, ascii)),
            _ => {}
        }
    }
    let mut cjk = 0;
    let mut ascii = 0;
    walk(body, &mut cjk, &mut ascii);
    // 英文约 4 字符/token,中文约 1 字符/token(略保守)
    (cjk + ascii / 4).max(1)
}

// ---------------------------------------------------------------------------
// 模型映射
// ---------------------------------------------------------------------------

/// 去掉 Claude Code 的上下文后缀:`deepseek-v4-pro[1m]` → `deepseek-v4-pro`。
pub fn strip_ctx_suffix(model: &str) -> &str {
    let trimmed = model.trim();
    if trimmed.ends_with(']') {
        if let Some(i) = trimmed.rfind('[') {
            return &trimmed[..i];
        }
    }
    trimmed
}

/// 读取 settings.json 的角色模型(去掉后缀),键为 main/haiku/sonnet/opus/fable/subagent。
pub fn read_role_map(settings_path: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Ok(text) = std::fs::read_to_string(settings_path) else {
        return out;
    };
    let Ok(doc) = serde_json::from_str::<Value>(&text) else {
        return out;
    };
    let Some(env) = doc.get("env").and_then(|v| v.as_object()) else {
        return out;
    };
    for (role, key) in [
        ("main", "ANTHROPIC_MODEL"),
        ("haiku", "ANTHROPIC_DEFAULT_HAIKU_MODEL"),
        ("sonnet", "ANTHROPIC_DEFAULT_SONNET_MODEL"),
        ("opus", "ANTHROPIC_DEFAULT_OPUS_MODEL"),
        ("fable", "ANTHROPIC_DEFAULT_FABLE_MODEL"),
        ("subagent", "CLAUDE_CODE_SUBAGENT_MODEL"),
    ] {
        if let Some(v) = env.get(key).and_then(|v| v.as_str()) {
            let v = strip_ctx_suffix(v);
            if !v.is_empty() {
                out.insert(role.to_string(), v.to_string());
            }
        }
    }
    out
}

/// 把 Claude Code 发来的模型名映射成网关模型 id。
///
/// 顺序:去后缀 → 命中已配置模型则原样 → 角色关键字 → main → 去后缀后的原名。
pub fn resolve_model_with(requested: &str, map: &HashMap<String, String>) -> String {
    let base = strip_ctx_suffix(requested);
    if base.is_empty() || base.eq_ignore_ascii_case("default") {
        if let Some(m) = map.get("main") {
            return m.clone();
        }
        return base.to_string();
    }
    // 已经是网关模型(含大小写差异)时不再改
    if map.values().any(|m| m.eq_ignore_ascii_case(base)) {
        return base.to_string();
    }
    let lower = base.to_ascii_lowercase();
    for (role, needle) in [
        ("opus", "opus"),
        ("sonnet", "sonnet"),
        ("haiku", "haiku"),
        ("fable", "fable"),
        ("subagent", "subagent"),
    ] {
        if lower.contains(needle) {
            if let Some(m) = map.get(role) {
                return m.clone();
            }
        }
    }
    base.to_string()
}

pub fn resolve_model(requested: &str, settings_path: &str) -> String {
    resolve_model_with(requested, &read_role_map(settings_path))
}

// ---------------------------------------------------------------------------
// 请求:Anthropic Messages → OpenAI Chat Completions
// ---------------------------------------------------------------------------

fn content_text(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn image_url(block: &Value) -> Option<String> {
    let src = block.get("source")?;
    match src.get("type").and_then(|v| v.as_str()) {
        Some("base64") => {
            let media = src.get("media_type").and_then(|v| v.as_str()).unwrap_or("image/png");
            let data = src.get("data").and_then(|v| v.as_str())?;
            Some(format!("data:{media};base64,{data}"))
        }
        Some("url") => src.get("url").and_then(|v| v.as_str()).map(|s| s.to_string()),
        _ => None,
    }
}

fn flush_user_parts(messages: &mut Vec<Value>, parts: &mut Vec<Value>) {
    if parts.is_empty() {
        return;
    }
    // 纯文本合并成字符串,与大多数网关的实现对齐
    let all_text = parts.iter().all(|p| p.get("type").and_then(|v| v.as_str()) == Some("text"));
    let content = if all_text {
        Value::String(
            parts
                .iter()
                .filter_map(|p| p.get("text").and_then(|v| v.as_str()))
                .collect::<Vec<_>>()
                .join("\n"),
        )
    } else {
        Value::Array(parts.clone())
    };
    messages.push(json!({"role": "user", "content": content}));
    parts.clear();
}

/// Anthropic Messages body → Chat Completions body。`model` 用已映射好的网关模型。
pub fn anthropic_to_chat(body: &Value, model: &str) -> Value {
    let mut messages: Vec<Value> = Vec::new();

    if let Some(sys) = body.get("system") {
        let s = content_text(Some(sys));
        if !s.is_empty() {
            messages.push(json!({"role": "system", "content": s}));
        }
    }

    if let Some(arr) = body.get("messages").and_then(|v| v.as_array()) {
        for m in arr {
            let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("user");
            let content = m.get("content").cloned().unwrap_or(Value::Null);
            if role == "assistant" {
                let mut text = String::new();
                let mut calls: Vec<Value> = Vec::new();
                match &content {
                    Value::String(s) => text.push_str(s),
                    Value::Array(blocks) => {
                        for b in blocks {
                            match b.get("type").and_then(|v| v.as_str()) {
                                Some("text") => {
                                    text.push_str(b.get("text").and_then(|v| v.as_str()).unwrap_or(""))
                                }
                                Some("tool_use") => {
                                    let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
                                    let name = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
                                    // input 必须是 JSON 对象串;null/缺失给 "{}"(同 synapse v0.7.3
                                    // 的口径:tool_call 的 arguments 永远不能缺键或为 null)。
                                    let input = match b.get("input") {
                                        None | Some(Value::Null) => json!({}),
                                        Some(v) => v.clone(),
                                    };
                                    calls.push(json!({
                                        "id": id,
                                        "type": "function",
                                        "function": {"name": name, "arguments": input.to_string()}
                                    }));
                                }
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
                if text.is_empty() && calls.is_empty() {
                    continue;
                }
                let mut msg = json!({"role": "assistant", "content": text});
                if !calls.is_empty() {
                    if text.is_empty() {
                        msg["content"] = Value::Null;
                    }
                    msg["tool_calls"] = json!(calls);
                }
                messages.push(msg);
                continue;
            }

            // user:文本/图片作为 user 消息;tool_result 拆成独立 tool 消息
            match &content {
                Value::String(s) => messages.push(json!({"role": "user", "content": s})),
                Value::Array(blocks) => {
                    let mut parts: Vec<Value> = Vec::new();
                    for b in blocks {
                        match b.get("type").and_then(|v| v.as_str()) {
                            Some("tool_result") => {
                                flush_user_parts(&mut messages, &mut parts);
                                let id = b.get("tool_use_id").and_then(|v| v.as_str()).unwrap_or("");
                                let out = content_text(b.get("content"));
                                messages.push(json!({
                                    "role": "tool",
                                    "tool_call_id": id,
                                    "content": if out.is_empty() { "(empty tool result)".to_string() } else { out }
                                }));
                            }
                            Some("text") => {
                                let t = b.get("text").and_then(|v| v.as_str()).unwrap_or("");
                                if !t.is_empty() {
                                    parts.push(json!({"type": "text", "text": t}));
                                }
                            }
                            Some("image") => {
                                if let Some(url) = image_url(b) {
                                    parts.push(json!({"type": "image_url", "image_url": {"url": url}}));
                                }
                            }
                            _ => {}
                        }
                    }
                    flush_user_parts(&mut messages, &mut parts);
                }
                _ => {}
            }
        }
    }

    let mut out = json!({"model": model, "messages": messages});

    if let Some(m) = body.get("max_tokens") {
        let ml = model.to_ascii_lowercase();
        let key = if ml.starts_with('o') || ml.contains("gpt-5") || ml.contains("gpt-6") {
            "max_completion_tokens"
        } else {
            "max_tokens"
        };
        out[key] = m.clone();
    }
    // 网关按 id 钉死采样参数的模型(如 kimi-k3.1-pro:temperature 只能 1、top_p 只能 0.95)
    // 直接省略这两个参数,交给网关默认值,避免客户端的取值换一个 400。
    if !crate::proxy::sampling_locked_model(model) {
        if let Some(t) = body.get("temperature") {
            out["temperature"] = t.clone();
        }
        if let Some(p) = body.get("top_p") {
            out["top_p"] = p.clone();
        }
    }
    if let Some(stop) = body.get("stop_sequences") {
        out["stop"] = stop.clone();
    }

    if let Some(tools) = body.get("tools").and_then(|v| v.as_array()) {
        let mapped: Vec<Value> = tools
            .iter()
            .filter_map(|t| {
                let name = t.get("name").and_then(|v| v.as_str())?;
                let desc = t.get("description").cloned().unwrap_or_else(|| json!(""));
                let params = t
                    .get("input_schema")
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object", "properties": {}}));
                Some(json!({
                    "type": "function",
                    "function": {"name": name, "description": desc, "parameters": params}
                }))
            })
            .collect();
        if !mapped.is_empty() {
            out["tools"] = json!(mapped);
        }
    }

    if let Some(tc) = body.get("tool_choice") {
        match tc.get("type").and_then(|v| v.as_str()) {
            Some("auto") => out["tool_choice"] = json!("auto"),
            Some("any") => out["tool_choice"] = json!("required"),
            Some("none") => out["tool_choice"] = json!("none"),
            Some("tool") => {
                if let Some(name) = tc.get("name").and_then(|v| v.as_str()) {
                    out["tool_choice"] = json!({"type": "function", "function": {"name": name}});
                }
            }
            _ => {}
        }
    }

    if body.get("stream").and_then(|v| v.as_bool()).unwrap_or(false) {
        out["stream"] = json!(true);
        out["stream_options"] = json!({"include_usage": true});
    }
    out
}

// ---------------------------------------------------------------------------
// 响应:Chat Completions → Anthropic Messages
// ---------------------------------------------------------------------------

fn stop_reason_from(finish: Option<&str>) -> &'static str {
    match finish {
        Some("tool_calls") | Some("function_call") => "tool_use",
        Some("length") => "max_tokens",
        Some("content_filter") => "end_turn",
        _ => "end_turn",
    }
}

fn usage_of(chat: &Value) -> (u64, u64) {
    let u = chat.get("usage");
    let input = u.and_then(|v| v.get("prompt_tokens")).and_then(|v| v.as_u64()).unwrap_or(0);
    let output = u.and_then(|v| v.get("completion_tokens")).and_then(|v| v.as_u64()).unwrap_or(0);
    (input, output)
}

pub fn chat_to_anthropic(chat: &Value, requested_model: &str) -> Value {
    let id = chat.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let msg_id = if id.is_empty() {
        format!("msg_{}", next_id(""))
    } else {
        format!("msg_{}", id.trim_start_matches("chatcmpl-"))
    };
    let choice = chat
        .get("choices")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let message = choice.get("message").cloned().unwrap_or_else(|| json!({}));

    let mut content: Vec<Value> = Vec::new();
    if let Some(text) = message.get("content").and_then(|v| v.as_str()) {
        if !text.is_empty() {
            content.push(json!({"type": "text", "text": text}));
        }
    }
    if let Some(calls) = message.get("tool_calls").and_then(|v| v.as_array()) {
        for c in calls {
            let f = c.get("function").cloned().unwrap_or_else(|| json!({}));
            let args = f
                .get("arguments")
                .and_then(|v| v.as_str())
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .unwrap_or_else(|| json!({}));
            content.push(json!({
                "type": "tool_use",
                "id": c.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                "name": f.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                "input": args
            }));
        }
    }
    if content.is_empty() {
        content.push(json!({"type": "text", "text": ""}));
    }

    let (input_tokens, output_tokens) = usage_of(chat);
    json!({
        "id": msg_id,
        "type": "message",
        "role": "assistant",
        "model": requested_model,
        "content": content,
        "stop_reason": stop_reason_from(choice.get("finish_reason").and_then(|v| v.as_str())),
        "stop_sequence": null,
        "usage": {"input_tokens": input_tokens, "output_tokens": output_tokens}
    })
}

// ---------------------------------------------------------------------------
// 流式:Chat SSE → Anthropic SSE
// ---------------------------------------------------------------------------

fn sse_event(ev: &str, data: Value) -> Bytes {
    Bytes::from(format!("event: {ev}\ndata: {data}\n\n"))
}

pub fn transform_chat_sse_anthropic<S>(input: S, requested_model: String, input_est: u64) -> impl Stream<Item = Bytes>
where
    S: Stream<Item = Result<Bytes, reqwest::Error>> + Send + 'static,
{
    use async_stream::stream;

    stream! {
        let msg_id = format!("msg_{}", next_id(""));
        // Anthropic 要求 message_start 先到;input_tokens 用请求体估算值(上游 usage 只在末尾给)
        yield sse_event(
            "message_start",
            json!({
                "type": "message_start",
                "message": {
                    "id": msg_id,
                    "type": "message",
                    "role": "assistant",
                    "model": requested_model,
                    "content": [],
                    "stop_reason": null,
                    "stop_sequence": null,
                    "usage": {"input_tokens": input_est, "output_tokens": 0}
                }
            }),
        );
        yield sse_event("ping", json!({"type": "ping"}));

        let mut buf = String::new();
        let mut next_index = 0usize;
        let mut text_block: Option<usize> = None;
        // chat tool_call index → (anthropic block index, id, name, 已收到参数)
        let mut tool_blocks: HashMap<u64, (usize, String, String)> = HashMap::new();
        let mut finish: Option<String> = None;
        let mut usage: Option<Value> = None;
        let mut input = Box::pin(input);

        loop {
            let next = if text_block.is_none() && tool_blocks.is_empty() {
                match tokio::time::timeout(STREAM_FIRST_BYTE_TIMEOUT, input.next()).await {
                    Ok(v) => v,
                    Err(_) => {
                        yield sse_event(
                            "error",
                            json!({"type": "error", "error": {"type": "api_error", "message": format!("upstream sent no SSE data within {}s", STREAM_FIRST_BYTE_TIMEOUT.as_secs())}}),
                        );
                        return;
                    }
                }
            } else {
                input.next().await
            };
            let Some(chunk) = next else { break };
            let Ok(bytes) = chunk else {
                yield sse_event(
                    "error",
                    json!({"type": "error", "error": {"type": "api_error", "message": "upstream stream error"}}),
                );
                break;
            };
            buf.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(i) = buf.find('\n') {
                let line: String = buf.drain(..=i).collect();
                let line = line.trim_end_matches('\r');
                let Some(data) = line.strip_prefix("data:") else { continue };
                let data = data.trim();
                if data.is_empty() || data == "[DONE]" {
                    continue;
                }
                let Ok(j) = serde_json::from_str::<Value>(data) else { continue };
                if let Some(err) = j.get("error") {
                    yield sse_event("error", json!({"type": "error", "error": err}));
                    return;
                }
                if let Some(u) = j.get("usage") {
                    if !u.is_null() {
                        usage = Some(u.clone());
                    }
                }
                let Some(choice) = j.get("choices").and_then(|v| v.as_array()).and_then(|a| a.first()) else { continue };
                if let Some(fr) = choice.get("finish_reason").and_then(|v| v.as_str()) {
                    if !fr.is_empty() {
                        finish = Some(fr.to_string());
                    }
                }
                let Some(delta) = choice.get("delta") else { continue };

                if let Some(text) = delta.get("content").and_then(|v| v.as_str()) {
                    if !text.is_empty() {
                        let idx = match text_block {
                            Some(i) => i,
                            None => {
                                let i = next_index;
                                next_index += 1;
                                text_block = Some(i);
                                yield sse_event(
                                    "content_block_start",
                                    json!({"type": "content_block_start", "index": i, "content_block": {"type": "text", "text": ""}}),
                                );
                                i
                            }
                        };
                        yield sse_event(
                            "content_block_delta",
                            json!({"type": "content_block_delta", "index": idx, "delta": {"type": "text_delta", "text": text}}),
                        );
                    }
                }

                if let Some(calls) = delta.get("tool_calls").and_then(|v| v.as_array()) {
                    for c in calls {
                        let ci = c.get("index").and_then(|v| v.as_u64()).unwrap_or(0);
                        if let Some(id) = c.get("id").and_then(|v| v.as_str()) {
                            if !id.is_empty() {
                                // 文本块必须先收口,Anthropic 的 content block 是顺序的
                                if let Some(t) = text_block.take() {
                                    yield sse_event("content_block_stop", json!({"type": "content_block_stop", "index": t}));
                                }
                                let idx = next_index;
                                next_index += 1;
                                let name = c
                                    .get("function")
                                    .and_then(|f| f.get("name"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                tool_blocks.insert(ci, (idx, id.to_string(), name.clone()));
                                yield sse_event(
                                    "content_block_start",
                                    json!({"type": "content_block_start", "index": idx, "content_block": {"type": "tool_use", "id": id, "name": name, "input": {}}}),
                                );
                            }
                        }
                        if let Some(args) = c
                            .get("function")
                            .and_then(|f| f.get("arguments"))
                            .and_then(|v| v.as_str())
                        {
                            if !args.is_empty() {
                                if let Some((idx, _, _)) = tool_blocks.get(&ci) {
                                    yield sse_event(
                                        "content_block_delta",
                                        json!({"type": "content_block_delta", "index": idx, "delta": {"type": "input_json_delta", "partial_json": args}}),
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }

        if let Some(t) = text_block.take() {
            yield sse_event("content_block_stop", json!({"type": "content_block_stop", "index": t}));
        }
        let mut block_idxs: Vec<usize> = tool_blocks.values().map(|(i, _, _)| *i).collect();
        block_idxs.sort_unstable();
        for i in block_idxs {
            yield sse_event("content_block_stop", json!({"type": "content_block_stop", "index": i}));
        }

        let had_tools = !tool_blocks.is_empty();
        let stop_reason = if had_tools {
            "tool_use"
        } else {
            stop_reason_from(finish.as_deref())
        };
        let out_tokens = usage
            .as_ref()
            .and_then(|u| u.get("completion_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        yield sse_event(
            "message_delta",
            json!({
                "type": "message_delta",
                "delta": {"stop_reason": stop_reason, "stop_sequence": null},
                "usage": {"output_tokens": out_tokens}
            }),
        );
        yield sse_event("message_stop", json!({"type": "message_stop"}));
    }
}

// ---------------------------------------------------------------------------
// 进程与状态(与 Codex 代理同款:独立进程常驻 + 状态文件)
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone)]
pub struct ProxyRunState {
    pub port: u16,
    pub pid: u32,
    pub upstream: String,
    pub host: String,
    pub bind_ips: Vec<String>,
    pub settings_path: Option<String>,
    #[serde(default)]
    pub bin_stamp: Option<String>,
}

pub fn state_file_path(config_dir: &str) -> String {
    format!("{}/claude-proxy.json", config_dir.trim_end_matches('/'))
}

pub fn write_state(config_dir: &str, st: &ProxyRunState) -> Result<(), String> {
    let path = state_file_path(config_dir);
    if let Some(p) = std::path::Path::new(&path).parent() {
        std::fs::create_dir_all(p).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, serde_json::to_string_pretty(st).map_err(|e| e.to_string())?)
        .map_err(|e| format!("写入 Claude 代理状态失败: {e}"))
}

pub fn read_state(config_dir: &str) -> Option<ProxyRunState> {
    let path = state_file_path(config_dir);
    std::fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok())
}

pub fn clear_state(config_dir: &str) {
    let _ = std::fs::remove_file(state_file_path(config_dir));
}

fn current_bin_stamp() -> String {
    std::env::current_exe()
        .ok()
        .and_then(|p| std::fs::metadata(p).ok())
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs().to_string())
        .unwrap_or_default()
}

pub fn spawn_proxy(
    port: u16,
    bind_ips: &[String],
    upstream: &str,
    settings_path: &str,
) -> Result<u32, String> {
    let exe = std::env::current_exe().map_err(|e| format!("定位自身可执行文件失败: {e}"))?;
    let mut cmd = Command::new(exe);
    cmd.arg("--claude-proxy-server")
        .arg(port.to_string())
        .arg(upstream.to_string())
        .arg(bind_ips.join(","))
        .arg(settings_path.to_string());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let child = cmd.spawn().map_err(|e| format!("启动 Claude 代理进程失败: {e}"))?;
    Ok(child.id())
}

fn ensure_running(
    config_dir: &str,
    port: u16,
    bind_ips: &[String],
    host: &str,
    upstream: &str,
    settings_path: &str,
) -> Result<ProxyRunState, String> {
    if let Some(st) = read_state(config_dir) {
        let same = st.port == port
            && st.upstream == upstream
            && st.settings_path.as_deref() == Some(settings_path)
            && st.host == host
            && crate::proxy::is_pid_alive(st.pid)
            && crate::proxy::health_check(host, port);
        if same {
            return Ok(st);
        }
        let _ = crate::proxy::kill_proc(st.pid);
        clear_state(config_dir);
    }
    let pid = spawn_proxy(port, bind_ips, upstream, settings_path)?;
    let st = ProxyRunState {
        port,
        pid,
        upstream: upstream.to_string(),
        host: host.to_string(),
        bind_ips: bind_ips.to_vec(),
        settings_path: Some(settings_path.to_string()),
        bin_stamp: Some(current_bin_stamp()),
    };
    write_state(config_dir, &st)?;
    for _ in 0..50 {
        if crate::proxy::health_check(host, port) {
            return Ok(st);
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    let _ = crate::proxy::kill_proc(pid);
    let _ = clear_state(config_dir);
    Err(format!("Claude 代理启动超时(端口 {port} 可能被占用)"))
}

/// 启动/复用;localhost 被系统代理劫持时自动改绑 LAN IP(与 Codex 代理同款兜底)。
pub fn start_auto(
    config_dir: &str,
    port: u16,
    upstream: &str,
    settings_path: &str,
) -> Result<(ProxyRunState, Option<String>), String> {
    let loopback: Vec<String> = vec!["127.0.0.1".to_string(), "::1".to_string()];
    let st = ensure_running(config_dir, port, &loopback, "localhost", upstream, settings_path)?;
    if crate::proxy::probe_with_default_proxy(&format!("http://localhost:{port}/healthz")) {
        return Ok((st, None));
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("launchctl")
            .arg("setenv")
            .arg("no_proxy")
            .arg("127.0.0.1,localhost")
            .status();
    }
    if let Some(ip) = crate::proxy::lan_ip() {
        let lan: Vec<String> = vec![ip.clone()];
        if crate::proxy::probe_with_default_proxy(&format!("http://{ip}:{port}/healthz")) {
            let st2 = ensure_running(config_dir, port, &lan, &ip, upstream, settings_path)?;
            return Ok((
                st2,
                Some(format!("检测到系统代理劫持 localhost,已改用 {ip}:{port} 供 Claude 连接")),
            ));
        }
    }
    Ok((
        st,
        Some("检测到代理劫持本地连接;请在系统代理里放行 127.0.0.1 与 localhost".to_string()),
    ))
}

pub fn status(config_dir: &str) -> Option<(ProxyRunState, bool)> {
    let st = read_state(config_dir)?;
    let running = crate::proxy::is_pid_alive(st.pid) && crate::proxy::health_check(&st.host, st.port);
    Some((st, running))
}

pub fn stop(config_dir: &str) -> Result<(), String> {
    if let Some(st) = read_state(config_dir) {
        if crate::proxy::is_pid_alive(st.pid) {
            let _ = crate::proxy::kill_proc(st.pid);
        }
        clear_state(config_dir);
    }
    Ok(())
}

/// 独立运行模式入口(由 main.rs 在 --claude-proxy-server 时调用)。
pub fn run_server_blocking(port: u16, bind_ips: Vec<String>, upstream: String, settings_path: String) {
    let rt = tokio::runtime::Runtime::new().expect("failed to init tokio runtime");
    rt.block_on(async move {
        let app = build_app(upstream, settings_path);
        let mut listeners = Vec::new();
        for ip in bind_ips {
            let addr: SocketAddr = format!("{ip}:{port}")
                .parse()
                .unwrap_or_else(|_| SocketAddr::from(([127, 0, 0, 1], port)));
            match tokio::net::TcpListener::bind(addr).await {
                Ok(l) => listeners.push(l),
                Err(e) => eprintln!("claude proxy bind {addr} failed: {e}"),
            }
        }
        if listeners.is_empty() {
            return;
        }
        let mut futs = Vec::new();
        for l in listeners {
            let app = app.clone();
            futs.push(async move {
                let _ = axum::serve(l, app).await;
            });
        }
        futures_util::future::join_all(futs).await;
    });
}

// ---------------------------------------------------------------------------
// 单元测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;

    fn map(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn strips_context_suffix() {
        assert_eq!(strip_ctx_suffix("deepseek-v4-pro[1m]"), "deepseek-v4-pro");
        assert_eq!(strip_ctx_suffix("glm-5.3[200k]"), "glm-5.3");
        assert_eq!(strip_ctx_suffix("kimi-k3"), "kimi-k3");
        assert_eq!(strip_ctx_suffix("weird[name"), "weird[name");
    }

    #[test]
    fn resolves_role_names_and_suffixes() {
        let m = map(&[
            ("main", "deepseek-v4-pro"),
            ("sonnet", "deepseek-v4-flash"),
            ("opus", "deepseek-v4-pro"),
            ("haiku", "glm-5.3-flash"),
        ]);
        assert_eq!(resolve_model_with("claude-sonnet-4-5-20250929", &m), "deepseek-v4-flash");
        assert_eq!(resolve_model_with("claude-opus-4-1", &m), "deepseek-v4-pro");
        assert_eq!(resolve_model_with("claude-3-5-haiku-20241022", &m), "glm-5.3-flash");
        assert_eq!(resolve_model_with("deepseek-v4-pro[1m]", &m), "deepseek-v4-pro");
        assert_eq!(resolve_model_with("unknown-model", &m), "unknown-model");
        assert_eq!(resolve_model_with("", &m), "deepseek-v4-pro");
    }

    #[test]
    fn converts_basic_text_request() {
        let body = json!({
            "model": "claude-sonnet-4-5",
            "max_tokens": 1024,
            "system": "be brief",
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "hi"}]}
            ],
            "stream": true
        });
        let chat = anthropic_to_chat(&body, "deepseek-v4-flash");
        assert_eq!(chat["model"], "deepseek-v4-flash");
        assert_eq!(chat["messages"][0]["role"], "system");
        assert_eq!(chat["messages"][0]["content"], "be brief");
        assert_eq!(chat["messages"][1]["content"], "hi");
        assert_eq!(chat["max_tokens"], 1024);
        assert_eq!(chat["stream"], true);
        assert_eq!(chat["stream_options"]["include_usage"], true);
    }

    #[test]
    fn converts_tools_and_tool_use() {
        let body = json!({
            "model": "x",
            "max_tokens": 100,
            "messages": [
                {"role": "user", "content": "run ls"},
                {"role": "assistant", "content": [
                    {"type": "text", "text": "ok"},
                    {"type": "tool_use", "id": "tu_1", "name": "exec", "input": {"cmd": "ls"}}
                ]},
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "tu_1", "content": [{"type": "text", "text": "a.txt"}]}
                ]}
            ],
            "tools": [{"name": "exec", "description": "run", "input_schema": {"type": "object"}}],
            "tool_choice": {"type": "any"}
        });
        let chat = anthropic_to_chat(&body, "m");
        assert_eq!(chat["tools"][0]["type"], "function");
        assert_eq!(chat["tools"][0]["function"]["name"], "exec");
        assert_eq!(chat["tool_choice"], "required");
        let msgs = chat["messages"].as_array().unwrap();
        assert_eq!(msgs[1]["tool_calls"][0]["function"]["name"], "exec");
        assert_eq!(msgs[2]["role"], "tool");
        assert_eq!(msgs[2]["tool_call_id"], "tu_1");
        assert_eq!(msgs[2]["content"], "a.txt");
    }

    #[test]
    fn converts_response_with_tool_calls() {
        let chat = json!({
            "id": "chatcmpl-abc",
            "choices": [{
                "finish_reason": "tool_calls",
                "message": {
                    "content": "thinking",
                    "tool_calls": [{
                        "id": "call_1", "type": "function",
                        "function": {"name": "exec", "arguments": "{\"cmd\":\"ls\"}"}
                    }]
                }
            }],
            "usage": {"prompt_tokens": 11, "completion_tokens": 22}
        });
        let out = chat_to_anthropic(&chat, "claude-sonnet-4-5");
        assert_eq!(out["model"], "claude-sonnet-4-5");
        assert_eq!(out["stop_reason"], "tool_use");
        assert_eq!(out["content"][0]["type"], "text");
        assert_eq!(out["content"][1]["type"], "tool_use");
        assert_eq!(out["content"][1]["input"]["cmd"], "ls");
        assert_eq!(out["usage"]["input_tokens"], 11);
        assert_eq!(out["usage"]["output_tokens"], 22);
    }

    #[tokio::test]
    async fn streams_tool_use_blocks() {
        use futures_util::stream;
        let c1 = json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"exec","arguments":"{\"cmd\":\""}}]},"finish_reason":null}]});
        let c2 = json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ls\"}"}}]},"finish_reason":"tool_calls"}]});
        let chunks = vec![
            Ok(Bytes::from(format!("data: {c1}\n\n"))),
            Ok(Bytes::from(format!("data: {c2}\n\n"))),
        ];
        let input = stream::iter(chunks);
        let mut out = Box::pin(transform_chat_sse_anthropic(input, "claude-x".to_string(), 5));
        let mut text = String::new();
        while let Some(b) = out.next().await {
            text.push_str(&String::from_utf8_lossy(&b));
        }
        assert!(text.contains("\"type\":\"tool_use\""), "{text}");
        assert!(text.contains("input_json_delta"), "{text}");
        assert!(text.contains("\"stop_reason\":\"tool_use\""), "{text}");
        assert!(text.contains("event: message_stop"), "{text}");
    }

    #[tokio::test]
    async fn end_to_end_messages_roundtrip() {
        use axum::routing::post;

        async fn mock_chat() -> Json<Value> {
            Json(json!({
                "id": "chatcmpl-test",
                "choices": [{
                    "message": {"role": "assistant", "content": "hello from upstream"},
                    "finish_reason": "stop"
                }],
                "usage": {"prompt_tokens": 3, "completion_tokens": 4}
            }))
        }

        let up = Router::new().route("/v1/chat/completions", post(mock_chat));
        let up_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_addr = up_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(up_listener, up).await;
        });

        let dir = std::env::temp_dir().join("axon-claude-proxy-e2e");
        std::fs::create_dir_all(&dir).unwrap();
        let settings = dir.join("settings.json");
        std::fs::write(
            &settings,
            r#"{"env":{"ANTHROPIC_MODEL":"deepseek-v4-pro","ANTHROPIC_DEFAULT_SONNET_MODEL":"deepseek-v4-flash[1m]"}}"#,
        )
        .unwrap();

        let app = build_app(
            format!("http://{up_addr}/v1"),
            settings.to_string_lossy().to_string(),
        );
        let proxy_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = proxy_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(proxy_listener, app).await;
        });

        let client = reqwest::Client::new();
        let resp = client
            .post(format!("http://{proxy_addr}/v1/messages"))
            .header("x-api-key", "sk-test")
            .json(&json!({
                "model": "claude-sonnet-4-5-20250929",
                "max_tokens": 64,
                "messages": [{"role": "user", "content": "hi"}]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["type"], "message");
        assert_eq!(body["model"], "claude-sonnet-4-5-20250929");
        assert_eq!(body["content"][0]["text"], "hello from upstream");
        assert_eq!(body["usage"]["input_tokens"], 3);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn maps_max_tokens_for_gpt6() {
        let body = json!({"model": "x", "max_tokens": 10, "messages": []});
        assert_eq!(anthropic_to_chat(&body, "gpt-6-luna")["max_completion_tokens"], 10);
        assert_eq!(anthropic_to_chat(&body, "glm-5.3")["max_tokens"], 10);
    }

    #[test]
    fn strips_sampling_for_sampling_locked_model() {
        let body = json!({"model": "x", "max_tokens": 10, "temperature": 0.3, "top_p": 0.9,
                          "messages": [{"role": "user", "content": "hi"}]});
        let out = anthropic_to_chat(&body, "kimi-k3.1-pro");
        assert!(out.get("temperature").is_none());
        assert!(out.get("top_p").is_none());
        let ok = anthropic_to_chat(&body, "kimi-k3");
        assert_eq!(ok["temperature"], 0.3);
        assert_eq!(ok["top_p"], 0.9);
        // Claude 5.6 两行:非默认采样参数官方不支持,同样剥掉。
        for model in ["claude-opus-5.6", "claude-sonnet-5.6"] {
            let out2 = anthropic_to_chat(&body, model);
            assert!(out2.get("temperature").is_none(), "{model} temperature 应剥离");
            assert!(out2.get("top_p").is_none(), "{model} top_p 应剥离");
        }
    }

    #[tokio::test]
    async fn streams_anthropic_events() {
        use futures_util::stream;
        let chunks = vec![
            Ok(Bytes::from(
                "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"},\"finish_reason\":null}]}\n\n",
            )),
            Ok(Bytes::from(
                "data: {\"choices\":[{\"delta\":{\"content\":\"lo\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2}}\n\ndata: [DONE]\n\n",
            )),
        ];
        let input = stream::iter(chunks);
        let mut out = Box::pin(transform_chat_sse_anthropic(input, "claude-x".to_string(), 7));
        let mut text = String::new();
        while let Some(b) = out.next().await {
            text.push_str(&String::from_utf8_lossy(&b));
        }
        assert!(text.contains("event: message_start"));
        assert!(text.contains("\"input_tokens\":7"));
        assert!(text.contains("text_delta"));
        assert!(text.contains("Hel"));
        assert!(text.contains("Lo") || text.contains("lo"));
        assert!(text.contains("\"stop_reason\":\"end_turn\""));
        assert!(text.contains("event: message_stop"));
    }

    #[tokio::test]
    async fn error_from_upstream_reads_fastapi_detail_object() {
        // 网关/provider 的 422 信封是 FastAPI 形 {"detail":{message,type,code}};
        // Claude Code 应看到干净 message,而不是原始 JSON 串(2026-12-25 同 synapse)。
        let resp = error_from_upstream(
            StatusCode::UNPROCESSABLE_ENTITY,
            r#"{"detail":{"message":"missing field `arguments`","type":"invalid_request_error","code":"invalid_request_error"}}"#,
        );
        assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["error"]["type"], "invalid_request_error");
        assert_eq!(v["error"]["message"], "missing field `arguments`");
    }

    #[test]
    fn anthropic_tool_use_null_input_serializes_empty_object() {
        // 回放历史里 tool_use 的 input 可能缺失/null —— arguments 必须是 JSON 对象串,
        // 不能是 "null"(同 synapse v0.7.3 的空参口径)。
        let body = json!({
            "model": "x",
            "max_tokens": 10,
            "messages": [
                {"role": "user", "content": "hi"},
                {"role": "assistant", "content": [
                    {"type": "tool_use", "id": "tu_1", "name": "ping", "input": null},
                    {"type": "tool_use", "id": "tu_2", "name": "ping"}
                ]}
            ]
        });
        let chat = anthropic_to_chat(&body, "m");
        let msgs = chat["messages"].as_array().unwrap();
        let calls = msgs[1]["tool_calls"].as_array().unwrap();
        assert_eq!(calls[0]["function"]["arguments"], "{}");
        assert_eq!(calls[1]["function"]["arguments"], "{}");
    }
}
