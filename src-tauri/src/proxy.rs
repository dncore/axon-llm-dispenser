//! 本地 Codex Responses↔Chat 转换代理。
//!
//! 背景:部分网关对 gpt-5.6 家族的 `/responses` 转换有缺陷(内部 responses→chat
//! 翻译失败,上游稳定 502/“Model resources are currently busy”),但 `/chat/completions`
//! 直连正常;而 Codex 已移除 `wire_api = "chat"`,只认 Responses 协议。
//!
//! 方案:Codex 的 base_url 指向本机代理;代理按模型规则把 Responses 请求翻译成 Chat
//! Completions 打到网关可用端点,并把响应(含 SSE 流式双向)翻译回 Responses 返回 Codex。
//! 其它模型(原生 responses 可用,如 deepseek 系)原样透传,不受影响。
//! 参考实现正确姿势:cc-switch `transform_codex_chat.rs`(工具→chat 顶层 tools,
//! 严禁塞进 messages content item)。

use std::collections::HashMap;
use std::net::SocketAddr;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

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

pub const DEFAULT_PORT: u16 = 17321;

/// 客户端请求体上限。axum 的 `Json` 提取器内部走 `Bytes`,不显式设置时默认只有 2 MiB。
/// Codex 每回合发送全量历史,1M 上下文模型(如 deepseek-v4.1-flash)的请求可达数 MiB,
/// 带图片附件(base64)时更大 —— 用默认值会让本代理先于网关拒收,返回
/// 413 `Failed to buffer the request body: length limit exceeded`。
/// 与网关侧 `limits.max_body_bytes`(synapse 默认 64 MiB)对齐,代理不再是链路最紧的一环。
pub const MAX_REQUEST_BODY_BYTES: usize = 64 * 1024 * 1024;
/// OpenAI-compatible function name 最大长度(chat 上游校验 ^[a-zA-Z0-9_-]+$,且有长度上限)。
const CHAT_TOOL_NAME_MAX_LEN: usize = 64;
/// 走 Responses→Chat 转换的模型匹配串:`|` 分隔的大小写不敏感子串,**`*` = 全部转换**。
///
/// 默认全转换:网关的 `/api/v1/responses` 对**任何**模型都不执行工具调用(2026-10-10 复测:
/// nested 工具形只回纯文本、扁平 Responses 形 400/422,claude/kimi/glm/deepseek/gpt 系一样),
/// 而 Codex 每个回合都带工具 —— 透传等于把 Codex 打瘸。本项目自己做的 Responses→Chat 转换
/// 才是可用路径,所以默认对全部模型转换,由 `/chat/completions` 承担实际推理。
/// 想恢复「只转换指定族」的老行为,把本串改成 `gpt-5.6|gpt-6|…` 这样的子串列表即可。
pub const DEFAULT_CONVERT_PATTERN: &str = "*";

/// gpt-6 族在网关 chat 路由上的请求形状限制。①②③ 为 2026-09-29 活网关实测(gpt-6-luna;
/// 当时本机 key 额度用尽,改用另一台机器的凭据复验):
///   ① `max_tokens` → 400「Unsupported parameter: 'max_tokens' is not supported with this
///      model. Use 'max_completion_tokens' instead.」;`max_completion_tokens` 正常 200;
///   ② `temperature: 0.7` → 400「Unsupported value: 'temperature' does not support 0.7 with
///      this model. Only the default (1) value is supported.」;`top_p` → 400「Unsupported
///      parameter: 'top_p' is not supported with this model.」(同网关的 glm-5.3 两者都收,规则不外溢);
///   ③ function tools 与 `reasoning_effort` 互斥,且请求**省略**该参数时按非 none 默认处理
///      → 省略 / "high" 均 400「Function tools with reasoning_effort are not supported for
///      gpt-6-luna in /v1/chat/completions. To use function tools, use /v1/responses or set
///      reasoning_effort to 'none'.」,显式 "none" 才 200 出 tool_calls。Codex 每个请求都带
///      tools,所以该族在转换路径上必须显式发 "none" —— 沿用「none 一律省略」的旧规则正好落进
///      400 那一侧。
/// ④ **(2026-09-29 修订,别照抄上游说明)** 上游兼容说明里的「json_schema 不支持」只对
///      Responses 路由成立,而该路由对本模型**整体不可用**(不带任何特殊参数也 400
///      「Unknown parameter: 'thinking'」,即网关自己的 responses→chat 翻译坏了);
///      **chat 路由实测接受 `response_format` 的 json_schema 并真的约束住输出**(strict schema
///      需带 additionalProperties: false,是 OpenAI 的常规要求,不是本模型限制)。
///      转换路径打到的是 chat,所以 `response_format` 必须照常映射 —— 剥掉它是错的。
/// 另一条形状约束(非本族专属,但转换路径踩得到):chat 路由的工具项必须是嵌套
/// `{"type":"function","function":{...}}` 形,扁平 Responses 形直接 422 Field required。
///
/// **2026-10-10 复测:①②③ 只在部分上游渠道成立,且各 id 的档位集合不同**——按 id 处理,
/// 见 `GPT6_CAPS`。当日实测(每个形状 4 次,带 function tool):
///   - gpt-6-luna: tools + none/low/high/省略 全部 200 出 tool_calls;top_p 一半 200 一半 400。
///   - gpt-6-sol / gpt-6.1-sol: tools + `reasoning_effort:"low"` 4/4 200 出 tool_calls;
///     tools + "none" 4/4 400(「must be low, medium, high, xhigh, or max」);
///     tools + 省略 3/4 400(gpt-6-sol);tools + temperature/top_p 4/4 400。
///   - 上游自己列的档位集合:luna = none/low/medium/high/xhigh;sol 与 6.1-sol =
///     low/medium/high/xhigh[/max]。
/// 结论:带工具的回合必须显式发该 id 接受的档位(luna 继续发 none,sol 及其它未登记 id
/// 发下限 low),Sol 在带工具时不能带采样参数。
const GPT6_LIMITS_PATTERN: &str = "gpt-6";

/// 网关「渠道未就绪」类错误 —— 请求形状没问题,只是这次落到了一条没配
/// chat→responses 路由的渠道上。实测 2026-10-10/12:同一形状(gpt-6.1-sol + tools)
/// 在一个窗口里怎么发都失败(窗口可长达小时级,一次实测 1h45m 未结束),
/// 而同一时刻 gpt-6-luna / glm / claude / kimi 全部正常 —— 是这两个 id 的渠道问题。
/// 首个请求没有产生任何内容,原样重发是安全的。
///
/// **判定必须锚定**:错误体是客户端可影响的(网关会把模型名、参数值回显进错误文案),
/// 而命中会写进跨请求的全局状态(把模型标记为不可用 → 触发工具模拟/跳过重试),
/// 所以这里先取出网关自己的那句话,再要求它以网关的模板开头;模型名槽位单独校验
/// 字符集与长度。回显到别的字段、或把短语塞进模型名的伪造体一律不命中。
const TRANSIENT_UPSTREAM_PREFIXES: [&str; 6] = [
    "Unsupported value: 'reasoning_effort' does not support 'none' with this model",
    "Model resources are currently busy",
    "Insufficient quota available for instant inference",
    "Unsupported value: 'none' is not supported with the '", // 后面接 <模型 id>' model
    "GPT-6: ",                                               // 后面接 <模型 id> + 固定后缀
    "Provider returned ",                                    // 后面恰好接 400 或 5xx(流式 200 帧里的整句;422 校验拒绝除外)
];
/// `GPT-6: <id> …` 两种后缀(实测原文)。
/// 注意:前缀里的 `GPT-6: <id>` 之后由 split_once(' ') 吃掉一个空格,
/// 所以这两个后缀**不带**前导空格。
const GPT6_SUFFIXES: [&str; 2] = [
    "tool calling requires /v1/responses or configured Chat-to-Responses routing",
    "reasoning effort must be low, medium, high, xhigh, or max",
];
/// 渠道轮换类错误的重试次数与退避:正常路径零开销(2xx 根本不进重试分支),
/// 失败路径最多多花 ~3.5s(1s + 2.5s)。窗口实测以小时计,退避太短等于白跑,
/// 太长则让 Codex 的回合明显变慢 —— 取这个量级是折中。
const TRANSIENT_RETRY_ATTEMPTS: u32 = 2;
const TRANSIENT_RETRY_BACKOFF: std::time::Duration = std::time::Duration::from_millis(1000);

/// 只有这两种状态码会携带「渠道轮换」错误。**必须先判状态码再看 body** ——
/// 2xx 的响应体可能是还没结束的 SSE 流,提前读一个字节就会破坏逐块下发。
fn is_candidate_transient_status(status: StatusCode) -> bool {
    status == StatusCode::BAD_REQUEST || status == StatusCode::SERVICE_UNAVAILABLE
}

/// 取出网关自己的那句错误消息:各挂载信封不同(detail.message / detail 字符串 /
/// error.message,Anthropic 挂载还会把内部错误再包一层 JSON 字符串),所以有界递归。
pub(crate) fn upstream_error_text(body: &[u8]) -> String {
    let mut text = String::from_utf8_lossy(body).trim().to_string();
    for _ in 0..3 {
        if !text.starts_with('{') {
            return text;
        }
        let Ok(v) = serde_json::from_str::<Value>(&text) else { return text };
        let next = v
            .pointer("/detail/message")
            .or_else(|| v.pointer("/error/message"))
            .or_else(|| v.pointer("/detail").filter(|d| d.is_string()))
            .or_else(|| v.pointer("/message"))
            .and_then(|m| m.as_str())
            .map(|m| m.trim().to_string());
        match next {
            Some(n) if !n.is_empty() => text = n,
            _ => return text,
        }
    }
    text
}

/// 取出 (message, type, code)：OpenAI 的 {"error":{…}}、网关/FastAPI 的
/// {"detail":{message,type,code}} 或 {"detail":"…"}、以及嵌套 JSON 字符串都认
/// (同 synapse 的 upstreamErrorDetails,2026-12-25)。转换路径回给 Codex 的错误体要带
/// 干净的 message,而不是 FastAPI 原始 JSON 串。
fn upstream_error_details(body: &[u8], status: u16) -> (String, String, String) {
    let text = String::from_utf8_lossy(body).trim().to_string();
    let mut message = String::new();
    let mut err_type = String::new();
    let mut code = String::new();
    let mut cur = text.clone();
    for _ in 0..3 {
        if !cur.starts_with('{') {
            break;
        }
        let Ok(v) = serde_json::from_str::<Value>(&cur) else { break };
        if let Some(e) = v.get("error").filter(|e| e.is_object()) {
            if let Some(m) = e.get("message").and_then(|m| m.as_str()) {
                message = m.trim().to_string();
            }
            if let Some(t) = e.get("type").and_then(|t| t.as_str()) {
                err_type = t.to_string();
            }
            if let Some(c) = e.get("code") {
                code = json_scalar_text(c);
            }
        }
        if message.is_empty() {
            if let Some(d) = v.get("detail") {
                if let Some(s) = d.as_str() {
                    message = s.trim().to_string();
                } else if d.is_object() {
                    if let Some(m) = d.get("message").and_then(|m| m.as_str()) {
                        message = m.trim().to_string();
                    }
                    if err_type.is_empty() {
                        if let Some(t) = d.get("type").and_then(|t| t.as_str()) {
                            err_type = t.to_string();
                        }
                    }
                    if code.is_empty() {
                        if let Some(c) = d.get("code") {
                            code = json_scalar_text(c);
                        }
                    }
                }
            }
        }
        if message.is_empty() {
            if let Some(m) = v.get("message").and_then(|m| m.as_str()) {
                message = m.trim().to_string();
            }
        }
        if message.starts_with('{') && serde_json::from_str::<Value>(&message).is_ok() {
            cur = message.clone(); // 嵌套 JSON 字符串(Anthropic 挂载)再解一层
            message.clear();
            continue;
        }
        break;
    }
    if message.is_empty() {
        message = text;
    }
    if message.is_empty() {
        message = format!("upstream returned HTTP {status}");
    }
    if err_type.is_empty() {
        err_type = "upstream_error".to_string();
    }
    if code.is_empty() {
        code = status.to_string();
    }
    (message, err_type, code)
}

fn json_scalar_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// 模型名槽位:只允许 id 常见字符且限长,防止把短语塞进模型名凑出模板。
fn valid_model_slot(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/'))
}

fn is_transient_upstream_error(status: StatusCode, body: &[u8]) -> bool {
    if !is_candidate_transient_status(status) {
        return false;
    }
    let message = upstream_error_text(body);
    if message.is_empty() {
        return false;
    }
    for prefix in TRANSIENT_UPSTREAM_PREFIXES {
        if !message.starts_with(prefix) {
            continue;
        }
        let rest = &message[prefix.len()..];
        match prefix {
            // `Unsupported value: 'none' is not supported with the '<id>' model`
            p if p.starts_with("Unsupported value: 'none'") => {
                return match rest.split_once("\' model") {
                    Some((id, _)) => valid_model_slot(id),
                    None => false,
                };
            }
            // `GPT-6: <id> <固定后缀>`
            "GPT-6: " => {
                let (id, tail) = match rest.split_once(' ') {
                    Some(parts) => parts,
                    None => return false,
                };
                return valid_model_slot(id) && GPT6_SUFFIXES.iter().any(|s| tail.starts_with(s));
            }
            // `Provider returned 400` / `Provider returned 5xx` —— 网关流式响应的
            // 错误帧文案,除状态码外无其它内容;多一个字都不认(整句锚定)。
            // 422 是 provider 的请求体校验拒绝(如缺 `arguments` 字段,2026-12-25 实测),
            // 同一请求体必然复现,不是渠道轮换 —— 不得据此把模型标成不可用(同 synapse v0.7.2)。
            "Provider returned " => {
                return rest == "400"
                    || (rest.len() == 3 && rest.starts_with('5') && rest.bytes().all(|c| c.is_ascii_digit()));
            }
            // 其余为完整模板,不接任何客户端内容
            _ => return true,
        }
    }
    false
}

/// 在已缓冲字节里找 SSE 首帧的结束位置(空行),返回帧含结尾空行的字节数。
fn sse_frame_end(buf: &[u8]) -> Option<usize> {
    buf.windows(2)
        .position(|w| w == b"\n\n")
        .map(|p| p + 2)
        .or_else(|| buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4))
}

/// 首帧是否是网关的「流式错误帧」。判定复用 is_transient_upstream_error 的
/// 信封提取与锚定文案;400 只是模式开关(判据在文案上,与状态码无关)。
fn is_transient_stream_error(frame: &[u8]) -> bool {
    for line in frame.split(|b| *b == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(rest) = line.strip_prefix(b"data:") else { continue };
        if is_transient_upstream_error(StatusCode::BAD_REQUEST, rest) {
            return true;
        }
    }
    false
}

/// 首帧 SSE 里的 `{"error": …}` 对象(网关的带内拒绝),没有则 None。
/// 只看第一帧:正文开始之后的错误由 transform_chat_sse 收成 response.failed。
fn first_frame_error_object(frame: &[u8]) -> Option<Value> {
    for line in frame.split(|b| *b == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(rest) = line.strip_prefix(b"data:") else { continue };
        let data = String::from_utf8_lossy(rest);
        let data = data.trim();
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(data) else { continue };
        if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
            return Some(err.clone());
        }
    }
    None
}

/// 带内错误帧对应的 HTTP 状态(同 synapse 的 inBandRejectionStatus):
/// 额度/限流先于权限词判断(网关把「月度额度用尽」标成 type:"forbidden"),
/// provider 校验拒绝(422)归 400,其余 502。
fn in_band_rejection_status(err: &Value) -> u16 {
    let mut hay = String::new();
    for k in ["type", "code", "message"] {
        if let Some(s) = err.get(k).and_then(|v| v.as_str()) {
            hay.push_str(&s.to_lowercase());
            hay.push(' ');
        }
    }
    if ["too many requests", "rate limit", "rate_limit", "quota"].iter().any(|p| hay.contains(p)) {
        429
    } else if ["forbidden", "permission", "unauthorized", "access denied"].iter().any(|p| hay.contains(p)) {
        403
    } else if is_provider_validation_frame(err) {
        400
    } else {
        502
    }
}

/// 网关对 provider 侧请求校验拒绝的流式包装:200 + 首帧
/// {"message":"Provider returned 422","http_status":422}(2026-12-25 实测:缺
/// `arguments` 字段)。帧里没有 provider 的原文,原文只随非流式响应返回。
fn is_provider_validation_frame(err: &Value) -> bool {
    err.get("http_status").and_then(|v| v.as_u64()) == Some(422)
        || err
            .get("message")
            .and_then(|v| v.as_str())
            .map(|m| m.trim() == "Provider returned 422")
            .unwrap_or(false)
}

/// 把带内错误对象喂给 is_transient_upstream_error,复用同一套锚定判据。
fn is_transient_error_object(err: &Value) -> bool {
    let body = json!({"error": err}).to_string();
    is_transient_upstream_error(StatusCode::BAD_REQUEST, body.as_bytes())
}

/// 流式首帧「预嗅」的结果。
enum FirstFramePeek {
    /// 首帧就是带内错误帧(网关 200 + {"error":…}) —— 还没回任何字节给客户端。
    Error(Value),
    /// 正常首帧 / 等待超时 / 流提前结束:附上已读出的字节,原样接回流里。
    Pass(Vec<u8>),
}

/// 在给客户端提交 200 SSE 之前先等首帧(最多 `wait`):网关的带内拒绝通常几十毫秒
/// 到 ~1s 就到(实测权限拒绝 16-38ms、422 校验拒绝 ~1s),读到就立刻能答 HTTP 状态;
/// 2 秒内没等到就按正常流交还给 transform_chat_sse,由它自己的首字节超时兜底,
/// 不会把慢启动的推理模型卡在代理这里(同 synapse 的 peekFirstFrameTimeout)。
async fn peek_first_sse_frame<S>(stream: &mut S, wait: std::time::Duration) -> FirstFramePeek
where
    S: Stream<Item = Result<Bytes, reqwest::Error>> + Unpin,
{
    let deadline = tokio::time::Instant::now() + wait;
    let mut prefix: Vec<u8> = Vec::new();
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return FirstFramePeek::Pass(prefix);
        }
        match tokio::time::timeout(remaining, stream.next()).await {
            Err(_) | Ok(None) | Ok(Some(Err(_))) => return FirstFramePeek::Pass(prefix),
            Ok(Some(Ok(chunk))) => {
                prefix.extend_from_slice(&chunk);
                if sse_frame_end(&prefix).is_some() {
                    return match first_frame_error_object(&prefix) {
                        Some(err) => FirstFramePeek::Error(err),
                        None => FirstFramePeek::Pass(prefix),
                    };
                }
                if prefix.len() > 64 * 1024 {
                    // 错误帧只有几十字节;首帧超过 64 KiB 就不可能是它,别再等了。
                    return FirstFramePeek::Pass(prefix);
                }
            }
        }
    }
}

/// 上游 200 + SSE:错误帧可能在响应头之后数秒才到(网关先等它自己上游超时,
/// 实测 ~4.6s),而推理模型的首个真实 token 可能要等一分钟 —— 所以不等待、
/// 不改字节,只在一个轻量适配器里观察首帧:判定落地即记账(错误帧→失败/标记,
/// 真实帧或超长首帧→成功)。与 synapse 的 watchStreamVerdict 同款(2026-10-12:
/// 该形态此前完全绕过重试/标记/模拟,pi 等一切流式客户端在窗口里只有 400)。
fn watch_stream_verdict<S>(
    inner: S,
    health: Arc<Mutex<ModelHealth>>,
    model: String,
) -> impl Stream<Item = Result<Bytes, reqwest::Error>> + Send
where
    S: Stream<Item = Result<Bytes, reqwest::Error>> + Send + 'static,
{
    futures_util::stream::unfold(
        (Box::pin(inner), Vec::<u8>::new(), false, health, model),
        |(mut inner, mut buf, mut done, health, model)| async move {
            match futures_util::StreamExt::next(&mut inner).await {
                Some(Ok(chunk)) => {
                    if !done {
                        if model.is_empty() {
                            done = true;
                        } else {
                            buf.extend_from_slice(&chunk);
                            let verdict = sse_frame_end(&buf)
                                .map(|end| is_transient_stream_error(&buf[..end]))
                                .or_else(|| (buf.len() > 4096).then_some(false));
                            if let Some(bad) = verdict {
                                done = true;
                                buf.clear();
                                if let Ok(mut h) = health.lock() {
                                    if bad {
                                        if h.note_failure(&model) {
                                            eprintln!("[proxy] model marked unavailable after repeated channel-rotation failures (streamed frame): model={model}");
                                        }
                                    } else {
                                        h.note_success(&model);
                                    }
                                }
                            }
                        }
                    }
                    Some((Ok(chunk), (inner, buf, done, health, model)))
                }
                Some(Err(e)) => Some((Err(e), (inner, buf, true, health, model))),
                None => None,
            }
        },
    )
}

/// 流式请求的「上游响应头 / 首字节」deadline。实测该网关会挂住流式请求 30~60s 零字节
/// (HTTP 状态都不回),而 client 总超时是 600s —— 等于永远等不到。取 60s:成功样本首字节
/// 3.5s,而 1M 上下文的 Codex 大 prompt 预填确实可能要几十秒,压到 20s 会误杀正常慢启动。
const STREAM_FIRST_BYTE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// 流式首帧「预嗅」的等待上限(同 synapse 的 peekFirstFrameTimeout = 2s)。
const PEEK_FIRST_FRAME_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// provider 校验拒绝(流式 422 帧)时,用 stream:false 重放取回真实报错的等待上限。
const PROVIDER_VALIDATION_RECOVERY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

static SEQ: AtomicU64 = AtomicU64::new(0);
fn next_id(prefix: &str) -> String {
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{prefix}_{ts}_{n}")
}


// ---------------------------------------------------------------------------
// 渠道轮换失败记忆 + 工具调用模拟
// ---------------------------------------------------------------------------
//
// 网关把 gpt-6-sol / gpt-6.1-sol 路由到一条没有配置 chat→responses 路由的渠道,
// 窗口期可以长达小时级(2026-10-12 实测:一个窗口 09:13 起持续 1h45m 仍未结束),
// 期间这两个 id 的**原生工具调用**怎么发都失败(非流式硬 400,流式静默丢工具),
// 而同一时刻 gpt-6-luna / glm / claude / kimi 全部正常 —— 是这两个 id 的渠道问题。
//
// 上游不会改,所以这里自己把那层缺失的路由补上:
//   1. 工具定义写进 system 提示词(附 JSON Schema + 严格回复协议);
//   2. 工具历史重塑成纯文本(模型自己的调用按协议语法回放,工具结果变成
//      "[tool result] <name> -> <content>" 的 user 消息);
//   3. 模型按协议回的载荷解析回真正的 tool_calls,再交给既有的
//      chat→responses 转换器(流式走合成 chat 分片,不重写事件序列)。
//
// 只在「该模型刚被渠道轮换失败标记为不可用」时接管 —— 原生路径健康时完全不介入。

/// 允许模拟的模型(大小写不敏感子串匹配,与其它 pattern 一致)。
const EMULATION_MODELS: &str = "gpt-6-sol|gpt-6.1-sol";
/// 连续多少次渠道轮换失败后标记不可用。
const HEALTH_THRESHOLD: u32 = 2;
/// 标记持续时长;到期后进入探测期:只做一次不重试的原生尝试。
const HEALTH_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(300);
/// 状态表上限:模型 id 来自请求,不设上限等于给了客户端一个内存增长点。
const MAX_TRACKED_MODELS: usize = 512;
const MAX_MODEL_ID_LEN: usize = 128;

#[derive(Default)]
pub struct ModelHealth {
    failures: HashMap<String, u32>,
    unhealthy: HashMap<String, std::time::Instant>,
    probation: HashMap<String, bool>,
}

impl ModelHealth {
    fn note_success(&mut self, model: &str) {
        if model.is_empty() {
            return;
        }
        self.failures.remove(model);
        self.unhealthy.remove(model);
        self.probation.remove(model);
    }

    /// 记一次渠道轮换失败;返回是否「本次把它标记为不可用」。
    fn note_failure(&mut self, model: &str) -> bool {
        if model.is_empty() || model.len() > MAX_MODEL_ID_LEN {
            return false;
        }
        if !self.failures.contains_key(model) && self.failures.len() >= MAX_TRACKED_MODELS {
            return false; // fail-closed:不记账只会少标记,不会误标记
        }
        let probing = self.probation.remove(model).unwrap_or(false);
        let count = self.failures.entry(model.to_string()).or_insert(0);
        *count += 1;
        if !probing && *count < HEALTH_THRESHOLD {
            return false;
        }
        let first = !self.unhealthy.contains_key(model);
        self.unhealthy.insert(model.to_string(), std::time::Instant::now() + HEALTH_COOLDOWN);
        first
    }

    /// 是否处于不可用窗口;冷却到期则转入探测期(只探一次)。
    fn unavailable(&mut self, model: &str) -> bool {
        if model.is_empty() {
            return false;
        }
        let Some(until) = self.unhealthy.get(model).copied() else {
            return false;
        };
        if std::time::Instant::now() >= until {
            self.unhealthy.remove(model);
            self.probation.insert(model.to_string(), true);
            return false;
        }
        true
    }

    fn in_probation(&self, model: &str) -> bool {
        !model.is_empty() && self.probation.get(model).copied().unwrap_or(false)
    }
}

/// 形状分桶:渠道轮换失败只发生在「带工具」的形状上(缺的只有工具请求需要的
/// 那层路由),所以无工具请求的成功不能清掉工具桶的标记 —— 2026-10-12 本机
/// 部署实测:无工具成功清掉标记后,下一个工具请求又打满重试预算再吃 400。
fn health_key(model: &str, has_tools: bool) -> String {
    if model.is_empty() {
        return String::new();
    }
    if has_tools {
        format!("{model} [tools]")
    } else {
        model.to_string()
    }
}

fn emulation_model(model: &str) -> bool {
    should_convert(model, EMULATION_MODELS)
}

/// 工具定义搬进提示词、工具历史重塑为纯文本。什么都不做时返回 false。
/// content 的实际文本:字符串原样返回,parts 数组拼接其中的 text part。
/// Codex 的消息内容是 parts 数组 —— 只认字符串两边都出错:读会当空,写会
/// 覆盖(见 append_content_text)。
fn content_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => {
            let mut out = String::new();
            for p in parts {
                if p.get("type").and_then(|v| v.as_str()) != Some("text") {
                    continue;
                }
                let Some(t) = p.get("text").and_then(|v| v.as_str()) else { continue };
                if t.is_empty() {
                    continue;
                }
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(t);
            }
            out
        }
        _ => String::new(),
    }
}

/// 把一段块追加到 content 实际采用的形态里:字符串接尾,parts 数组追加一个
/// text part。2026-10-12 实测缺陷:Codex 的 system 消息是 parts,旧代码
/// as_str() 得到空串后整个覆盖 content,把原始指令全部丢掉。
fn append_content_text(content: &mut Value, text: &str) {
    match content {
        Value::Array(parts) => parts.push(json!({"type": "text", "text": text})),
        Value::String(s) => {
            *s = format!("{}\n\n{}", s.trim_end_matches('\n'), text);
        }
        _ => *content = Value::String(text.to_string()),
    }
}

fn emulate_tool_protocol(chat: &mut Value) -> bool {
    let Some(obj) = chat.as_object_mut() else { return false };
    let Some(tools) = obj.get("tools").and_then(|t| t.as_array()).cloned() else { return false };
    if tools.is_empty() {
        return false;
    }
    let mut schemas = Vec::new();
    for t in &tools {
        let f = t.get("function").unwrap_or(t);
        let mut entry = serde_json::Map::new();
        if let Some(name) = f.get("name").and_then(|v| v.as_str()) {
            entry.insert("name".into(), json!(name));
        }
        if let Some(d) = f.get("description").and_then(|v| v.as_str()) {
            entry.insert("description".into(), json!(d));
        }
        if let Some(p) = f.get("parameters") {
            entry.insert("parameters".into(), p.clone());
        }
        schemas.push(Value::Object(entry));
    }
    let protocol = format!(
        "You have tools available. Call one by replying with ONLY this JSON, no prose and no code fences:\n\
         {{\"tool_calls\":[{{\"name\":\"<tool name>\",\"arguments\":{{...}}}}]}}\n\
         If no tool is needed, answer normally in text. Tool results arrive as user messages \
         starting with [tool result]; use them, and call another tool only if you still need data.\n\
         Available tools (JSON Schema):\n{}",
        Value::Array(schemas)
    );

    // 工具历史重塑:tool 消息要带上它所回应的工具名,而名字只在前面那条 assistant 里。
    let mut names: HashMap<String, String> = HashMap::new();
    let mut reframed: Vec<Value> = Vec::new();
    if let Some(messages) = obj.get("messages").and_then(|m| m.as_array()).cloned() {
        for m in messages {
            let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
            match role {
                "assistant" => {
                    if let Some(calls) = m.get("tool_calls").and_then(|c| c.as_array()) {
                        let mut out_calls = Vec::new();
                        for c in calls {
                            let name = c.pointer("/function/name").and_then(|v| v.as_str()).unwrap_or("");
                            if let Some(id) = c.get("id").and_then(|v| v.as_str()) {
                                names.insert(id.to_string(), name.to_string());
                            }
                            let args = c
                                .pointer("/function/arguments")
                                .and_then(|v| v.as_str())
                                .and_then(|a| serde_json::from_str::<Value>(a).ok())
                                .unwrap_or(Value::Null);
                            out_calls.push(json!({"name": name, "arguments": args}));
                        }
                        let mut text = serde_json::to_string(&json!({"tool_calls": out_calls})).unwrap_or_default();
                        let prior = content_text(m.get("content"));
                        if !prior.is_empty() {
                            text = format!("{prior}\n{text}");
                        }
                        reframed.push(json!({"role": "assistant", "content": text}));
                        continue;
                    }
                }
                "tool" => {
                    let name = m
                        .get("tool_call_id")
                        .and_then(|v| v.as_str())
                        .and_then(|id| names.get(id).cloned())
                        .unwrap_or_else(|| "tool".to_string());
                    let content = content_text(m.get("content"));
                    reframed.push(json!({
                        "role": "user",
                        "content": format!("[tool result] {name} -> {content}")
                    }));
                    continue;
                }
                _ => {}
            }
            reframed.push(m);
        }
    }

    // 协议放最前:已有 system 就按内容实际形态追加,没有就新插一条。
    let mut inserted = false;
    for m in reframed.iter_mut() {
        if m.get("role").and_then(|v| v.as_str()) == Some("system") {
            match m.get_mut("content") {
                Some(c) => append_content_text(c, &protocol),
                None => m["content"] = json!(protocol),
            }
            inserted = true;
            break;
        }
    }
    if !inserted {
        reframed.insert(0, json!({"role": "system", "content": protocol}));
    }

    obj.insert("messages".into(), Value::Array(reframed));
    obj.remove("tools");
    obj.remove("tool_choice");
    true
}

/// 从模型回复里取出协议调用。允许前后夹带散文(模型常这么干)。
fn parse_emulated_tool_call(content: &str) -> Option<(String, String)> {
    let start = content.find("{\"tool_calls\"").or_else(|| {
        content.find("tool_calls").and_then(|idx| content[..idx].rfind('{'))
    })?;
    // 用 Deserializer 只取第一个 JSON 值:模型常在 JSON 后面补一句解释或收尾的
    // 代码围栏,from_str 遇到尾随文本会整体报错(Go 侧的 Decoder 行为一致)。
    let mut de = serde_json::Deserializer::from_str(&content[start..]);
    let parsed = Value::deserialize(&mut de).ok()?;
    let first = parsed.get("tool_calls")?.as_array()?.first()?.clone();
    let name = first.get("name")?.as_str()?.trim().to_string();
    if name.is_empty() {
        return None;
    }
    let args = match first.get("arguments") {
        Some(Value::Null) | None => "{}".to_string(),
        Some(Value::String(s)) if s.trim().is_empty() => "{}".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => serde_json::to_string(other).ok()?,
    };
    if serde_json::from_str::<Value>(&args).is_err() {
        return None;
    }
    Some((name, args))
}

/// 把解析出的调用写回 chat 响应,交给既有转换器。
fn apply_emulated_tool_call(chat: &mut Value, call_id: &str, name: &str, arguments: &str) -> bool {
    let Some(choice) = chat.get_mut("choices").and_then(|c| c.get_mut(0)) else { return false };
    let Some(message) = choice.get_mut("message") else { return false };
    message["content"] = json!("");
    message["tool_calls"] = json!([{
        "id": call_id, "type": "function",
        "function": {"name": name, "arguments": arguments}
    }]);
    choice["finish_reason"] = json!("tool_calls");
    true
}

/// 把完整 chat 回复渲染成 chat SSE 分片,喂给既有的 transform_chat_sse。
fn synthesize_chat_sse(chat: &Value) -> String {
    let mut out = String::new();
    let base_id = chat.get("id").and_then(|v| v.as_str()).unwrap_or("chatcmpl-emu");
    let model = chat.get("model").and_then(|v| v.as_str()).unwrap_or("");
    let created = chat.get("created").and_then(|v| v.as_i64()).unwrap_or(0);
    let mut push = |delta: Value, finish: Value| {
        let chunk = json!({
            "id": base_id, "object": "chat.completion.chunk", "created": created, "model": model,
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]
        });
        out.push_str("data: ");
        out.push_str(&chunk.to_string());
        out.push_str("\n\n");
    };
    let choice = chat.get("choices").and_then(|c| c.get(0));
    let message = choice.and_then(|c| c.get("message"));
    push(json!({"role": "assistant"}), Value::Null);
    if let Some(content) = message.and_then(|m| m.get("content")).and_then(|v| v.as_str()) {
        if !content.is_empty() {
            push(json!({"content": content}), Value::Null);
        }
    }
    if let Some(calls) = message.and_then(|m| m.get("tool_calls")).and_then(|v| v.as_array()) {
        for (i, c) in calls.iter().enumerate() {
            push(json!({"tool_calls": [{
                "index": i,
                "id": c.get("id").cloned().unwrap_or(json!("")),
                "type": "function",
                "function": c.get("function").cloned().unwrap_or(json!({}))
            }]}), Value::Null);
        }
    }
    let finish = choice.and_then(|c| c.get("finish_reason")).and_then(|v| v.as_str()).unwrap_or("stop");
    push(json!({}), json!(finish));
    if let Some(usage) = chat.get("usage") {
        let tail = json!({
            "id": base_id, "object": "chat.completion.chunk", "created": created, "model": model,
            "choices": [], "usage": usage
        });
        out.push_str("data: ");
        out.push_str(&tail.to_string());
        out.push_str("\n\n");
    }
    out.push_str("data: [DONE]\n\n");
    out
}

fn emulated_call_id() -> String {
    next_id("call_emu")
}

// ---------------------------------------------------------------------------
// 模型转换规则
// ---------------------------------------------------------------------------

/// 模型 id 是否需要走 Responses→Chat 转换(大小写不敏感子串匹配;`*` 匹配全部)。
pub fn should_convert(model: &str, pattern: &str) -> bool {
    let m = model.to_lowercase();
    pattern
        .split('|')
        .map(|p| p.trim().to_lowercase())
        .filter(|p| !p.is_empty())
        .any(|p| p == "*" || m.contains(&p))
}

/// 模型是否属于受上面四条限制的 gpt-6 族。
fn gpt6_family(model: &str) -> bool {
    should_convert(model, GPT6_LIMITS_PATTERN)
}

/// 网关按 id 钉死采样参数的模型(2026-11-04 实测、2026-12-23 复测):
/// - `kimi-k3.1-pro`:只接受 `temperature: 1` 与 `top_p: 0.95`,其它值一律 400;
/// - `claude-opus-5.6` / `claude-sonnet-5.6`:官方已把非默认采样参数标记为不支持,
///   网关实测非 1.0 / 0.99 的 temperature/top_p 会 400/502(`temperature is deprecated`
///   或 `Non-default sampling parameters are not supported on this model`)。
/// 两个参数都省略时网关走默认值(即允许的值)。转换路径直接剥掉它们,
/// 免得客户端带上采样参数就换来一个 400。
pub(crate) fn sampling_locked_model(model: &str) -> bool {
    let m = model.trim();
    m.eq_ignore_ascii_case("kimi-k3.1-pro")
        || m.eq_ignore_ascii_case("claude-opus-5.6")
        || m.eq_ignore_ascii_case("claude-sonnet-5.6")
}

/// 带工具时采样参数的处理策略。
#[derive(Clone, Copy, PartialEq)]
enum SamplingPolicy {
    /// 带工具即剥(luna 只收 temperature 默认值,top_p 时好时坏)。
    OnTools,
    /// 无工具也剥(与 OnTools 同效,保留给未来的 id)。
    Always,
}

/// 一个 gpt-6 id 在网关 chat 路由上的 effort 能力(2026-10-10 实测,见族说明)。
struct Gpt6Caps {
    /// 上游接受的 reasoning_effort 集合。
    efforts: &'static [&'static str],
    /// 带工具的回合回落到该档位。
    tools_effort: &'static str,
    /// 是否无视客户端档位、带工具时一律用 tools_effort(luna 跨渠道唯一稳定的形状)。
    force_tools_effort: bool,
    /// 采样参数策略。
    sampling: SamplingPolicy,
}

const GPT6_EFFORTS_LUNA: &[&str] = &["none", "low", "medium", "high", "xhigh"];
const GPT6_EFFORTS_SOL: &[&str] = &["low", "medium", "high", "xhigh", "max"];

/// 只按精确 id 匹配:档位集合发错一个值,上游就是硬 400,比漏配更难排查。
/// 未登记的 id(新成员、带日期后缀的别名)走保守默认:low 在两个已测 id 的集合里都存在。
fn gpt6_caps(model: &str) -> Gpt6Caps {
    match model.to_lowercase().as_str() {
        "gpt-6-luna" => Gpt6Caps {
            efforts: GPT6_EFFORTS_LUNA,
            // 2026-10-10 复测:tools×effort 互斥已不成立,客户端给的低/中/高档位照发;
            // 只有档位缺失或不被接受时才回落到 none(历史上唯一跨渠道稳定的形状)。
            tools_effort:      "none",
            force_tools_effort: false,
            // luna 只接受 temperature 的默认值:不带工具、客户端又没给 effort 时,
            // 带采样参数就是 400(2026-09-29 实测),所以对它一律剥。
            sampling: SamplingPolicy::Always,
        },
        "gpt-6-sol" | "gpt-6.1-sol" => Gpt6Caps {
            efforts: GPT6_EFFORTS_SOL,
            tools_effort: "low",
            force_tools_effort: false,
            sampling: SamplingPolicy::OnTools,
        },
        // 2026-12-23 实测:gpt-6.3-astra 的 chat 路由偶发拒绝 temperature(不支持该参数),
        // 和其它 gpt-6 族同口径;不带工具也偶发 400,所以一律剥掉采样参数。
        "gpt-6.3-astra" => Gpt6Caps {
            efforts: GPT6_EFFORTS_SOL,
            tools_effort: "low",
            force_tools_effort: false,
            sampling: SamplingPolicy::Always,
        },
        _ => Gpt6Caps {
            efforts: GPT6_EFFORTS_SOL,
            tools_effort: "low",
            force_tools_effort: false,
            sampling: SamplingPolicy::OnTools,
        },
    }
}

impl Gpt6Caps {
    /// 带不带工具时是否必须剥掉 temperature/top_p。
    fn strips_sampling(&self, has_tools: bool) -> bool {
        match self.sampling {
            SamplingPolicy::OnTools => has_tools,
            SamplingPolicy::Always => true,
        }
    }

    /// 该请求最终要发的 reasoning_effort;None = 不发该参数。
    fn effort_for(&self, requested: &str, has_tools: bool) -> Option<String> {
        if has_tools {
            // 带工具的回合必须显式发一个上游接受的档位:luna 省略会落进互斥 400,
            // sol 拒收 none 且省略也不稳。
            if self.force_tools_effort || !self.efforts.contains(&requested) {
                return Some(self.tools_effort.to_string());
            }
            return Some(requested.to_string());
        }
        if requested.is_empty()
            || matches!(requested, "none" | "off" | "disabled")
            || !self.efforts.contains(&requested)
        {
            return None;
        }
        Some(requested.to_string())
    }
}

// ---------------------------------------------------------------------------
// Responses → Chat(请求方向)
// ---------------------------------------------------------------------------

/// 把一条 responses message 的 content 数组转成 chat 的 content(字符串或 parts 数组)。
fn message_content_to_chat(content: &Value) -> Value {
    let arr = content.as_array().cloned().unwrap_or_default();
    let mut parts: Vec<Value> = Vec::new();
    for p in &arr {
        match p.get("type").and_then(|v| v.as_str()).unwrap_or("") {
            // output_text/summary_text 出现在回放的历史里:Codex 把上一轮 assistant
            // 消息按 Responses 输出线形(output_text parts)原样回传;只认 input_text
            // 会把整段历史丢成空 content(模型看不到自己说过什么,严格上游还会拒收
            // 空 assistant 消息)。
            "input_text" | "output_text" | "summary_text" => {
                if let Some(t) = p.get("text").and_then(|v| v.as_str()) {
                    parts.push(json!({"type": "text", "text": t}));
                }
            }
            "refusal" => {
                // 历史里的拒答文案当正文带入(chat 无 refusal 概念)
                if let Some(r) = p.get("refusal").and_then(|v| v.as_str()) {
                    parts.push(json!({"type": "text", "text": r}));
                }
            }
            "input_image" => {
                // 5.6 原生多模态:把 image_url 原样带过去(v1 尽力而为;失败上游会报错)。
                let mut part = json!({"type": "image_url"});
                let mut url_obj = serde_json::Map::new();
                if let Some(u) = p.get("image_url").and_then(|v| v.as_str()) {
                    url_obj.insert("url".into(), json!(u));
                } else if let Some(d) = p.get("data").and_then(|v| v.as_str()) {
                    url_obj.insert("url".into(), json!(d));
                }
                part["image_url"] = json!(url_obj);
                parts.push(part);
            }
            _ => {}
        }
    }
    if parts.is_empty() {
        Value::String(String::new())
    } else if parts.len() == 1 && parts[0].get("type") == Some(&Value::String("text".into())) {
        parts[0]["text"].clone()
    } else {
        json!(parts)
    }
}

fn role_to_chat_role(role: &str) -> &'static str {
    match role {
        "developer" | "system" => "system",
        "user" => "user",
        "assistant" => "assistant",
        _ => "user",
    }
}

/// Responses 工具定义 → chat tools(必须映射为顶层 tools,严禁塞进 content)。
fn responses_tool_to_chat_tool(tool: &Value) -> Option<Value> {
    let t = tool.get("type").and_then(|v| v.as_str()).unwrap_or("");
    match t {
        "function" => {
            let name = tool.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if name.is_empty() {
                return None;
            }
            let mut f = serde_json::Map::new();
            f.insert("name".into(), json!(name));
            if let Some(d) = tool.get("description") {
                f.insert("description".into(), d.clone());
            }
            f.insert("parameters".into(), with_object_type(tool.get("parameters")));
            if let Some(s) = tool.get("strict") {
                f.insert("strict".into(), s.clone());
            }
            Some(json!({"type": "function", "function": json!(f)}))
        }
        "custom" => {
            // Codex 的 freeform(apply_patch 等)在 chat 通道无法使用,丢弃(与顶层 type 过滤一致)。
            None
        }
        "namespace" => {
            // 命名空间工具 → 每个子 function 拍平为 `namespace.name`,
            // 工具调用时反向映射为 namespace 项(v1 尽量覆盖)。
            let ns = tool.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let children = tool
                .get("tools")
                .or_else(|| tool.get("children"))
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let mut out = Vec::new();
            for child in children {
                if let Some(mut f) = responses_tool_to_chat_tool(&child) {
                    let nm = child.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    f["function"]["name"] = json!(format!("{}.{}", ns, nm));
                    out.push(f);
                }
            }
            if out.len() == 1 {
                out.pop()
            } else if out.is_empty() {
                None
            } else {
                None // 多子函数的 namespace 展开为多工具,由上层处理
            }
        }
        _ => None,
    }
}

/// 工具 schema 兜底:若干上游要求 `parameters` 带顶层 `type:"object"`。
/// 缺省/空 schema 补最小对象;已有 type 或非对象 schema 原样透传。
fn with_object_type(p: Option<&Value>) -> Value {
    match p {
        None | Some(Value::Null) => json!({"type": "object"}),
        Some(Value::Object(m)) => {
            if m.contains_key("type") {
                Value::Object(m.clone())
            } else {
                let mut m = m.clone();
                m.insert("type".into(), json!("object"));
                Value::Object(m)
            }
        }
        Some(other) => other.clone(),
    }
}

/// tool_choice 归一化为 chat 形态。字符串形 auto/none/required 原样;对象形:
/// Responses 扁平 `{"type":"function","name":…}` 要嵌进 chat 的 `function` 子对象,
/// Cursor 系 `{"type":"tool"|"any"}` → "required"。特别注意 `{"type":"none"}` 不能
/// 降级成 auto —— 那会把客户端明确禁用的工具重新打开。
fn tool_choice_to_chat(tc: &Value) -> Value {
    if let Some(s) = tc.as_str() {
        return match s {
            "auto" | "none" | "required" => json!(s),
            _ => json!("auto"),
        };
    }
    match tc.get("type").and_then(|v| v.as_str()).unwrap_or("") {
        "auto" | "none" => json!(tc.get("type").and_then(|v| v.as_str()).unwrap_or("auto")),
        "required" | "tool" | "any" => json!("required"),
        "function" => {
            let name = tc
                .get("function")
                .and_then(|v| v.get("name"))
                .or_else(|| tc.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if name.is_empty() {
                json!("required")
            } else {
                json!({"type": "function", "function": {"name": name}})
            }
        }
        _ => json!("auto"),
    }
}

/// function_call_output 的 output(string 或 parts 数组)→ chat tool 消息 content。
/// 图片 part 转 image_url,文本类 part 转 text;空 parts 退化为空字符串。
fn tool_output_to_chat(output: Option<&Value>) -> Value {
    match output {
        Some(Value::Array(parts)) => {
            let mut chat_parts: Vec<Value> = Vec::new();
            for p in parts {
                match p.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                    "input_image" | "output_image" | "image_url" => {
                        let url = p
                            .get("image_url")
                            .and_then(|v| v.as_str())
                            .or_else(|| p.get("data").and_then(|v| v.as_str()))
                            .unwrap_or("");
                        chat_parts.push(json!({"type": "image_url", "image_url": {"url": url}}));
                    }
                    _ => {
                        if let Some(t) = p.get("text").and_then(|v| v.as_str()) {
                            chat_parts.push(json!({"type": "text", "text": t}));
                        }
                    }
                }
            }
            if chat_parts.is_empty() {
                Value::String(String::new())
            } else {
                json!(chat_parts)
            }
        }
        Some(Value::String(s)) => Value::String(s.clone()),
        Some(v) => Value::String(v.to_string()),
        None => Value::String(String::new()),
    }
}

/// system 消息的文本(用于"instructions 是否已在输入里"比较;content 可能是字符串或 parts)。
fn system_message_text(m: &Value) -> Option<String> {
    if m.get("role").and_then(|v| v.as_str()) != Some("system") {
        return None;
    }
    Some(match m.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(|v| v.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    })
}

/// Responses 的 `response_format` / `text.format` → chat `response_format`。
/// json_schema 在 Responses 官方线形里是扁平的(name/schema/strict 直接挂在 format
/// 对象上;Codex 的结构化输出即 text.format 扁平形),chat 要求嵌进 `json_schema`
/// 子对象;两种嵌套都接受(嵌套形优先)。json_object / text 两边同构,原样带。
fn response_format_to_chat(body: &Value) -> Option<Value> {
    let raw = body
        .get("response_format")
        .filter(|v| v.is_object())
        .or_else(|| body.pointer("/text/format").filter(|v| v.is_object()))?;
    match raw.get("type").and_then(|v| v.as_str()).unwrap_or("") {
        "json_schema" => {
            let src = raw.get("json_schema").filter(|v| v.is_object()).unwrap_or(raw);
            let schema = src.get("schema")?; // 缺 schema 构不成合法 chat 请求 → 不映射
            // chat 校验 name 非空(Codex guardian 的 text.format 就不带 name;
            // 名字只用于展示,对约束无影响)
            let name = src
                .get("name")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("final_output");
            let mut js = serde_json::Map::new();
            js.insert("name".into(), json!(name));
            js.insert("schema".into(), schema.clone());
            if let Some(strict) = src.get("strict") {
                js.insert("strict".into(), strict.clone());
            }
            Some(json!({"type": "json_schema", "json_schema": js}))
        }
        "json_object" | "text" | "" => Some(raw.clone()),
        // 未知类型:宁可不带,也不把畸形参数发给上游换 400
        _ => None,
    }
}

/// tool_call 的 arguments 归一化:空串 / 空白 / null / 缺失一律给 "{}"。
/// 网关的 provider 反序列化器要求 tool_call 必须带 `arguments` 键(缺键 → HTTP 422
/// "missing field `arguments`",网关流式下包成 "Provider returned 422",2026-12-25 实测);
/// 空串虽被网关接受,严格上游会按 JSON 解析参数 —— "{}" 才是标准空参(同 synapse v0.7.3)。
fn normalize_tool_arguments(raw: Option<&Value>) -> String {
    match raw {
        None | Some(Value::Null) => "{}".to_string(),
        Some(Value::String(s)) => {
            if s.trim().is_empty() {
                "{}".to_string()
            } else {
                s.clone()
            }
        }
        Some(v) => v.to_string(),
    }
}

/// 把回答 assistant tool_calls 的 tool 消息挪回它正后面(同 synapse v0.7.1)。
///
/// Responses 的 input 按 call_id 配对 function_call / function_call_output;Codex 会在
/// 一轮工具调用中间插进一条 user/developer 消息(回合中改 goal,2026-12-15 实测)。
/// chat 协议要求 role=tool 的消息紧跟带 tool_calls 的 assistant 消息,否则上游 400
/// "Messages with role 'tool' must be a response to a preceding message with 'tool_calls'"
/// —— 客户端每轮重放同一份历史,这个线程从此永久失败。
///
/// 处理:把这组调用对应的 tool 消息全部挪到 assistant 之后,被打断的消息按原序排在其后。
/// 调用凑不齐(中间夹了另一个 assistant tool 回合、或缺输出)的块原样不动 —— 重排也
/// 修不好,丢消息更不行。
fn normalize_tool_message_order(messages: &mut Vec<Value>) {
    let mut i = 0usize;
    while i < messages.len() {
        let call_ids: Vec<String> = if messages[i].get("role").and_then(|v| v.as_str()) == Some("assistant") {
            messages[i]
                .get("tool_calls")
                .and_then(|v| v.as_array())
                .map(|calls| {
                    calls
                        .iter()
                        .filter_map(|c| c.get("id").and_then(|v| v.as_str()))
                        .filter(|id| !id.is_empty())
                        .map(|id| id.to_string())
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        if call_ids.is_empty() {
            i += 1;
            continue;
        }

        let mut pending: Vec<String> = call_ids;
        let mut tools: Vec<Value> = Vec::new();
        let mut deferred: Vec<Value> = Vec::new();
        let mut j = i + 1;
        while j < messages.len() && !pending.is_empty() {
            let role = messages[j].get("role").and_then(|v| v.as_str()).unwrap_or("");
            if role == "tool" {
                if let Some(id) = messages[j].get("tool_call_id").and_then(|v| v.as_str()) {
                    if let Some(pos) = pending.iter().position(|p| p == id) {
                        pending.remove(pos);
                        tools.push(messages[j].clone());
                        j += 1;
                        continue;
                    }
                }
            } else if role == "assistant"
                && messages[j]
                    .get("tool_calls")
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false)
            {
                break; // 另一个工具回合挡在中间
            }
            deferred.push(messages[j].clone());
            j += 1;
        }
        if pending.is_empty() && !deferred.is_empty() {
            let mut reordered: Vec<Value> = Vec::with_capacity(messages.len());
            reordered.extend_from_slice(&messages[..=i]);
            reordered.extend(tools.iter().cloned());
            reordered.extend(deferred.iter().cloned());
            reordered.extend_from_slice(&messages[j..]);
            *messages = reordered;
            i += 1 + tools.len(); // 下一轮看被打断的消息
        } else {
            i += 1;
        }
    }
}

/// Responses 请求体 → Chat Completions 请求体。
pub fn responses_to_chat(body: &Value) -> Value {
    let mut out = serde_json::Map::new();

    if let Some(m) = body.get("model") {
        out.insert("model".into(), m.clone());
    }

    let mut messages: Vec<Value> = Vec::new();

    // input:item 数组(标准)或纯字符串(单轮 user);两者皆空时回退旧 prompt 字段
    let mut input_items: Vec<Value> = Vec::new();
    let mut input_str = String::new();
    match body.get("input") {
        Some(Value::Array(items)) => input_items = items.clone(),
        Some(Value::String(s)) => input_str = s.clone(),
        _ => {}
    }
    if input_items.is_empty() && input_str.is_empty() {
        match body.get("prompt") {
            Some(Value::Array(items)) => input_items = items.clone(),
            Some(Value::String(s)) => input_str = s.clone(),
            _ => {}
        }
    }
    if !input_str.is_empty() {
        messages.push(json!({"role": "user", "content": input_str}));
    }

    for item in &input_items {
        let typ = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match typ {
            "message" => {
                let role = item.get("role").and_then(|v| v.as_str()).unwrap_or("user");
                let content = item.get("content").cloned().unwrap_or_else(|| json!([]));
                let chat_content = message_content_to_chat(&content);
                messages.push(json!({"role": role_to_chat_role(role), "content": chat_content}));
            }
            "function_call" => {
                let call_id = item
                    .get("call_id")
                    .or_else(|| item.get("id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                // 回放还原:响应方向把 chat 扁平名 `ns__func` 拆成 name + namespace
                // 两项(见 chat_message_to_output_items),Codex 回放时原样带回;
                // 这里必须拼回扁平名,否则上游 tools 列表里没有该名字(MCP 工具的
                // 第二轮调用会 400/历史错乱)。
                let raw_name = item.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let name = match item.get("namespace").and_then(|v| v.as_str()) {
                    Some(ns) if !ns.is_empty() && !raw_name.is_empty() => {
                        format!("{ns}__{raw_name}")
                    }
                    _ => raw_name.to_string(),
                };
                // arguments 正常是 JSON 字符串(原样透传,不再序列化 —— 否则 chat 上游
                // 收到 "\"{}\"" 双重编码);少数客户端发对象时序列化成字符串。空/空白/
                // null/缺失统一归一成 "{}"(见 normalize_tool_arguments)。
                let arguments = normalize_tool_arguments(item.get("arguments"));
                let tool_call = json!({
                    "id": call_id,
                    "type": "function",
                    "function": {"name": name, "arguments": arguments}
                });
                // 并行调用:Codex 把上一轮的 N 个 function_call 作为连续 item 回放;
                // chat 语义是「一条 assistant 消息 + N 个 tool_calls」,且严格上游
                // 拒收连续 assistant 回合 → 上一条是 assistant 时并入其 tool_calls。
                let mut merged = false;
                if let Some(last) = messages.last_mut().and_then(|m| m.as_object_mut()) {
                    if last.get("role").and_then(|v| v.as_str()) == Some("assistant") {
                        match last.get_mut("tool_calls").and_then(|v| v.as_array_mut()) {
                            Some(arr) => arr.push(tool_call.clone()),
                            None => {
                                last.insert("tool_calls".into(), json!([tool_call.clone()]));
                            }
                        }
                        merged = true;
                    }
                }
                if !merged {
                    messages.push(json!({
                        "role": "assistant",
                        "content": Value::Null,
                        "tool_calls": [tool_call]
                    }));
                }
            }
            "function_call_output" => {
                let call_id = item.get("call_id").and_then(|v| v.as_str()).unwrap_or("");
                let output = tool_output_to_chat(item.get("output"));
                messages.push(json!({"role": "tool", "tool_call_id": call_id, "content": output}));
            }
            "reasoning" | "additional_tools" => { /* 丢弃:chat 无对应内容项 */ }
            _ => {}
        }
    }

    // instructions(顶层)→ 前置 system。与对照实现"输入里有 system 消息就跳过"不同,
    // 这里只在已存在**同文**system 消息时才跳过:Codex 的 base instructions 只走
    // instructions 字段,"存在 system 消息"并不等于"指令已在输入里",无条件跳过会把
    // 整个系统提示丢掉;而纯重复文案(客户端把 instructions 又抄进 input)才是要避免的。
    if let Some(inst) = body.get("instructions").and_then(|v| v.as_str()) {
        let inst = inst.trim();
        let already = messages
            .iter()
            .any(|m| system_message_text(m).as_deref() == Some(inst));
        if !inst.is_empty() && !already {
            messages.insert(0, json!({"role": "system", "content": inst}));
        }
    }

    normalize_tool_message_order(&mut messages);
    out.insert("messages".into(), json!(messages));

    // 工具:顶层 tools(标准映射)
    if let Some(tools) = body.get("tools").and_then(|v| v.as_array()) {
        let mut out_tools: Vec<Value> = Vec::new();
        for t in tools {
            let typ = t.get("type").and_then(|v| v.as_str()).unwrap_or("");
            // chat 上游只接受 function；Codex 的 custom(freeform apply_patch)/web_search/
            // tool_search 在 chat 通道无法使用,直接丢弃(对齐 cc-switch ProxyChat 型档)。
            if typ != "function" && typ != "namespace" {
                continue;
            }
            if typ == "namespace" {
                let ns = t.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let children = t
                    .get("tools")
                    .or_else(|| t.get("children"))
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                for child in children {
                    if let Some(mut f) = responses_tool_to_chat_tool(&child) {
                        let nm = child.get("name").and_then(|v| v.as_str()).unwrap_or("");
                        // OpenAI 兼容 function name 仅允许 ^[a-zA-Z0-9_-]+$ 且 <=64;
                        // 用 __ 连接(namespace 本身可含 __,如 mcp__x,故反向用最后一个 __ 切分)。
                        let flat = format!("{}__{}", ns, nm);
                        if flat.len() > CHAT_TOOL_NAME_MAX_LEN {
                            continue; // 超长直接丢弃该子工具,避免发畸形工具名导致上游 400
                        }
                        f["function"]["name"] = json!(flat);
                        out_tools.push(f);
                    }
                }
            } else if let Some(f) = responses_tool_to_chat_tool(t) {
                out_tools.push(f);
            }
        }
        if !out_tools.is_empty() {
            out.insert("tools".into(), json!(out_tools));
        }
    }

    // tool_choice 归一化(Responses 扁平形 → chat 嵌套形;none 不得降级为 auto)
    if let Some(tc) = body.get("tool_choice") {
        out.insert("tool_choice".into(), tool_choice_to_chat(tc));
    }

    let model = body.get("model").and_then(|v| v.as_str()).unwrap_or("");
    let ml = model.to_lowercase();
    let gpt6 = gpt6_family(model);

    // 结构化输出:text.format(Codex 结构化输出/guardian 走这条)或 response_format。
    // gpt-6 族照常映射:上游说明里的「json_schema 不支持」只对 Responses 路由成立,而我们
    // 转换后打到的是 chat —— 实测该族在 chat 上接受 json_schema 并真的约束输出
    // (见 GPT6_LIMITS_PATTERN ④),剥掉反而白丢结构化输出。
    if let Some(rf) = response_format_to_chat(body) {
        out.insert("response_format".into(), rf);
    }

    // max_output_tokens → max_completion_tokens(gpt-5/gpt-6/o 系)或 max_tokens
    // (gpt-6 实测只收 max_completion_tokens,发 max_tokens 直接 400)
    if let Some(m) = body.get("max_output_tokens") {
        let key = if ml.starts_with("o") || ml.contains("gpt-5") || ml.contains("gpt-6") { "max_completion_tokens" } else { "max_tokens" };
        out.insert(key.into(), m.clone());
    }

    // reasoning.effort → chat reasoning_effort:网关对各厂商会自行转成对应思考参数
    // (实测 deepseek/glm/kimi/gemini/gpt-5.6 等全模型接受 low/high/max)。
    // 唯 "none"/"off"/"disabled" 不作为该参数发送:实测 claude-* / gemini-3.7-flash /
    // grok-4.6 拒收 "none"(报 Invalid reasoning_effort / THINKING_LEVEL_MINIMAL),
    // 发送则 400;改用 omit(让上游走默认),安全且不崩。
    // 例外见下面 gpt6 分支:对 gpt-6 族「省略」恰恰是坏形状。
    let has_tools = out.contains_key("tools");
    let requested_effort = body
        .get("reasoning")
        .and_then(|v| v.get("effort"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if gpt6 {
        // 按 id 决定档位(见 gpt6_caps):带工具的回合必须显式发该 id 接受的值,
        // 客户端给"思考关闭"而该 id 没有 none 档时,落到该 id 的下限(sol = low)。
        if let Some(effort) = gpt6_caps(model).effort_for(&requested_effort, has_tools) {
            out.insert("reasoning_effort".into(), json!(effort));
        }
    } else if let Some(effort) = body
        .get("reasoning")
        .and_then(|v| v.get("effort"))
        .and_then(|v| v.as_str())
    {
        let e = effort.trim().to_ascii_lowercase();
        if !matches!(e.as_str(), "none" | "off" | "disabled") {
            out.insert("reasoning_effort".into(), json!(effort));
        }
    }

    // parallel_tool_calls / user 同名透传(Codex 必发 parallel_tool_calls)。
    // temperature / top_p:按 id 的策略剥(见 gpt6_caps)——Sol 只在带工具时拒收,
    // luna 一律只认默认值;其余模型照旧透传。
    for k in ["temperature", "top_p", "stream", "parallel_tool_calls", "user"] {
        if matches!(k, "temperature" | "top_p")
            && (sampling_locked_model(model)
                || (gpt6 && gpt6_caps(model).strips_sampling(has_tools)))
        {
            continue;
        }
        if let Some(v) = body.get(k) {
            out.insert(k.into(), v.clone());
        }
    }

    // 流式时让上游回传 usage 到最后一个 SSE 块
    if body.get("stream").and_then(|v| v.as_bool()).unwrap_or(false) {
        out.insert("stream_options".into(), json!({"include_usage": true}));
    }

    Value::Object(out)
}

// ---------------------------------------------------------------------------
// Chat → Responses(响应方向,非流式)
// ---------------------------------------------------------------------------

fn chat_usage_to_responses(usage: Option<&Value>) -> Value {
    let Some(u) = usage.filter(|v| v.is_object()) else {
        return json!({
            "input_tokens": 0,
            "input_tokens_details": {"cached_tokens": 0},
            "output_tokens": 0,
            "total_tokens": 0,
            "output_tokens_details": {"reasoning_tokens": 0},
            "cached_tokens": 0
        });
    };
    let num = |k: &str| u.get(k).and_then(|v| v.as_u64()).unwrap_or(0);
    let input = num("prompt_tokens");
    let output = num("completion_tokens");
    let cached = u
        .pointer("/prompt_tokens_details/cached_tokens")
        .or_else(|| u.pointer("/input_tokens_details/cached_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let cache_write = u
        .pointer("/prompt_tokens_details/cache_write_tokens")
        .or_else(|| u.pointer("/input_tokens_details/cache_write_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let reasoning = u
        .pointer("/completion_tokens_details/reasoning_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    json!({
        "input_tokens": input,
        "output_tokens": output,
        "total_tokens": num("total_tokens"),
        "cached_tokens": cached,
        "input_tokens_details": {"cached_tokens": cached, "cache_write_tokens": cache_write},
        "output_tokens_details": {"reasoning_tokens": reasoning}
    })
}

/// 未完成原因(Responses 的 incomplete_details.reason)。Codex 只在
/// response.incomplete 事件上读它并向上抛错("Incomplete response returned,
/// reason: ..."),response.completed 的 status 字段它不解析。
fn incomplete_reason(finish_reason: Option<&str>) -> Option<&'static str> {
    match finish_reason {
        Some("length") => Some("max_output_tokens"),
        Some("content_filter") => Some("content_filter"),
        // refusal(拒答)也报 incomplete,但没有 details.reason(对齐 OpenAI 线形)
        _ => None,
    }
}

fn finish_status(finish_reason: Option<&str>) -> &'static str {
    match finish_reason {
        Some("length") | Some("content_filter") | Some("refusal") => "incomplete",
        _ => "completed",
    }
}

/// chat message(assistant)+tool_calls → responses output items。
pub fn chat_message_to_output_items(
    message: &Value,
    model: &str,
    start: usize,
) -> Vec<Value> {
    let mut out = Vec::new();
    // 思考内容(deepseek 系 message.reasoning_content / 部分网关 message.reasoning):
    // 转成 reasoning item,按 OpenAI 原生线形排在 message 之前。
    let think = message
        .get("reasoning_content")
        .and_then(|v| v.as_str())
        .or_else(|| message.get("reasoning").and_then(|v| v.as_str()))
        .unwrap_or("");
    if !think.is_empty() {
        out.push(json!({
            "type": "reasoning",
            "id": next_id("rs"),
            "status": "completed",
            "summary": [{"type": "summary_text", "text": think}]
        }));
    }
    let content = message.get("content");
    let mut text = match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(|v| v.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    };
    // 拒答文案并入正文(同流式:Codex 没有 refusal content part 变体)
    text.push_str(message.get("refusal").and_then(|v| v.as_str()).unwrap_or(""));
    if !text.is_empty() {
        out.push(json!({
            "type": "message",
            "id": next_id("msg"),
            "status": "completed",
            "role": "assistant",
            "content": [{"type": "output_text", "text": text, "annotations": []}]
        }));
    }
    if let Some(calls) = message.get("tool_calls").and_then(|v| v.as_array()) {
        for (i, tc) in calls.iter().enumerate() {
            let call_id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let name = tc.get("function").and_then(|v| v.get("name")).and_then(|v| v.as_str()).unwrap_or("");
            let arguments = tc.get("function").and_then(|v| v.get("arguments")).and_then(|v| v.as_str()).unwrap_or("{}");
            let (final_name, ns) = match name.rfind("__") {
                Some(sep) => (name[sep + 2..].to_string(), name[..sep].to_string()),
                None => (name.to_string(), String::new()),
            };
            let mut item = json!({
                "type": "function_call",
                "id": next_id("fc"),
                "call_id": if call_id.is_empty() { format!("fc_{}", next_id("")) } else { call_id.to_string() },
                "arguments": arguments,
                "status": "completed",
                "name": final_name,
            });
            if !ns.is_empty() {
                item["namespace"] = json!(ns);
            }
            let _ = start;
            let _ = i;
            out.push(item);
        }
    }
    let _ = model;
    out
}

/// chat 完成响应(非流式)→ responses 响应对象。
pub fn chat_to_responses_json(chat: &Value, model: &str) -> Value {
    let finish = chat
        .get("choices")
        .and_then(|v| v.get(0))
        .and_then(|v| v.get("finish_reason"))
        .and_then(|v| v.as_str());
    let message = chat
        .get("choices")
        .and_then(|v| v.get(0))
        .and_then(|v| v.get("message"));
    let mut output: Vec<Value> = Vec::new();
    if let Some(m) = message {
        output = chat_message_to_output_items(m, model, 0);
    }
    if let Some(err) = chat.get("error") {
        return json!({
            "id": next_id("resp"),
            "object": "response",
            "created_at": chrono_ts(),
            "status": "failed",
            "model": model,
            "error": err,
            "output": []
        });
    }
    let mut out = json!({
        "id": next_id("resp"),
        "object": "response",
        "created_at": chrono_ts(),
        "status": finish_status(finish),
        "model": model,
        "output": output,
        "usage": chat_usage_to_responses(chat.get("usage"))
    });
    if let Some(reason) = incomplete_reason(finish) {
        out["incomplete_details"] = json!({"reason": reason});
    }
    out
}

fn chrono_ts() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Chat SSE → Responses SSE(流式方向)
// ---------------------------------------------------------------------------

fn sse_event(ev: &str, data: Value) -> Bytes {
    Bytes::from(format!("event: {ev}\ndata: {}\n\n", data.to_string()))
}

/// 关掉进行中的 reasoning item:返回 (事件类型, data) 列表与终态 item。
/// async_stream 的生成器里无法在闭包中 yield,故收尾事件收集后由调用方逐条发出。
/// 线形(空 summary 数组、summary_index、summary_text part)按 Codex 严格解析要求。
fn close_reasoning(item: Value, idx: usize, text: &str) -> (Vec<(&'static str, Value)>, Value) {
    let mut done = item.clone();
    done["status"] = json!("completed");
    done["summary"] = json!([{"type": "summary_text", "text": text}]);
    let events = vec![
        (
            "response.reasoning_summary_text.done",
            json!({
                "type": "response.reasoning_summary_text.done", "item_id": item["id"],
                "output_index": idx, "summary_index": 0, "text": text
            }),
        ),
        (
            "response.reasoning_summary_part.done",
            json!({
                "type": "response.reasoning_summary_part.done", "item_id": item["id"],
                "output_index": idx, "summary_index": 0,
                "part": {"type": "summary_text", "text": text}
            }),
        ),
        (
            "response.output_item.done",
            json!({"type": "response.output_item.done", "output_index": idx, "item": done.clone()}),
        ),
    ];
    (events, done)
}

/// 把上游 chat SSE 字节流转换为 responses SSE 事件流。
pub fn transform_chat_sse<S>(input: S, model: String) -> impl Stream<Item = Bytes>
where
    S: Stream<Item = Result<Bytes, reqwest::Error>> + Send + 'static,
{
    use async_stream::stream;
    use futures_util::StreamExt;

    stream! {
        let mut buf = String::new();
        let mut started = false;
        // 组装中的 items。每个 item 在"首次出现"时分配 output_index(单调递增),
        // 收尾时按其排序 —— 不能用 output_items.len() 现算:文字 item 挂起未入列时,
        // 工具调用算出的 added/delta 索引会和最终 done 索引错位。
        let mut next_index = 0usize; // 下一个待分配的 output_index
        let mut output_items: Vec<(usize, Value)> = Vec::new(); // (output_index, 终态 item)
        let mut reasoning_item: Option<Value> = None; // active reasoning item
        let mut reasoning_idx = 0usize;
        let mut reasoning_buf = String::new();
        let mut text_item: Option<Value> = None; // active message item
        let mut text_idx = 0usize;
        let mut text_buf = String::new();
        let mut tool_items: HashMap<usize, Value> = HashMap::new(); // chat index -> function_call item
        let mut tool_idx: HashMap<usize, usize> = HashMap::new(); // chat index -> output_index
        let mut tool_args: HashMap<usize, String> = HashMap::new();
        let mut finish_reason: Option<String> = None;
        let mut usage: Option<Value> = None;
        let mut failed: Option<Value> = None;
        let mut saw_final = false;

        let meta_id = next_id("resp");

        let mut input = Box::pin(input);
        let mut waiting_first = true;
        loop {
            // 只给「第一个字节」设 deadline(后续块不设:长回答正常就会几十秒不出块)。
            let chunk = if waiting_first {
                match tokio::time::timeout(STREAM_FIRST_BYTE_TIMEOUT, input.next()).await {
                    Ok(c) => c,
                    Err(_) => {
                        failed = Some(json!({
                            "type": "upstream_timeout",
                            "message": format!("upstream sent no SSE data within {}s (gateway hang)", STREAM_FIRST_BYTE_TIMEOUT.as_secs())
                        }));
                        break;
                    }
                }
            } else {
                input.next().await
            };
            waiting_first = false;
            let Some(chunk) = chunk else { break };
            match chunk {
                Err(e) => {
                    // 上游 SSE 流中断:设置 failed,并 break 落到收尾 —— 收尾恒发终点事件
                    // (这里是 response.failed,见下),避免 codex 报
                    // "stream closed before response.completed"(Windows 反馈)。
                    failed = Some(json!({"type": "upstream_error", "message": format!("upstream stream error: {e}")}));
                    break;
                }
                Ok(bytes) => {
                    buf.push_str(&String::from_utf8_lossy(&bytes));
                    if !started {
                        started = true;
                        yield sse_event("response.created", json!({
                            "type": "response.created",
                            "response": {"id": meta_id, "object": "response", "created_at": chrono_ts(), "status": "in_progress", "model": model, "output": []}
                        }));
                        yield sse_event("response.in_progress", json!({"type": "response.in_progress"}));
                    }
                    // 按行处理(SSE 以 \n\n 分块,但逐行更稳)
                    while let Some(idx) = buf.find('\n') {
                        let line: String = buf.drain(..=idx).collect();
                        let line = line.trim_end_matches('\r');
                        let Some(data) = line.strip_prefix("data:") else { continue };
                        let data = data.trim();
                        if data.is_empty() { continue; }
                        if data == "[DONE]" {
                            saw_final = true;
                            break;
                        }
                        let Ok(j) = serde_json::from_str::<Value>(data) else { continue };
                        if let Some(err) = j.get("error") {
                            failed = Some(err.clone());
                            break;
                        }
                        // usage 块(带 stream_options include_usage)
                        if let Some(u) = j.get("usage") {
                            usage = Some(u.clone());
                        }
                        let Some(choice) = j.get("choices").and_then(|v| v.as_array()).and_then(|a| a.first()).cloned() else { continue };
                        if let Some(fr) = choice.get("finish_reason").and_then(|v| v.as_str()) {
                            if !fr.is_empty() { finish_reason = Some(fr.to_string()); }
                        }
                        let Some(delta) = choice.get("delta") else { continue };

                        // 思考增量(deepseek 系 reasoning_content / 部分网关 reasoning)。
                        // Codex 只在带 summary_index 的 reasoning_summary_* 事件上取内容,
                        // 其余字段照 OpenAI 原生线形(空 summary 数组是硬要求)。
                        let think = delta
                            .get("reasoning_content")
                            .and_then(|v| v.as_str())
                            .or_else(|| delta.get("reasoning").and_then(|v| v.as_str()))
                            .unwrap_or("");
                        if !think.is_empty() {
                            if reasoning_item.is_none() {
                                let item = json!({
                                    "type": "reasoning", "id": next_id("rs"),
                                    "status": "in_progress", "summary": []
                                });
                                reasoning_idx = next_index;
                                next_index += 1;
                                reasoning_item = Some(item.clone());
                                yield sse_event("response.output_item.added", json!({
                                    "type": "response.output_item.added", "output_index": reasoning_idx, "item": item
                                }));
                                yield sse_event("response.reasoning_summary_part.added", json!({
                                    "type": "response.reasoning_summary_part.added",
                                    "item_id": item["id"], "output_index": reasoning_idx, "summary_index": 0,
                                    "part": {"type": "summary_text", "text": ""}
                                }));
                            }
                            reasoning_buf.push_str(think);
                            yield sse_event("response.reasoning_summary_text.delta", json!({
                                "type": "response.reasoning_summary_text.delta",
                                "item_id": reasoning_item.as_ref().unwrap()["id"],
                                "output_index": reasoning_idx, "summary_index": 0, "delta": think
                            }));
                        }

                        // 正文增量:content + refusal(上游拒答文案)都按正文处理。
                        // Codex 的 ContentItem 没有 refusal 变体(只有 input/output_text
                        // 等),发 refusal part 会让整个 message item 反序列化失败被静默
                        // 丢弃;当正文带出去用户至少能看到拒答内容。
                        let mut chunk_text = String::new();
                        chunk_text.push_str(delta.get("content").and_then(|v| v.as_str()).unwrap_or(""));
                        chunk_text.push_str(delta.get("refusal").and_then(|v| v.as_str()).unwrap_or(""));
                        let text_delta = chunk_text.as_str();
                        let has_tools = delta
                            .get("tool_calls")
                            .and_then(|v| v.as_array())
                            .map(|a| !a.is_empty())
                            .unwrap_or(false);

                        // 其它内容到来时先关掉 reasoning item:OpenAI 原生流就是这个顺序,
                        // 客户端按该顺序挂载(参考实现同样如此)。
                        if reasoning_item.is_some() && (!text_delta.is_empty() || has_tools) {
                            let (evs, done) = close_reasoning(reasoning_item.take().unwrap(), reasoning_idx, &reasoning_buf);
                            for (ev, data) in evs {
                                yield sse_event(ev, data);
                            }
                            output_items.push((reasoning_idx, done));
                        }

                        if !text_delta.is_empty() {
                            if text_item.is_none() {
                                let item = json!({
                                    "type": "message", "id": next_id("msg"), "status": "in_progress",
                                    "role": "assistant", "content": []
                                });
                                text_idx = next_index;
                                next_index += 1;
                                text_item = Some(item.clone());
                                yield sse_event("response.output_item.added", json!({
                                    "type": "response.output_item.added", "output_index": text_idx,
                                    "item": item
                                }));
                                yield sse_event("response.content_part.added", json!({
                                    "type": "response.content_part.added", "item_id": item["id"], "output_index": text_idx,
                                    "content_index": 0,
                                    "part": {"type": "output_text", "text": "", "annotations": []}
                                }));
                            }
                            text_buf.push_str(text_delta);
                            yield sse_event("response.output_text.delta", json!({
                                "type": "response.output_text.delta", "item_id": text_item.as_ref().unwrap()["id"],
                                "output_index": text_idx, "content_index": 0, "delta": text_delta
                            }));
                        }

                        // 工具调用增量
                        if let Some(calls) = delta.get("tool_calls").and_then(|v| v.as_array()) {
                            for tc in calls {
                                let Some(idx) = tc.get("index").and_then(|v| v.as_u64()).map(|x| x as usize) else { continue };
                                if !tool_items.contains_key(&idx) {
                                    let id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("");
                                    let name = tc.get("function").and_then(|v| v.get("name")).and_then(|v| v.as_str()).unwrap_or("");
                                    let mut item = json!({
                                        "type": "function_call", "id": next_id("fc"),
                                        "call_id": if id.is_empty() { next_id("fc") } else { id.to_string() },
                                        "arguments": "", "status": "in_progress", "name": name
                                    });
                                    // 拍平名字还原 namespace:chat 名 "ns__func" → responses namespace 项
                                    if let Some(sep) = name.rfind("__") {
                                        item["name"] = json!(name[sep + 2..].to_string());
                                        item["namespace"] = json!(name[..sep].to_string());
                                    }
                                    tool_items.insert(idx, item.clone());
                                    tool_idx.insert(idx, next_index);
                                    next_index += 1;
                                    tool_args.insert(idx, String::new());
                                    yield sse_event("response.output_item.added", json!({
                                        "type": "response.output_item.added",
                                        "output_index": tool_idx[&idx],
                                        "item": item
                                    }));
                                }
                                if let Some(args) = tc.get("function").and_then(|v| v.get("arguments")).and_then(|v| v.as_str()) {
                                    tool_args.get_mut(&idx).map(|s| s.push_str(args));
                                    yield sse_event("response.function_call_arguments.delta", json!({
                                        "type": "response.function_call_arguments.delta",
                                        "item_id": tool_items[&idx]["id"],
                                        "output_index": tool_idx[&idx],
                                        "arguments": args
                                    }));
                                }
                            }
                        }
                    }
                    if saw_final { break; }
                    if failed.is_some() { break; }
                }
            }
        }

        // 上游一个字节都没发(首字节超时 / 空 200 流)时仍要先开 response.created:
        // Codex 按 created → … → 终点事件解析事件流,直接喂 failed 会被判成协议错误、
        // 把最有信息量的上游原因丢掉。
        if !started {
            yield sse_event("response.created", json!({
                "type": "response.created",
                "response": {"id": meta_id, "object": "response", "created_at": chrono_ts(), "status": "in_progress", "model": model, "output": []}
            }));
            yield sse_event("response.in_progress", json!({"type": "response.in_progress"}));
        }

        // 收尾:完成挂起 items
        if let Some(item) = reasoning_item.take() {
            let (evs, done) = close_reasoning(item, reasoning_idx, &reasoning_buf);
            for (ev, data) in evs {
                yield sse_event(ev, data);
            }
            output_items.push((reasoning_idx, done));
        }
        if let Some(mut item) = text_item.take() {
            item["status"] = json!("completed");
            item["content"] = json!([{"type": "output_text", "text": text_buf, "annotations": []}]);
            yield sse_event("response.content_part.done", json!({
                "type": "response.content_part.done", "item_id": item["id"], "output_index": text_idx, "content_index": 0
            }));
            yield sse_event("response.output_item.done", json!({"type": "response.output_item.done", "output_index": text_idx, "item": item}));
            output_items.push((text_idx, item));
        }
        let mut idxs: Vec<usize> = tool_items.keys().cloned().collect();
        idxs.sort_unstable();
        for idx in idxs {
            if let Some(mut item) = tool_items.remove(&idx) {
                item["status"] = json!("completed");
                item["arguments"] = json!(tool_args.remove(&idx).unwrap_or_default());
                yield sse_event("response.output_item.done", json!({
                    "type": "response.output_item.done", "output_index": tool_idx[&idx], "item": item
                }));
                output_items.push((tool_idx[&idx], item));
            }
        }
        // 终态 output 按 output_index 排序(首次出现顺序)
        output_items.sort_by_key(|(i, _)| *i);
        let output: Vec<Value> = output_items.into_iter().map(|(_, v)| v).collect();

        let mut resp = json!({
            "id": meta_id, "object": "response", "created_at": chrono_ts(), "status": "completed",
            "model": model, "output": output
        });
        // usage 恒用完整默认(缺失时补 input_tokens 等全字段):部分上游(如 grok/xAI)的
        // chat SSE 不返回 usage,若不补全,桌面端(内嵌 codex)解析 response.completed 会报
        // "missing field `input_tokens`"。
        resp["usage"] = chat_usage_to_responses(usage.as_ref());
        // 终点事件三选一(Codex 只解析事件类型,resp.status 鲜有消费):
        // - 上游流中断/带内错误 → response.failed:Codex 在该事件上读 error 并映射成
        //   可重试/上下文超限等类型;沿用 response.completed 会被静默当成正常空回答。
        // - finish_reason=length/content_filter → response.incomplete:Codex 在该事件上
        //   读 incomplete_details.reason 并向上抛错。
        // - 其余 → response.completed。
        let terminal = match failed.take() {
            Some(err) => {
                resp["status"] = json!("failed");
                resp["error"] = err;
                "response.failed"
            }
            None => match finish_status(finish_reason.as_deref()) {
                "incomplete" => {
                    resp["status"] = json!("incomplete");
                    if let Some(reason) = incomplete_reason(finish_reason.as_deref()) {
                        resp["incomplete_details"] = json!({"reason": reason});
                    }
                    "response.incomplete"
                }
                _ => "response.completed",
            },
        };
        yield sse_event(terminal, json!({"type": terminal, "response": resp}));
    }
}

// ---------------------------------------------------------------------------
// HTTP 服务
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct ProxyState {
    pub upstream_base_url: String,
    pub convert_pattern: String,
    /// 本地 codex 模型目录(models.json,即 Codex 内部目录 schema)。
    /// 设置后 GET /models 直接返回它(网关返回的标准 OpenAI 列表不在 Codex
    /// ModelsResponse 反序列化范围内,会导致模型切换器只剩内置模型)。
    pub models_json_path: Option<String>,
    pub client: reqwest::Client,
    /// 每个模型的渠道轮换失败记忆(见 ModelHealth)。
    pub health: Arc<Mutex<ModelHealth>>,
}

pub fn build_app(upstream_base_url: String, convert_pattern: String, models_json_path: Option<String>) -> Router {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(600))
        .build()
        .unwrap_or_default();
    let state = ProxyState {
        upstream_base_url,
        convert_pattern,
        models_json_path,
        client,
        health: Arc::new(Mutex::new(ModelHealth::default())),
    };
    Router::new()
        .route("/healthz", get(handle_health))
        .route("/models", get(handle_models))
        .route("/api/v1/models", get(handle_models))
        .route("/responses", post(handle_responses))
        .route("/api/v1/responses", post(handle_responses))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BODY_BYTES))
        .with_state(state)
}

async fn handle_health() -> Json<Value> {
    Json(json!({"ok": true}))
}

/// 读取本地模型目录内容(用于 GET /models 直接回放),返回 (etag, body)。
fn serve_local_models_catalog(models_json_path: &str) -> Option<(String, String)> {
    let content = std::fs::read_to_string(models_json_path).ok()?;
    let body = content.trim().to_string();
    if body.is_empty() {
        return None;
    }
    // 简单 etag:基于内容长度 + 修改时间的弱哈希,避免每次全量比较
    let meta = std::fs::metadata(models_json_path).ok();
    let mtime = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    Some((format!("\"{:x}-{mtime:x}\"", body.len()), body))
}

async fn handle_models(
    State(st): State<ProxyState>,
    headers: HeaderMap,
) -> Response {
    // 首选:本地模型目录(Codex 内部 schema;网关的标准 OpenAI 列表反序列化会静默失败)
    if let Some(path) = st.models_json_path.as_deref() {
        if let Some((etag, body)) = serve_local_models_catalog(path) {
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::ETAG, etag)
                .header("cache-control", "no-cache")
                .body(Body::from(body))
                .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
        }
    }
    let url = format!("{}/models", st.upstream_base_url.trim_end_matches('/'));
    let mut req = st.client.get(&url);
    if let Some(auth) = headers.get(header::AUTHORIZATION) {
        if let Ok(v) = auth.to_str() {
            req = req.header(header::AUTHORIZATION, v);
        }
    }
    match req.send().await {
        Ok(resp) => {
            let status = resp.status();
            let content_type = resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/json")
                .to_string();
            match resp.bytes().await {
                Ok(b) => Response::builder()
                    .status(status)
                    .header(header::CONTENT_TYPE, content_type)
                    .body(Body::from(b))
                    .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response()),
                Err(e) => json_err(502, format!("upstream read failed: {e}")),
            }
        }
        Err(e) => json_err(502, format!("upstream connect failed: {e}")),
    }
}

fn build_upstream_request(
    st: &ProxyState,
    headers: &HeaderMap,
    target: &str,
    body: &Value,
    accept: &'static str,
) -> reqwest::RequestBuilder {
    let mut req = st.client.post(target).body(body.to_string());
    if let Some(auth) = headers.get(header::AUTHORIZATION) {
        if let Ok(v) = auth.to_str() {
            req = req.header(header::AUTHORIZATION, v);
        }
    }
    req.header(header::CONTENT_TYPE, "application/json")
        .header(header::ACCEPT, accept)
}

async fn post_upstream(
    st: &ProxyState,
    headers: &HeaderMap,
    target: &str,
    body: &Value,
) -> Result<reqwest::Response, reqwest::Error> {
    build_upstream_request(st, headers, target, body, "text/event-stream").send().await
}

/// 上游返回非 2xx 时的收尾:读错误体 → 渠道轮换重试 → 剥 effort 参数重试。
///
/// 返回 Ok((响应, 状态, content-type)) 表示上游最终给了 2xx(可能来自重试),
/// 调用方照常走转换/透传;返回 Err(响应) 表示最终仍是错误,直接把该响应
/// 回给客户端(错误体与状态码都是上游原文)。
///
/// 2xx 的响应体在这里**不会被读**:它可能是还没结束的 SSE 流。
async fn settle_upstream_errors(
    st: &ProxyState,
    headers: &HeaderMap,
    target: &str,
    out_body: &Value,
    convert: bool,
    model: &str,
    mut upstream: reqwest::Response,
) -> Result<(reqwest::Response, StatusCode, String), Response> {
    // 该模型正处于不可用窗口或探测期时,不花重试预算(探测期只做一次尝试)。
    let can_retry = {
        let mut health = st.health.lock().expect("health lock");
        !health.unavailable(model) && !health.in_probation(model)
    };
    fn read_content_type(resp: &reqwest::Response) -> String {
        resp.headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    }

    let mut status = upstream.status();
    // content-type 必须在读 body 之前取:读了 body 之后响应本身就被消耗掉了。
    let mut content_type = read_content_type(&upstream);
    if status.is_success() {
        // SSE 的 2xx 不能立即记成功:错误帧可能数秒后才作为首帧到达,由
        // watch_stream_verdict 在那一刻判定(过早记成功会把标记清掉)。
        if !model.is_empty() && !content_type.contains("text/event-stream") {
            st.health.lock().expect("health lock").note_success(model);
        }
        return Ok((upstream, status, content_type));
    }
    // 错误体很小,先读出来:重试判据与最终透传都用这一份,不会读两次。
    let mut error_body = upstream.bytes().await.ok();

    // ① 渠道轮换重试:同一请求体原样重发。只在文案命中时做,避免把客户端自身的
    //    参数错误也重试一遍(那种情况重试只会同样失败,白等一个退避)。
    let transient = is_candidate_transient_status(status)
        && error_body
            .as_deref()
            .map(|b| is_transient_upstream_error(status, b))
            .unwrap_or(false);
    if transient && !model.is_empty() {
        let mut health = st.health.lock().expect("health lock");
        if health.note_failure(model) {
            eprintln!("[proxy] model marked unavailable after repeated channel-rotation failures: model={model}");
        }
    }
    if transient && can_retry {
        for round in 1..=TRANSIENT_RETRY_ATTEMPTS {
            // 1s,2.5s(round 为 1、2 时分别乘 1 与 2.5)
            let wait = if round == 1 { TRANSIENT_RETRY_BACKOFF } else { TRANSIENT_RETRY_BACKOFF * 5 / 2 };
            tokio::time::sleep(wait).await;
            match post_upstream(st, headers, target, out_body).await {
                Ok(r) => {
                    status = r.status();
                    content_type = read_content_type(&r);
                    upstream = r;
                    if status.is_success() {
                        return Ok((upstream, status, content_type));
                    }
                    error_body = upstream.bytes().await.ok();
                    let still_transient = error_body
                        .as_deref()
                        .map(|b| is_transient_upstream_error(status, b))
                        .unwrap_or(false);
                    if !still_transient {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    }

    // ② 端点拒收 effort 档位(400/422,如严格 chat 端点对非推理模型拒收
    //    reasoning_effort 参数本身)时,剥掉 effort 参数重试一次:首次请求已干净
    //    失败(未生成任何内容),重试安全;再失败则原样透传。
    if can_retry && (status == StatusCode::BAD_REQUEST || status == StatusCode::UNPROCESSABLE_ENTITY) {
        if let Some(retry_body) = strip_effort_param(out_body, convert) {
            if let Ok(r2) = post_upstream(st, headers, target, &retry_body).await {
                status = r2.status();
                content_type = read_content_type(&r2);
                upstream = r2;
                if status.is_success() {
                    return Ok((upstream, status, content_type));
                }
                error_body = upstream.bytes().await.ok();
            }
        }
    }

    let raw_body = error_body.unwrap_or_default();
    if convert {
        // 转换路径:把上游错误体重塑成 Responses 形状(同 synapse forwardUpstreamError)——
        // FastAPI 的 {"detail":{"message":…}} / {"detail":"…"} / OpenAI {"error":…} 都抽成
        // 干净的 message,状态码保留;客户端不用面对原始 JSON 串。
        let (message, err_type, code) = upstream_error_details(&raw_body, status.as_u16());
        let shaped = json!({"error": {"code": code, "message": message, "type": err_type}});
        return Err(Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(shaped.to_string()))
            .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response()));
    }
    Err(Response::builder()
        .status(status)
        .header(
            header::CONTENT_TYPE,
            if content_type.is_empty() { "application/json".to_string() } else { content_type },
        )
        .body(Body::from(raw_body))
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response()))
}

/// provider 校验拒绝(流式 422)用非流式重放得到的结果。
enum ValidationRecovery {
    /// 重放同样被拒:拿回 provider 的原文(如 "missing field `arguments`")。
    Detail(String),
    /// 重放竟然成功(例如此前只是流式路径的瞬时问题):直接把这份 completion 返回客户端。
    Completion(Value),
}

/// 用 stream:false 重放一次转换后的 chat 请求。网关只在非流式响应里附上 provider 的
/// 真实报错;流式帧只有一句 "Provider returned 422"(同 synapse v0.7.3)。失败/超时都
/// 返回 None,调用方保留原帧文案。
async fn recover_provider_validation(
    st: &ProxyState,
    headers: &HeaderMap,
    target: &str,
    out_body: &Value,
) -> Option<ValidationRecovery> {
    let mut probe = out_body.clone();
    {
        let obj = probe.as_object_mut()?;
        obj.insert("stream".into(), json!(false));
        obj.remove("stream_options");
    }
    let req = build_upstream_request(st, headers, target, &probe, "application/json");
    let resp = match tokio::time::timeout(PROVIDER_VALIDATION_RECOVERY_TIMEOUT, req.send()).await {
        Ok(Ok(r)) => r,
        _ => return None,
    };
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let body = resp.bytes().await.ok()?;
        let (detail, _, _) = upstream_error_details(&body, status);
        let detail = detail.trim().to_string();
        if !detail.is_empty()
            && detail != "Provider returned 422"
            && detail != format!("upstream returned HTTP {status}")
        {
            return Some(ValidationRecovery::Detail(detail));
        }
        return None;
    }
    let content_type = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if content_type.contains("text/event-stream") {
        return None; // 上游无视 stream:false 又回了流:没有能直接用的 JSON
    }
    let body = resp.bytes().await.ok()?;
    let chat: Value = serde_json::from_slice(&body).ok()?;
    if chat
        .get("choices")
        .and_then(|c| c.as_array())
        .map(|c| c.is_empty())
        .unwrap_or(true)
    {
        return None;
    }
    Some(ValidationRecovery::Completion(chat))
}

/// 流式首帧就是带内拒绝时的出口:映射状态码、回放详细信息、必要时记账。
async fn handle_in_band_rejection(
    st: &ProxyState,
    headers: &HeaderMap,
    target: &str,
    out_body: &Value,
    model: &str,
    health_model: &str,
    err: Value,
) -> Response {
    let status = in_band_rejection_status(&err);
    let mut message = err
        .get("message")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("upstream rejected the request (HTTP {status})"));

    // 渠道轮换帧照旧记一次失败;provider 校验拒绝(422)/权限/额度不是渠道问题,不动标记
    // (422 在 is_transient_upstream_error 里已经排除 —— 同 synapse v0.7.2)。
    if !health_model.is_empty() && is_transient_error_object(&err) {
        let mut health = st.health.lock().expect("health lock");
        if health.note_failure(health_model) {
            eprintln!("[proxy] model marked unavailable after repeated channel-rotation failures (streamed frame): model={health_model}");
        }
    }

    // 网关流式 422 只有 "Provider returned 422":真实原因只随非流式响应返回。重放一次拿
    // provider 原文回给客户端;若重放反而成功,就把该 completion 合成为流式响应返回。
    if is_provider_validation_frame(&err) {
        match recover_provider_validation(st, headers, target, out_body).await {
            Some(ValidationRecovery::Detail(detail)) => message = detail,
            Some(ValidationRecovery::Completion(chat)) => {
                eprintln!("[proxy] provider validation frame recovered via non-streaming replay: model={model}");
                let sse = synthesize_chat_sse(&chat);
                let s = futures_util::stream::iter(vec![Ok::<Bytes, reqwest::Error>(Bytes::from(sse))]);
                let out = transform_chat_sse(s, model.to_string());
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "text/event-stream")
                    .header("cache-control", "no-cache")
                    .body(Body::from_stream(out.map(Ok::<Bytes, Box<dyn std::error::Error + Send + Sync>>)))
                    .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
            }
            None => {}
        }
    }

    eprintln!("[proxy] upstream rejected request in-band before any output: status={status} model={model} message={message}");
    responses_error(status, &message)
}

/// Responses 形状的代理错误体(同 synapse 的 writeProxyError):status 决定 error.type。
fn responses_error(status: u16, message: &str) -> Response {
    let code = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    let err_type = match status {
        429 => "rate_limit_error",
        400..=499 => "invalid_request_error",
        502 | 504 => "upstream_error",
        _ => "server_error",
    };
    (
        code,
        Json(json!({"error": {"code": status.to_string(), "message": message, "type": err_type}})),
    )
        .into_response()
}

/// 端点拒收 effort 档位时的重试体:剥掉外发请求里的 effort 参数。
/// convert 路径剥 chat 的顶层 reasoning_effort;透传路径剥 /responses 的
/// reasoning.effort(reasoning 只剩空对象时连键一起删,部分严格端点拒收空对象)。
/// 本来就没带 effort 时返回 None,调用方不必重试。
fn strip_effort_param(body: &Value, convert: bool) -> Option<Value> {
    let mut out = body.clone();
    let obj = out.as_object_mut()?;
    if convert {
        // gpt-6 族:带 tools 的请求必须显式发一个上游接受的档位(见 gpt6_caps),
        // 剥掉它正好落回「省略」那个 400 形状,重试只是白跑一次上游,
        // 所以这里不回 retry 体,让首个 400 的原始 body 直接透传给 Codex。
        if obj.contains_key("tools")
            && gpt6_family(body.get("model").and_then(|v| v.as_str()).unwrap_or(""))
        {
            return None;
        }
        if obj.remove("reasoning_effort").is_some() {
            return Some(out);
        }
        return None;
    }
    let reasoning = obj.get_mut("reasoning")?.as_object_mut()?;
    if reasoning.remove("effort").is_none() {
        return None;
    }
    if reasoning.is_empty() {
        obj.remove("reasoning");
    }
    Some(out)
}

fn json_err(status: u16, msg: String) -> Response {
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
        Json(json!({"error": {"message": msg, "type": "proxy_error"}})),
    )
        .into_response()
}

async fn handle_responses(
    State(st): State<ProxyState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let model = body.get("model").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let convert = should_convert(&model, &st.convert_pattern);
    let stream_req = body.get("stream").and_then(|v| v.as_bool()).unwrap_or(false);

    // 转换路径无状态、不保存响应:客户端若靠 previous_response_id 续写,静默忽略会变成
    // "丢上下文继续生成"的静默错误 —— 直接 400(透传路径由上游原生处理,不拦)。
    if convert {
        if let Some(prev) = body.get("previous_response_id").and_then(|v| v.as_str()) {
            if !prev.is_empty() {
                return json_err(
                    400,
                    "previous_response_id is not supported by this proxy (stateless): send the full conversation in `input`".to_string(),
                );
            }
        }
    }

    let (target, mut out_body) = if convert {
        (format!("{}/chat/completions", st.upstream_base_url.trim_end_matches('/')), responses_to_chat(&body))
    } else {
        (format!("{}/responses", st.upstream_base_url.trim_end_matches('/')), body.clone())
    };

    // 渠道轮换窗口:该模型的原生工具调用必失败(实测窗口可长达小时级)。把工具搬进
    // 提示词、自己补上缺失的那层路由 —— 原生健康时完全不介入。
    let has_tools = out_body.get("tools").is_some();
    let mut emulating = false;
    if convert && has_tools {
        let marked = {
            let mut health = st.health.lock().expect("health lock");
            health.unavailable(&health_key(&model, true))
        };
        if marked && emulation_model(&model) && emulate_tool_protocol(&mut out_body) {
            emulating = true;
            out_body["stream"] = json!(false); // 协议回复要先完整拿到才能解析
            if let Some(obj) = out_body.as_object_mut() {
                obj.remove("stream_options");
            }
            eprintln!("[proxy] emulating tool calls in the prompt (upstream tool calling unavailable): model={model}");
        }
    }

    // 流式请求给上游「回响应头」设 deadline:网关挂起时(实测 30~60s 连状态码都不发)
    // 600s 总超时等于永久卡死。非流式不设 —— 大上下文模型的整段生成本来就可能几十秒。
    let sent = if stream_req && !emulating {
        match tokio::time::timeout(STREAM_FIRST_BYTE_TIMEOUT, post_upstream(&st, &headers, &target, &out_body)).await {
            Ok(r) => r,
            Err(_) => {
                return json_err(
                    504,
                    format!("upstream returned no response headers within {}s (gateway hang)", STREAM_FIRST_BYTE_TIMEOUT.as_secs()),
                )
            }
        }
    } else {
        post_upstream(&st, &headers, &target, &out_body).await
    };
    let upstream = match sent {
        Ok(r) => r,
        Err(e) => return json_err(502, format!("upstream connect failed: {e}")),
    };

    // 非 2xx 一律交给 settle_upstream_errors:它按需读错误体、做渠道轮换重试与
    // 剥参数重试,返回最终可用的 2xx 响应,或直接给出要回给客户端的错误响应。
    // 模拟接管的请求不做健康记账:它的成功是我们自己提示词的功劳,不是上游恢复了。
    let health_model = if emulating { String::new() } else { health_key(&model, has_tools) };
    let (upstream, _status, content_type) = match settle_upstream_errors(
        &st, &headers, &target, &out_body, convert, &health_model, upstream,
    )
    .await
    {
        Ok(settled) => settled,
        Err(resp) => return resp,
    };

    // 模拟接管的响应:解析协议回复 → 还原成真正的 tool_calls → 走既有转换器。
    if emulating {
        let bytes = match upstream.bytes().await {
            Ok(b) => b,
            Err(e) => return json_err(502, format!("upstream read failed: {e}")),
        };
        let mut chat: Value = match serde_json::from_slice(&bytes) {
            Ok(v) => v,
            Err(_) => return json_err(502, "upstream returned malformed JSON".to_string()),
        };
        let content = chat
            .pointer("/choices/0/message/content")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if let Some((name, args)) = parse_emulated_tool_call(&content) {
            let id = emulated_call_id();
            if apply_emulated_tool_call(&mut chat, &id, &name, &args) {
                eprintln!("[proxy] emulated tool call parsed: model={model} tool={name} call_id={id}");
            }
        }
        if stream_req {
            let sse = synthesize_chat_sse(&chat);
            let stream = futures_util::stream::iter(vec![Ok::<Bytes, reqwest::Error>(Bytes::from(sse))]);
            let out = transform_chat_sse(stream, model.clone());
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "text/event-stream")
                .header("cache-control", "no-cache")
                .body(Body::from_stream(out.map(Ok::<Bytes, Box<dyn std::error::Error + Send + Sync>>)))
                .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
        }
        return Json(chat_to_responses_json(&chat, &model)).into_response();
    }

    // 转换路径:chat SSE → responses SSE
    if convert {
        if stream_req && content_type.contains("text/event-stream") {
            let raw = upstream
                .bytes_stream()
                .map(|b| b.map_err(|e| reqwest::Error::without_url(e)));
            let mut raw = Box::pin(raw);
            // 先看首帧:网关的带内拒绝(200 + {"error":…})在回任何字节之前就到达,
            // 这时可以改答 HTTP 状态码 + 干净的错误体(同 synapse 的首帧预嗅)。
            let prefix = match peek_first_sse_frame(&mut raw, PEEK_FIRST_FRAME_TIMEOUT).await {
                FirstFramePeek::Error(err) => {
                    return handle_in_band_rejection(&st, &headers, &target, &out_body, &model, &health_model, err).await;
                }
                FirstFramePeek::Pass(prefix) => prefix,
            };
            let initial: Vec<Result<Bytes, reqwest::Error>> = if prefix.is_empty() {
                Vec::new()
            } else {
                vec![Ok(Bytes::from(prefix))]
            };
            let s = futures_util::stream::iter(initial).chain(raw);
            let s = watch_stream_verdict(s, st.health.clone(), health_model.clone());
            let out = transform_chat_sse(s, model);
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "text/event-stream")
                .header("cache-control", "no-cache")
                .body(Body::from_stream(out.map(Ok::<Bytes, Box<dyn std::error::Error + Send + Sync>>)))
                .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
        }
        // 非流式或非 SSE 响应:整体转 JSON
        return match upstream.bytes().await {
            Ok(b) => match serde_json::from_slice::<Value>(&b) {
                Ok(v) => {
                    if v.get("error").is_some() {
                        // chat 错误体按 responses 错误包装
                        let id = next_id("resp");
                        let resp_err = json!({
                            "id": id, "object": "response", "status": "failed", "model": model,
                            "error": v.get("error").cloned().unwrap_or(v.clone()), "output": []
                        });
                        Json(resp_err).into_response()
                    } else {
                        Json(chat_to_responses_json(&v, &model)).into_response()
                    }
                }
                Err(_) => Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(b))
                    .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response()),
            },
            Err(e) => json_err(502, format!("upstream read failed: {e}")),
        };
    }

    // 透传路径:原样转发
    if stream_req && content_type.contains("text/event-stream") {
        let s = upstream
            .bytes_stream()
            .map(|b| b.map_err(|e| reqwest::Error::without_url(e)));
        let s = watch_stream_verdict(s, st.health.clone(), health_model.clone())
            .map(|b| b.map_err(|e| axum::Error::new(e)));
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream")
            .body(Body::from_stream(s))
            .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
    }
    match upstream.bytes().await {
        Ok(b) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, if content_type.is_empty() { "application/json".to_string() } else { content_type })
            .body(Body::from(b))
            .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response()),
        Err(e) => json_err(502, format!("upstream read failed: {e}")),
    }
}

// ---------------------------------------------------------------------------
// 进程生命周期
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ProxyRunState {
    pub port: u16,
    pub pid: u32,
    pub upstream: String,
    pub pattern: String,
    /// 代理进程监听的地址列表(如 127.0.0.1 + ::1 或本机 LAN IP)。
    #[serde(default = "default_bind_ips")]
    pub bind_ips: Vec<String>,
    /// 写入 Codex 配置的 base_url 主机名(localhost | 127.0.0.1 | LAN IP)。
    #[serde(default = "default_codex_host")]
    pub codex_host: String,
    /// 本地模型目录路径(models.json);GET /models 直接回放它。
    #[serde(default)]
    pub models_json_path: Option<String>,
    /// 应用二进制戳(current_exe 的 mtime):app 升级后二进制变化 → 强制重启代理,
    /// 避免复用旧版二进制的代理进程(新修复不生效)。
    #[serde(default)]
    pub bin_stamp: Option<String>,
}

fn default_bind_ips() -> Vec<String> {
    vec!["127.0.0.1".to_string()]
}

fn default_codex_host() -> String {
    "localhost".to_string()
}

pub fn state_file_path(config_dir: &str) -> String {
    format!("{}/codex-proxy.json", config_dir.trim_end_matches('/'))
}

pub fn write_state(config_dir: &str, st: &ProxyRunState) -> Result<(), String> {
    let path = state_file_path(config_dir);
    let parent = std::path::Path::new(&path).parent().map(|p| p.to_path_buf());
    if let Some(p) = parent {
        std::fs::create_dir_all(p).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, serde_json::to_string_pretty(st).map_err(|e| e.to_string())?)
        .map_err(|e| format!("写入代理状态失败: {e}"))
}

pub fn read_state(config_dir: &str) -> Option<ProxyRunState> {
    let path = state_file_path(config_dir);
    std::fs::read_to_string(&path).ok().and_then(|s| serde_json::from_str(&s).ok())
}

pub fn clear_state(config_dir: &str) {
    let _ = std::fs::remove_file(state_file_path(config_dir));
}

/// 拉起独立代理进程(当前可执行文件 + --proxy-server,脱离 GUI 独立运行)。
pub fn spawn_proxy(
    port: u16,
    bind_ips: &[String],
    codex_host: &str,
    upstream: &str,
    pattern: &str,
    models_json_path: Option<&str>,
) -> Result<u32, String> {
    let exe = std::env::current_exe().map_err(|e| format!("定位自身可执行文件失败: {e}"))?;
    let mut cmd = Command::new(exe);
    cmd.arg("--proxy-server")
        .arg(port.to_string())
        .arg(upstream.to_string())
        .arg(pattern.to_string())
        .arg(bind_ips.join(","))
        .arg(codex_host.to_string())
        .arg(models_json_path.unwrap_or("").to_string());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let child = cmd.spawn().map_err(|e| format!("启动代理进程失败: {e}"))?;
    Ok(child.id())
}

pub fn is_pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let mut cmd = Command::new("kill");
        cmd.arg("-0").arg(pid.to_string());
        return cmd.status().map(|s| s.success()).unwrap_or(false);
    }
    #[cfg(windows)]
    {
        let out = Command::new("tasklist").arg("/FI").arg(format!("PID eq {}", pid)).output();
        return out
            .map(|o| String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()))
            .unwrap_or(false);
    }
}

pub fn kill_proc(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let out = Command::new("kill").arg(pid.to_string()).output();
        out.map(|o| o.status.success()).unwrap_or(false)
    }
    #[cfg(windows)]
    {
        let out = Command::new("taskkill").arg("/PID").arg(pid.to_string()).arg("/F").output();
        out.map(|o| o.status.success()).unwrap_or(false)
    }
}

/// 当前应用二进制戳(current_exe 的修改时间毫秒)。升级后二进制 mtime 变化,
/// 用于让代理自愈时感知"代码已更新",强制用新二进制重启代理。
pub fn current_bin_stamp() -> String {
    let exe = std::env::current_exe().ok();
    let mtime = exe
        .and_then(|p| std::fs::metadata(p).ok())
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{mtime}")
}

/// 健康检查:GET http://127.0.0.1:{port}/healthz。
pub fn health_check(ip: &str, port: u16) -> bool {
    let url = format!("http://{ip}:{port}/healthz");
    let agent = ureq::AgentBuilder::new()
        .try_proxy_from_env(false)
        .timeout(std::time::Duration::from_secs(2))
        .build();
    agent.get(&url).call().map(|r| r.status() == 200).unwrap_or(false)
}

/// 启动并等待就绪;若已有健康实例直接复用。
pub fn ensure_running(
    config_dir: &str,
    port: u16,
    bind_ips: &[String],
    codex_host: &str,
    upstream: &str,
    pattern: &str,
    models_json_path: Option<&str>,
) -> Result<ProxyRunState, String> {
    let mjp = models_json_path.map(|p| p.to_string());
    let stamp = Some(current_bin_stamp());
    // 健康检查固定用 127.0.0.1(代理监听回环;不要用 localhost,Windows 下 localhost 可能解析
    // 到 ::1,而 ::1 绑定常失败(socket 10048),导致健康检查连不上 → 误报端口被占用 → 超时)
    let health_target = "127.0.0.1";
    if health_check(health_target, port) {
        if let Some(st) = read_state(config_dir) {
            if st.upstream == upstream
                && st.pattern == pattern
                && st.codex_host == codex_host
                && st.bind_ips == bind_ips
                && st.models_json_path == mjp
                && st.bin_stamp == stamp
            {
                return Ok(st);
            }
        }
        // 有实例但不是我们要的配置或二进制已更新:重启
        let _ = stop(config_dir);
    }
    if let Some(st) = read_state(config_dir) {
        if is_pid_alive(st.pid) && st.port == port {
            // 进程在但健康检查失败(启动中?)再等一会
            for _ in 0..25 {
                if health_check("127.0.0.1", port) {
                    if st.upstream == upstream
                        && st.pattern == pattern
                        && st.codex_host == codex_host
                        && st.bind_ips == bind_ips
                        && st.models_json_path == mjp
                        && st.bin_stamp == stamp
                    {
                        return Ok(st);
                    }
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
        }
        let _ = stop(config_dir);
    }
    let pid = spawn_proxy(port, bind_ips, codex_host, upstream, pattern, models_json_path)?;
    let st = ProxyRunState { port, pid, upstream: upstream.to_string(), pattern: pattern.to_string(), bind_ips: bind_ips.to_vec(), codex_host: codex_host.to_string(), models_json_path: mjp, bin_stamp: stamp };
    write_state(config_dir, &st)?;
    // 等就绪(最多 6s)
    for _ in 0..30 {
        if health_check(health_target, port) {
            return Ok(st);
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    let _ = kill_proc(st.pid);
    let _ = clear_state(config_dir);
    Err(format!("代理启动超时(端口 {port} 可能被占用),请尝试换端口"))
}

pub fn stop(config_dir: &str) -> Result<(), String> {
    if let Some(st) = read_state(config_dir) {
        if is_pid_alive(st.pid) {
            let _ = kill_proc(st.pid);
        }
        clear_state(config_dir);
    }
    Ok(())
}

/// 独立运行模式入口(由 main.rs 在 --proxy-server 时调用,常驻)。
pub fn run_server_blocking(port: u16, bind_ips: Vec<String>, upstream: String, pattern: String, models_json_path: Option<String>) {
    let rt = tokio::runtime::Runtime::new().expect("failed to init tokio runtime");
    rt.block_on(async move {
        let app = build_app(upstream, pattern, models_json_path);
        let mut listeners = Vec::new();
        for ip in bind_ips {
            let addr: SocketAddr = format!("{ip}:{port}")
                .parse()
                .unwrap_or_else(|_| SocketAddr::from(([127, 0, 0, 1], port)));
            match tokio::net::TcpListener::bind(addr).await {
                Ok(l) => listeners.push(l),
                Err(e) => eprintln!("proxy bind {addr} failed: {e}"),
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
// 系统代理劫持检测与兜底(仅 macOS;Windows 系统代理默认放行回环)
// ---------------------------------------------------------------------------

/// 当前生效的代理地址(env 优先,macOS 退到系统代理)。
fn current_proxy_url() -> Option<String> {
    for k in ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"] {
        if let Ok(v) = std::env::var(k) {
            let v = v.trim();
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    // macOS 系统代理(scutil --proxy)
    if let Ok(out) = Command::new("scutil").arg("--proxy").output() {
        let text = String::from_utf8_lossy(&out.stdout);
        let mut host: Option<String> = None;
        let mut port: Option<String> = None;
        for line in text.lines() {
            let line = line.trim();
            if let Some(v) = line.strip_prefix("HTTPProxy : ") {
                host = Some(v.trim().to_string());
            } else if let Some(v) = line.strip_prefix("HTTPPort : ") {
                port = Some(v.trim().to_string());
            }
        }
        if let (Some(h), Some(p)) = (host, port) {
            if !h.is_empty() {
                return Some(format!("{h}:{p}"));
            }
        }
    }
    None
}

/// 用 codex 同款方式(默认 reqwest,含 env + macOS 系统代理自动检测)探测某地址可达性。
/// 结果反映「codex 进程视角」:若该地址被系统/环境代理劫持则探测失败。
pub fn probe_with_default_proxy(url: &str) -> bool {
    let rt = match tokio::runtime::Runtime::new() {
        Ok(r) => r,
        Err(_) => return false,
    };
    rt.block_on(async {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(4))
            .build()
            .unwrap_or_default();
        match client.get(url).send().await {
            Ok(r) => r.status().as_u16() == 200,
            Err(_) => false,
        }
    })
}

/// 本机 LAN IPv4(优先 en0/en1;失败返回 None)。
pub(crate) fn lan_ip() -> Option<String> {
    for iface in ["en0", "en1", "en2", "eth0", "eth1"] {
        if let Ok(out) = Command::new("ipconfig").arg("getifaddr").arg(iface).output() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() && !s.starts_with("127.") {
                return Some(s);
            }
        }
    }
    // Windows 兜底:取第一个非回环 IPv4(v4 优先)
    #[cfg(windows)]
    {
        if let Ok(out) = Command::new("powershell")
            .args(["-NoProfile", "-Command",
                "(Get-NetIPAddress -AddressFamily IPv4 | Where-Object {$_.IPAddress -ne '127.0.0.1' -and $_.PrefixOrigin -ne 'WellKnown'} | Select-Object -First 1).IPAddress"])
            .output()
        {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() && !s.starts_with("127.") {
                return Some(s);
            }
        }
    }
    None
}

/// 通用自动选择(对任意代理端点/IP 有效):
/// 1. 默认用 `localhost` 主机名(标准环境 no_proxy 均含 localhost,天然绕过系统/环境代理劫持;
///    代理监听 127.0.0.1 + ::1 双栈回环);
/// 2. 若 localhost 也被劫持(罕见:no_proxy 连 localhost 都没有)→ 自动改绑本机 LAN IP,并把
///    base_url 写到 LAN 地址(劫持代理通常可达同网段本机);
/// 3. 仍不可达 → 返回可操作提示。
pub fn start_auto(
    config_dir: &str,
    port: u16,
    upstream: &str,
    pattern: &str,
    models_json_path: Option<&str>,
) -> Result<(ProxyRunState, Option<String>), String> {
    let loopback: Vec<String> = vec!["127.0.0.1".to_string(), "::1".to_string()];
    let st = ensure_running(config_dir, port, &loopback, "localhost", upstream, pattern, models_json_path)?;
    let mut note: Option<String> = None;
    if !probe_with_default_proxy(&format!("http://localhost:{port}/healthz")) {
        // localhost 被劫持:macOS 顺手写入 launchd no_proxy(新进程生效),再试 LAN 兜底
        #[cfg(target_os = "macos")]
        {
            let _ = std::process::Command::new("launchctl")
                .arg("setenv").arg("no_proxy").arg("127.0.0.1,localhost")
                .status();
        }
        if let Some(ip) = lan_ip() {
            let lan: Vec<String> = vec![ip.clone()];
            if probe_with_default_proxy(&format!("http://{ip}:{port}/healthz")) {
                let st2 = ensure_running(config_dir, port, &lan, &ip, upstream, pattern, models_json_path)?;
                note = Some(format!(
                    "检测到系统/环境代理劫持 localhost,已自动改用本机地址 {ip}:{port} 供 Codex 连接"
                ));
                return Ok((st2, note));
            }
        }
        note = Some(
            current_proxy_url()
                .map(|proxy| {
                    format!(
                        "检测到代理 {proxy} 劫持本地连接且无法自动兜底;请在系统代理设置中放行 127.0.0.1 与 localhost,或设置环境变量 no_proxy=127.0.0.1,localhost"
                    )
                })
                .unwrap_or_else(|| "本地代理探测异常,请检查端口占用".to_string()),
        );
    }
    Ok((st, note))
}

// ---------------------------------------------------------------------------
// 单元测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::stream::iter;

    #[test]
    fn serve_local_models_catalog_reads_file() {
        let dir = std::env::temp_dir().join("axon-proxy-models-test.json");
        let content = "{\"models\":[{\"slug\":\"glm-5.3-flash\",\"context_window\":1000000}]}";
        std::fs::write(&dir, content).unwrap();
        let got = serve_local_models_catalog(dir.to_str().unwrap());
        assert!(got.is_some());
        let (etag, body) = got.unwrap();
        assert!(body.contains("glm-5.3-flash"));
        assert!(etag.starts_with('"'));
        // 相同路径再次读取 etag 一致
        let (etag2, _) = serve_local_models_catalog(dir.to_str().unwrap()).unwrap();
        assert_eq!(etag, etag2);
        // 不存在/空路径 → None
        assert!(serve_local_models_catalog("/nonexistent/xyz.json").is_none());
        let _ = std::fs::remove_file(&dir);
    }

    #[test]
    fn should_convert_matches_pattern() {
        assert!(should_convert("gpt-5.6-luna", "gpt-5.6"));
        assert!(should_convert("openai/gpt-5.6-sol", "gpt-5.6"));
        assert!(should_convert("GPT-5.6-TERRA", "gpt-5.6"));
        assert!(!should_convert("deepseek-v4-flash", "gpt-5.6"));
        assert!(!should_convert("qwen3.8-max", "gpt-5.6"));
        // 默认全转换:网关卡 /responses 对任何模型都不执行工具调用。
        assert_eq!(DEFAULT_CONVERT_PATTERN, "*");
        for id in ["gpt-6-luna", "GPT-6-LUNA", "kimi-k2.8", "step-5-preview", "qwen3.8-max", "Recommend"] {
            assert!(should_convert(id, DEFAULT_CONVERT_PATTERN), "{id} 应走转换");
        }
        // 收窄成子串列表时回到「只转换命中的族」的旧行为(大小写不敏感)。
        let narrowed = "gpt-5.6|gpt-6|MiMo";
        assert!(should_convert("mimo-v2.6-pro", narrowed));
        assert!(should_convert("gpt-6-luna", narrowed));
        assert!(!should_convert("kimi-k2.8", narrowed));
    }

    #[test]
    fn responses_to_chat_max_tokens_field_by_model() {
        let mk = |model: &str| {
            responses_to_chat(&json!({"model": model, "input": "hi", "max_output_tokens": 1000}))
        };
        // gpt-6 只收 max_completion_tokens(发 max_tokens 上游 400)
        let gpt6 = mk("gpt-6-luna");
        assert_eq!(gpt6["max_completion_tokens"], 1000);
        assert!(gpt6.get("max_tokens").is_none());
        let gpt5 = mk("gpt-5.6-luna");
        assert_eq!(gpt5["max_completion_tokens"], 1000);
        let o = mk("o4-mini");
        assert_eq!(o["max_completion_tokens"], 1000);
        let other = mk("kimi-k2.8");
        assert_eq!(other["max_tokens"], 1000);
        assert!(other.get("max_completion_tokens").is_none());
    }

    #[test]
    fn responses_to_chat_basic_mapping() {
        let body = json!({
            "model": "gpt-5.6-luna",
            "instructions": "be concise",
            "input": [
                {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "you are codex"}]},
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]},
                {"type": "message", "role": "assistant", "content": [{"type": "input_text", "text": "ok"}]}
            ],
            "tools": [
                {"type": "function", "name": "exec_command", "description": "run", "parameters": {"type": "object", "properties": {}}}
            ],
            "max_output_tokens": 1000,
            "stream": true
        });
        let chat = responses_to_chat(&body);
        assert_eq!(chat["model"], "gpt-5.6-luna");
        let msgs = chat["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 4);
        assert_eq!(msgs[0]["role"], "system"); // instructions
        assert_eq!(msgs[0]["content"], "be concise");
        assert_eq!(msgs[1]["role"], "system"); // developer
        assert_eq!(msgs[2]["role"], "user");
        assert_eq!(msgs[3]["role"], "assistant");
        assert_eq!(chat["max_completion_tokens"], 1000);
        assert_eq!(chat["stream"], true);
        assert_eq!(chat["stream_options"]["include_usage"], true);
        let tools = chat["tools"].as_array().unwrap();
        assert_eq!(tools[0]["type"], "function");
        assert_eq!(tools[0]["function"]["name"], "exec_command");
        // 工具定义必须在顶层 tools,严禁进 messages content
        assert!(!chat["messages"].to_string().contains("exec_command"));
    }

    #[test]
    fn responses_to_chat_tool_roundtrip_items() {
        let body = json!({
            "model": "gpt-5.6-luna",
            "input": [
                {"type": "function_call", "id": "fc_1", "name": "exec_command", "arguments": "{\"cmd\":\"ls\"}"},
                {"type": "function_call_output", "call_id": "fc_1", "output": "file1"}
            ]
        });
        let chat = responses_to_chat(&body);
        let msgs = chat["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0]["role"], "assistant");
        assert_eq!(msgs[0]["tool_calls"][0]["id"], "fc_1");
        assert_eq!(msgs[0]["tool_calls"][0]["function"]["name"], "exec_command");
        // arguments 原样透传,不得双重编码(上游必须收到 {…} 而不是 "{…}")
        assert_eq!(msgs[0]["tool_calls"][0]["function"]["arguments"], "{\"cmd\":\"ls\"}");
        assert_eq!(msgs[1]["role"], "tool");
        assert_eq!(msgs[1]["tool_call_id"], "fc_1");
        assert_eq!(msgs[1]["content"], "file1");
    }

    #[test]
    fn namespace_tools_flatten() {
        let body = json!({
            "model": "gpt-5.6-sol",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "x"}]}],
            "tools": [
                {"type": "namespace", "name": "mcp__git", "tools": [
                    {"type": "function", "name": "status", "description": "git status", "parameters": {}}
                ]}
            ]
        });
        let chat = responses_to_chat(&body);
        let tools = chat["tools"].as_array().unwrap();
        assert_eq!(tools[0]["function"]["name"], "mcp__git__status");
    }

    #[test]
    fn chat_to_responses_json_basic() {
        let chat = json!({
            "id": "chatcmpl-x",
            "choices": [{
                "message": {"role": "assistant", "content": "hello world"},
                "finish_reason": "stop"
            }],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        });
        let r = chat_to_responses_json(&chat, "gpt-5.6-luna");
        assert_eq!(r["status"], "completed");
        assert_eq!(r["model"], "gpt-5.6-luna");
        assert_eq!(r["output"][0]["type"], "message");
        assert_eq!(r["output"][0]["content"][0]["type"], "output_text");
        assert_eq!(r["output"][0]["content"][0]["text"], "hello world");
        assert_eq!(r["usage"]["input_tokens"], 10);
    }

    #[test]
    fn chat_to_responses_json_tool_calls() {
        let chat = json!({
            "choices": [{
                "message": {
                    "role": "assistant",
                    "content": null,
                    "tool_calls": [
                        {"id": "call_1", "type": "function", "function": {"name": "mcp__git__status", "arguments": "{}"}}
                    ]
                },
                "finish_reason": "tool_calls"
            }]
        });
        let r = chat_to_responses_json(&chat, "gpt-5.6-sol");
        let item = &r["output"][0];
        assert_eq!(item["type"], "function_call");
        assert_eq!(item["name"], "status");
        assert_eq!(item["namespace"], "mcp__git");
        assert_eq!(item["call_id"], "call_1");
    }

    #[test]
    fn chat_conversion_forwards_effort_but_omits_none() {
        // high → 转发 reasoning_effort
        let high = json!({"model":"glm-5.3-flash","reasoning":{"effort":"high"},
            "input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}]});
        let c = responses_to_chat(&high);
        assert_eq!(c["reasoning_effort"], "high");
        // none → 不发送(避免 claude/gemini-3.7/grok 的 400)
        let none = json!({"model":"claude-sonnet-5","reasoning":{"effort":"none"},
            "input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}]});
        let c2 = responses_to_chat(&none);
        assert!(c2.get("reasoning_effort").is_none());
    }

    #[test]
    fn strip_effort_param_convert_path() {
        // convert 路径:剥顶层 reasoning_effort,其余保留
        let chat = json!({"model":"glm-5.3-flash","reasoning_effort":"max","messages":[]});
        let stripped = strip_effort_param(&chat, true).unwrap();
        assert!(stripped.get("reasoning_effort").is_none());
        assert_eq!(stripped["model"], "glm-5.3-flash");
        // 本来就没带 → None(不重试)
        assert!(strip_effort_param(&json!({"model":"x","messages":[]}), true).is_none());
    }

    #[test]
    fn strip_effort_param_passthrough_path() {
        // 透传路径:剥 reasoning.effort,reasoning 其他键保留
        let body = json!({"model":"x","reasoning":{"effort":"low","summary":"auto"},"input":[]});
        let s = strip_effort_param(&body, false).unwrap();
        assert!(s.pointer("/reasoning/effort").is_none());
        assert_eq!(s["reasoning"]["summary"], "auto");
        // reasoning 只剩 effort 时连键删(部分严格端点拒收空对象)
        let only_effort = json!({"model":"x","reasoning":{"effort":"high"}});
        let s2 = strip_effort_param(&only_effort, false).unwrap();
        assert!(s2.get("reasoning").is_none());
        // 无 reasoning / reasoning 无 effort → None
        assert!(strip_effort_param(&json!({"model":"x"}), false).is_none());
        assert!(strip_effort_param(&json!({"model":"x","reasoning":{"summary":"auto"}}), false).is_none());
    }

    #[test]
    fn chat_conversion_omits_reasoning_effort() {
        let body = json!({
            "model": "gemini-3.7-flash",
            "reasoning": {"effort": "none", "summary": "detailed"},
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]}]
        });
        let chat = responses_to_chat(&body);
        // Gemini 拒收 reasoning_effort:none(转 thinkingConfig 的 MINIMAL),桥接直接不外传
        assert!(chat.get("reasoning_effort").is_none());
    }

    #[test]
    fn chat_conversion_strips_custom_and_guards_long_names() {
        let long_name = "a".repeat(70);
        let body = json!({
            "model": "glm-5.3-flash",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "x"}]}],
            "tools": [
                {"type": "function", "name": "ok_tool", "description": "d", "parameters": {"type": "object", "properties": {}}},
                {"type": "custom", "name": "apply_patch", "description": "freeform", "input_schema": {"type": "object"}},
                {"type": "web_search", "external_web_access": false},
                {"type": "tool_search", "name": "ts", "description": "x"},
                {"type": "namespace", "name": "mcp__git", "tools": [
                    {"type": "function", "name": "status", "description": "git status", "parameters": {"type": "object", "properties": {}}},
                    {"type": "function", "name": &long_name, "description": "too long", "parameters": {"type": "object", "properties": {}}}
                ]}
            ]
        });
        let chat = responses_to_chat(&body);
        let tools = chat["tools"].as_array().unwrap();
        let names: Vec<&str> = tools.iter().filter_map(|t| t["function"]["name"].as_str()).collect();
        assert!(names.contains(&"ok_tool"));
        assert!(names.contains(&"mcp__git__status"));
        // custom / web_search / tool_search 一律丢弃;超长命名空间子工具丢弃
        assert!(!names.iter().any(|n| n.contains(&"apply_patch")));
        assert!(!names.iter().any(|n| n.contains(&&long_name[..10])));
        assert_eq!(tools.len(), 2);
    }


    #[test]
    fn emulation_rewrites_tools_into_the_prompt() {
        let mut chat = json!({
            "model": "gpt-6.1-sol",
            "tools": [{"type": "function", "function": {"name": "get_time", "description": "time",
                       "parameters": {"type": "object", "properties": {}}}}],
            "messages": [
                {"role": "user", "content": "Call get_time."},
                {"role": "assistant", "content": null,
                 "tool_calls": [{"id": "call_1", "type": "function",
                                 "function": {"name": "get_time", "arguments": "{\"city\":\"Shanghai\"}"}}]},
                {"role": "tool", "tool_call_id": "call_1", "content": "09:55 CST"},
                {"role": "user", "content": "Answer in one sentence."}
            ]
        });
        assert!(emulate_tool_protocol(&mut chat));
        assert!(chat.get("tools").is_none(), "tools 字段必须移除(上游不认)");
        let messages = chat["messages"].as_array().unwrap();
        assert_eq!(messages[0]["role"], "system");
        let sys = messages[0]["content"].as_str().unwrap();
        for want in ["tool_calls", "get_time", "parameters", "[tool result]"] {
            assert!(sys.contains(want), "协议缺 {want}: {sys}");
        }
        // assistant 的调用 → 协议文本;tool 结果 → 带工具名的 user 文本
        assert!(messages[2]["content"].as_str().unwrap().contains("get_time"));
        assert_eq!(messages[3]["role"], "user");
        assert!(messages[3]["content"].as_str().unwrap().contains("09:55 CST"));
        assert!(messages[3]["content"].as_str().unwrap().contains("get_time"));
        // 没有 tools 时不动
        let mut plain = json!({"model": "m", "messages": [{"role": "user", "content": "hi"}]});
        assert!(!emulate_tool_protocol(&mut plain));
    }

    /// Codex 的消息内容是 parts 数组 —— 协议必须追加进 parts;旧代码拿
    /// as_str() 得到空串后整体覆盖 content,把原指令全丢了(2026-10-12 实测)。
    #[test]
    fn emulation_appends_protocol_to_parts_content() {
        let mut chat = json!({
            "model": "gpt-6.1-sol",
            "tools": [{"type": "function", "function": {"name": "exec_command", "description": "run a command",
                       "parameters": {"type": "object", "properties": {}}}}],
            "messages": [
                {"role": "system", "content": [{"type": "text", "text": "You are Codex."},
                                               {"type": "text", "text": "Sandbox: read-only."}]},
                {"role": "user", "content": [{"type": "text", "text": "Run `date`."}]},
                {"role": "assistant", "content": [{"type": "text", "text": "On it."}],
                 "tool_calls": [{"id": "call_1", "type": "function",
                                 "function": {"name": "exec_command", "arguments": "{\"cmd\":\"date\"}"}}]},
                {"role": "tool", "tool_call_id": "call_1",
                 "content": [{"type": "text", "text": "11:30 CST"}]}
            ]
        });
        assert!(emulate_tool_protocol(&mut chat));
        let messages = chat["messages"].as_array().unwrap();
        // 原 parts 保留,协议作为追加的 text part
        let sys = &messages[0]["content"];
        let parts = sys.as_array().expect("parts 形态应保留");
        assert!(parts.iter().any(|p| p["text"] == "You are Codex."), "原指令被覆盖: {sys}");
        assert!(parts.iter().any(|p| p["text"] == "Sandbox: read-only."));
        assert!(
            parts.iter().any(|p| p["text"].as_str().unwrap_or("").contains("You have tools available")
                && p["text"].as_str().unwrap_or("").contains("exec_command")),
            "协议未进入 parts: {sys}"
        );
        // assistant 重放保留 parts 文本 + 调用 JSON
        let a = messages[2]["content"].as_str().unwrap();
        assert!(a.contains("On it.") && a.contains("exec_command"), "重放丢失内容: {a}");
        // tool 结果(parts 形态)不丢
        let t = messages[3]["content"].as_str().unwrap();
        assert!(t.contains("11:30 CST") && t.contains("exec_command"), "工具结果丢失: {t}");
    }

    #[test]
    fn emulated_reply_parses_and_becomes_a_real_tool_call() {
        for (input, ok, args) in [
            (r#"{"tool_calls":[{"name":"get_time","arguments":{"city":"Shanghai"}}]}"#, true, "{\"city\":\"Shanghai\"}"),
            ("Sure!\n{\"tool_calls\":[{\"name\":\"get_time\",\"arguments\":{}}]}\n", true, "{}"),
            ("```json\n{\"tool_calls\":[{\"name\":\"get_time\",\"arguments\":{\"a\":1}}]}\n```", true, "{\"a\":1}"),
            ("It is 09:55 in Shanghai.", false, ""),
            (r#"{"tool_calls":[{"name":"","arguments":{}}]}"#, false, ""),
        ] {
            match parse_emulated_tool_call(input) {
                Some((name, got_args)) => {
                    assert!(ok, "不该解析成功: {input}");
                    assert_eq!(name, "get_time");
                    assert_eq!(got_args, args, "参数不一致(input={input})");
                }
                None => assert!(!ok, "应解析成功: {input}"),
            }
        }

        // 解析结果写回响应:内容清空、tool_calls 就位、finish_reason 跟上
        let mut chat = json!({"choices": [{"index": 0, "message": {"role": "assistant", "content": "x"},
                                           "finish_reason": "stop"}]});
        assert!(apply_emulated_tool_call(&mut chat, "call_emu_1", "get_time", "{\"city\":\"Tokyo\"}"));
        assert_eq!(chat["choices"][0]["message"]["content"], "");
        assert_eq!(chat["choices"][0]["message"]["tool_calls"][0]["function"]["name"], "get_time");
        assert_eq!(chat["choices"][0]["finish_reason"], "tool_calls");
    }

    #[test]
    fn health_marks_probes_and_recovers() {
        // 形状分桶:不同形状是不同键;无工具桶的成功清不掉工具桶的标记
        assert_ne!(health_key("gpt-6.1-sol", true), health_key("gpt-6.1-sol", false));
        assert_eq!(health_key("", true), "");
        let tool_key = health_key("gpt-6.1-sol", true);

        let mut h = ModelHealth::default();
        assert!(!h.unavailable("gpt-6.1-sol"));
        assert!(!h.note_failure(&tool_key)); // 第 1 次:未到阈值
        assert!(h.note_failure(&tool_key)); // 第 2 次:标记
        assert!(h.unavailable(&tool_key));
        h.note_success(&health_key("gpt-6.1-sol", false));
        assert!(h.unavailable(&tool_key), "无工具成功不能清除工具桶标记");
        h.note_success(&tool_key);
        assert!(!h.unavailable(&tool_key), "成功后应清除标记");
        // 客户端可控的 id 不能撑爆状态表
        for i in 0..(MAX_TRACKED_MODELS + 20) {
            h.note_failure(&format!("model-{i}"));
        }
        assert!(h.failures.len() <= MAX_TRACKED_MODELS);
        assert!(!h.note_failure(&"m".repeat(MAX_MODEL_ID_LEN + 1)));
    }

    #[test]
    fn transient_upstream_markers_match_only_channel_errors() {
        // 真实的六条(2026-10-10/12 实测原文,都出现在消息开头)——必须命中
        let real = [
            r#"{"detail":{"message":"GPT-6: gpt-6.1-sol tool calling requires /v1/responses or configured Chat-to-Responses routing  (type: api_upstream_error) (request_id: x)"}}"#,
            r#"{"detail":{"message":"GPT-6: gpt-6-sol reasoning effort must be low, medium, high, xhigh, or max  (type: api_upstream_error) (request_id: x)"}}"#,
            r#"{"detail":{"message":"Unsupported value: 'reasoning_effort' does not support 'none' with this model. Supported values are: 'low','medium'. (request_id: x)"}}"#,
            r#"{"detail":{"message":"Unsupported value: 'none' is not supported with the 'gpt-6.1-sol-2026-09-29' model. Supported values are: 'low'. (request_id: x)"}}"#,
            r#"{"detail":{"message":"Model resources are currently busy. Please try again later. (request_id: x)"}}"#,
            r#"{"detail":{"message":"Insufficient quota available for instant inference. (type: deployment_disabled) (request_id: x)"}}"#,
            // 流式 200 帧里的整句(网关先发 200 头、错误帧数秒后才到)
            r#"{"error": {"message": "Provider returned 400", "type": "api_error", "http_status": 400}}"#,
        ];
        for body in real {
            assert!(
                is_transient_upstream_error(StatusCode::BAD_REQUEST, body.as_bytes())
                    || is_transient_upstream_error(StatusCode::SERVICE_UNAVAILABLE, body.as_bytes()),
                "应识别为渠道轮换: {body}"
            );
        }
        // Anthropic 挂载会把内部错误再包一层 JSON 字符串
        let wrapped = r#"{"type":"error","error":{"type":"api_error","message":"{\"detail\":{\"message\":\"GPT-6: gpt-6.1-sol tool calling requires /v1/responses or configured Chat-to-Responses routing\"}}"}}"#;
        assert!(
            is_transient_upstream_error(StatusCode::BAD_REQUEST, wrapped.as_bytes()),
            "嵌套信封必须能取出网关消息"
        );

        // 伪造:把标记短语塞进客户端可控的位置 —— 一律不许命中
        let forged = [
            // 模型名里带短语,网关回显
            r#"{"detail":{"message":"Invalid model 'x requires /v1/responses or configured Chat-to-Responses routing'."}}"#,
            // 参数值里带短语
            r#"{"detail":{"message":"Unsupported value: 'temperature' does not support 0.3 with this model. Note: reasoning effort must be low, medium, high, xhigh, or max"}}"#,
            // 短语在别的字段
            r#"{"detail":{"message":"Bad request","marker":"Model resources are currently busy"}}"#,
            r#"{"error":{"message":"boom","hint":"Insufficient quota available for instant inference"}}"#,
            // 正确文案后面接客户端文本
            r#"{"detail":{"message":"Model resources are currently busy. Please try again later."}} trailing"#,
            // 模型名槽位塞进超长/非法字符,凑不出模板
            r#"{"detail":{"message":"GPT-6: a b c tool calling requires /v1/responses or configured Chat-to-Responses routing"}}"#,
            // 普通客户端参数错误
            r#"{"detail":{"message":"Invalid 'messages[0]': expected a string"}}"#,
            // Provider returned 整句之外加任何字都不认
            r#"{"error": {"message": "Provider returned 400 with details"}}"#,
            r#"{"error": {"message": "Provider returned 4000"}}"#,
        ];
        for body in forged {
            assert!(
                !is_transient_upstream_error(StatusCode::BAD_REQUEST, body.as_bytes()),
                "伪造体不该判为渠道轮换: {body}"
            );
        }
        // 状态码不对时看都不看 body:2xx 的 body 可能是未结束的 SSE 流
        assert!(!is_transient_upstream_error(StatusCode::OK, real[0].as_bytes()));
        assert!(!is_candidate_transient_status(StatusCode::OK));
        assert!(!is_candidate_transient_status(StatusCode::TOO_MANY_REQUESTS));
    }

    /// 流式 200 的错误帧:首帧判定异步落地(不等待、不改字节),跨分片也要认。
    #[test]
    fn streamed_error_frame_is_counted_and_passed_through() {
        use futures_util::StreamExt;
        let rt = tokio::runtime::Runtime::new().unwrap();

        // ① 错误帧(拆成两个分片到达)→ 记一次失败,字节原样。
        let health = Arc::new(Mutex::new(ModelHealth::default()));
        let chunks = vec![
            Ok::<Bytes, reqwest::Error>(Bytes::from_static(
                b"data: {\"error\": {\"message\": \"Provider returned 400\", \"type\": \"api_error\", ",
            )),
            Ok(Bytes::from_static(b"\"http_status\": 400}}\n\n")),
        ];
        let s = watch_stream_verdict(
            futures_util::stream::iter(chunks),
            health.clone(),
            "gpt-6.1-sol".into(),
        );
        let out: Vec<_> = rt.block_on(s.collect());
        assert_eq!(out.len(), 2, "字节必须原样透传");
        assert!(out.iter().all(|c| c.is_ok()));
        {
            let mut h = health.lock().unwrap();
            assert_eq!(h.failures.get("gpt-6.1-sol").copied().unwrap_or(0), 1);
            assert!(!h.unavailable("gpt-6.1-sol")); // 阈值(2)内不标记
        }

        // ② 真实首帧 → 记成功(清掉既有标记)。
        let mut h0 = ModelHealth::default();
        h0.note_failure("gpt-6.1-sol");
        h0.note_failure("gpt-6.1-sol");
        let health2 = Arc::new(Mutex::new(h0));
        assert!(health2.lock().unwrap().unavailable("gpt-6.1-sol"));
        let clean = vec![
            Ok::<Bytes, reqwest::Error>(Bytes::from_static(
                b"data: {\"id\":\"chatcmpl-1\",\"choices\":[]}\n\ndata: [DONE]\n\n",
            )),
        ];
        let s2 = watch_stream_verdict(
            futures_util::stream::iter(clean),
            health2.clone(),
            "gpt-6.1-sol".into(),
        );
        let _ = rt.block_on(s2.collect::<Vec<_>>());
        assert!(
            !health2.lock().unwrap().unavailable("gpt-6.1-sol"),
            "真实首帧应记为成功并清除标记"
        );
    }

    /// 网关渠道漂移:同一请求体第一次落到没配 chat→responses 路由的渠道,
    /// 重发一次就成功 —— 代理必须把这次重试做掉,客户端不该看到这个 400。
    async fn spawn_upstream(handler: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, handler).await;
        });
        format!("http://{addr}/api/v1")
    }

    async fn spawn_proxy(upstream_base: String) -> String {
        let app = build_app(upstream_base, "*".to_string(), None);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{addr}/api/v1")
    }

    fn chat_ok_body() -> Value {
        json!({
            "id": "chatcmpl-test", "object": "chat.completion", "created": 0, "model": "m",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}
        })
    }

    #[tokio::test]
    async fn transient_channel_error_is_retried_transparently() {
        use std::sync::atomic::AtomicUsize;
        let calls = std::sync::Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let upstream = Router::new().route(
            "/api/v1/chat/completions",
            post(move || {
                let counter = counter.clone();
                async move {
                    if counter.fetch_add(1, Ordering::SeqCst) == 0 {
                        (
                            StatusCode::BAD_REQUEST,
                            Json(json!({"detail": {"message": "GPT-6: gpt-6.1-sol tool calling requires /v1/responses or configured Chat-to-Responses routing"}})),
                        )
                            .into_response()
                    } else {
                        (StatusCode::OK, Json(chat_ok_body())).into_response()
                    }
                }
            }),
        );
        let proxy = spawn_proxy(spawn_upstream(upstream).await).await;
        let resp = reqwest::Client::new()
            .post(format!("{proxy}/responses"))
            .json(&json!({"model": "gpt-6.1-sol", "input": "hi",
                          "tools": [{"type": "function", "name": "f", "parameters": {"type": "object"}}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200, "重试后应把成功结果返回客户端");
        assert_eq!(calls.load(Ordering::SeqCst), 2, "首个 400 应触发一次原样重试");
    }

    #[tokio::test]
    async fn client_side_400_is_relayed_without_retry() {
        use std::sync::atomic::AtomicUsize;
        let calls = std::sync::Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let upstream = Router::new().route(
            "/api/v1/chat/completions",
            post(move || {
                let counter = counter.clone();
                async move {
                    counter.fetch_add(1, Ordering::SeqCst);
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({"detail": {"message": "Invalid 'messages[0]': expected a string"}})),
                    )
                        .into_response()
                }
            }),
        );
        let proxy = spawn_proxy(spawn_upstream(upstream).await).await;
        let resp = reqwest::Client::new()
            .post(format!("{proxy}/responses"))
            .json(&json!({"model": "gpt-6.1-sol", "input": "hi"}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 400);
        assert_eq!(calls.load(Ordering::SeqCst), 1, "客户端参数错误不得重试");
        let text = resp.text().await.unwrap();
        assert!(text.contains("messages[0]"), "上游错误体必须原样透传: {text}");
    }

    /// axum 的 `Json` 默认只收 2 MiB。Codex 在 1M 上下文模型上会把请求推到数 MiB,
    /// 代理必须放行,否则客户端看到的是本代理的 413 而不是网关的错误。
    #[tokio::test]
    async fn long_context_request_is_not_rejected_by_body_limit() {
        let upstream = Router::new().route(
            "/api/v1/chat/completions",
            post(|| async { (StatusCode::OK, Json(chat_ok_body())).into_response() }),
        );
        let proxy = spawn_proxy(spawn_upstream(upstream).await).await;
        let resp = reqwest::Client::new()
            .post(format!("{proxy}/responses"))
            .json(&json!({
                "model": "deepseek-v4.1-flash",
                "input": "a".repeat(3 * 1024 * 1024),
                "stream": false
            }))
            .send()
            .await
            .unwrap();
        assert_ne!(
            resp.status(),
            StatusCode::PAYLOAD_TOO_LARGE,
            "3 MiB 请求体必须被代理接收(axum 默认 2 MiB 上限会在这里返回 413)"
        );
        assert_eq!(resp.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn chat_sse_transforms_to_responses_events() {
        let chunks: Vec<Result<Bytes, reqwest::Error>> = vec![
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"Hel\"},\"finish_reason\":null}]}\n\n")),
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{\"content\":\"lo\"},\"finish_reason\":null}]}\n\n")),
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")),
            Ok(Bytes::from("data: [DONE]\n\n")),
        ];
        let s = transform_chat_sse(iter(chunks), "gpt-5.6-luna".to_string());
        let out = futures_util::StreamExt::collect::<Vec<_>>(Box::pin(s)).await;
        let text = out
            .into_iter()
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .collect::<Vec<_>>()
            .join("");
        assert!(text.contains("event: response.created"));
        assert!(text.contains("event: response.output_text.delta"));
        assert!(text.contains("\"delta\":\"Hel\""));
        assert!(text.contains("event: response.completed"));
        assert!(text.contains("\"status\":\"completed\""));
        // usage 恒带全量字段(上游若未回传 usage,也不得缺 input_tokens 等,否则桌面端解析失败)
        assert!(text.contains("\"input_tokens\":0"));
        assert!(text.contains("\"output_tokens\":0"));
        // 工具定义从不进入 messages content
        assert!(!text.contains("additional_tools"));
    }

    #[tokio::test]
    async fn chat_sse_transforms_tool_arguments_deltas() {
        let chunks: Vec<Result<Bytes, reqwest::Error>> = vec![
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_x\",\"type\":\"function\",\"function\":{\"name\":\"exec_command\",\"arguments\":\"{\\\"cmd\\\":\\\"ls\\\"}\"}}]},\"finish_reason\":null}]}\n\n")),
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\" -la\"}}]},\"finish_reason\":null}]}\n\n")),
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n")),
            Ok(Bytes::from("data: [DONE]\n\n")),
        ];
        let s = transform_chat_sse(iter(chunks), "gpt-5.6-sol".to_string());
        let out = futures_util::StreamExt::collect::<Vec<_>>(Box::pin(s)).await;
        let text = out
            .into_iter()
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .collect::<Vec<_>>()
            .join("");
        assert!(text.contains("event: response.function_call_arguments.delta"));
        assert!(text.contains("function_call"));
        assert!(text.contains("\"status\":\"completed\""));
    }

    #[test]
    fn history_assistant_output_text_parts_survive() {
        // Codex 回放历史时 assistant 消息的 part 是 output_text(非 input_text),
        // 丢它 = 模型看不到自己上一轮说过什么。
        let body = json!({
            "model": "gpt-5.6-luna",
            "input": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "prev answer"}]}
            ]
        });
        let chat = responses_to_chat(&body);
        let msgs = chat["messages"].as_array().unwrap();
        assert_eq!(msgs[1]["role"], "assistant");
        assert_eq!(msgs[1]["content"], "prev answer");
    }

    #[test]
    fn parallel_function_calls_merge_into_one_assistant_message() {
        // 并行工具调用回放:连续 function_call item → 一条 assistant + N 个 tool_calls
        // (连续 assistant 回合会被严格上游拒收)。
        let body = json!({
            "model": "gpt-5.6-luna",
            "input": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "go"}]},
                {"type": "function_call", "call_id": "c1", "name": "a", "arguments": "{}"},
                {"type": "function_call", "call_id": "c2", "name": "b", "arguments": "{}"},
                {"type": "function_call_output", "call_id": "c1", "output": "1"},
                {"type": "function_call_output", "call_id": "c2", "output": "2"}
            ]
        });
        let chat = responses_to_chat(&body);
        let msgs = chat["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 4); // user, assistant(2 tool_calls), tool, tool
        let calls = msgs[1]["tool_calls"].as_array().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0]["id"], "c1");
        assert_eq!(calls[0]["function"]["name"], "a");
        assert_eq!(calls[1]["id"], "c2");
        assert_eq!(msgs[2]["role"], "tool");
        assert_eq!(msgs[2]["tool_call_id"], "c1");
        assert_eq!(msgs[3]["role"], "tool");
        assert_eq!(msgs[3]["tool_call_id"], "c2");
    }

    #[test]
    fn namespaced_function_call_rejoins_flat_name_on_replay() {
        // 响应方向:chat 名 mcp__git__status → {name:"status", namespace:"mcp__git"}
        let chat = json!({
            "choices": [{
                "message": {"role": "assistant", "content": null, "tool_calls": [
                    {"id": "call_1", "type": "function", "function": {"name": "mcp__git__status", "arguments": "{}"}}
                ]},
                "finish_reason": "tool_calls"
            }]
        });
        let resp = chat_to_responses_json(&chat, "gpt-5.6-sol");
        let item = &resp["output"][0];
        assert_eq!(item["name"], "status");
        assert_eq!(item["namespace"], "mcp__git");
        // 回放方向:Codex 原样带回 {name, namespace},必须拼回扁平名,否则上游无此工具
        let replay = responses_to_chat(&json!({
            "model": "gpt-5.6-sol",
            "input": [
                item.clone(),
                {"type": "function_call_output", "call_id": item["call_id"], "output": "ok"}
            ]
        }));
        let msgs = replay["messages"].as_array().unwrap();
        assert_eq!(msgs[0]["tool_calls"][0]["function"]["name"], "mcp__git__status");
        assert_eq!(msgs[1]["role"], "tool");
    }

    #[tokio::test]
    async fn in_band_error_emits_response_failed() {
        // 网关以 HTTP 200 + {"error":...} 带内拒绝:终点事件必须是 response.failed,
        // Codex 才会按 error.code 呈现/重试(response.completed 的 status 它不解析)。
        let chunks: Vec<Result<Bytes, reqwest::Error>> = vec![
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{\"content\":\"partial\"},\"finish_reason\":null}]}\n\n")),
            Ok(Bytes::from("data: {\"error\":{\"type\":\"upstream_error\",\"code\":\"rate_limit_exceeded\",\"message\":\"quota\"}}\n\n")),
        ];
        let s = transform_chat_sse(iter(chunks), "gpt-5.6-luna".to_string());
        let out = futures_util::StreamExt::collect::<Vec<_>>(Box::pin(s)).await;
        let text = out
            .into_iter()
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .collect::<Vec<_>>()
            .join("");
        assert!(text.contains("event: response.failed"));
        assert!(!text.contains("event: response.completed"));
        assert!(text.contains("\"status\":\"failed\""));
        assert!(text.contains("rate_limit_exceeded"));
    }

    #[tokio::test(start_paused = true)]
    async fn first_byte_timeout_emits_failed_after_created() {
        // 网关挂起(200 + 零字节)时必须以带内 response.failed 收场,而不是让 Codex
        // 干等到 600s 总超时;且 failed 之前要有 created(Codex 严格事件序)。
        let s = transform_chat_sse(futures_util::stream::pending(), "gpt-6-luna".to_string());
        let out = futures_util::StreamExt::collect::<Vec<_>>(Box::pin(s)).await;
        let text = out
            .into_iter()
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .collect::<Vec<_>>()
            .join("");
        assert!(text.contains("event: response.created"), "缺 created: {text}");
        assert!(text.contains("event: response.failed"));
        assert!(!text.contains("event: response.completed"));
        assert!(text.contains("upstream_timeout"));
    }

    #[test]
    fn gpt6_tools_force_reasoning_effort_none() {
        // 带 tools(= Codex 的恒定形状)时必须显式发一个该 id 接受的档位:
        // 客户端给的值照发,缺失或不被接受才回落到 none(2026-10-10 复测:互斥已不成立)。
        // 工具用 Responses 扁平形(type/name/parameters),不是 chat 的嵌套 function 形。
        let with_tools = json!({
            "model": "gpt-6-luna",
            "input": [{"type": "message", "role": "user", "content": "hi"}],
            "tools": [{"type": "function", "name": "dummy", "parameters": {"type": "object"}}],
            "reasoning": {"effort": "high"}
        });
        assert_eq!(responses_to_chat(&with_tools)["tools"][0]["function"]["name"], "dummy");
        assert_eq!(responses_to_chat(&with_tools)["reasoning_effort"], "high");
        // 不被该 id 接受的档位(minimal)回落到 none,而不是发出去换 400
        let minimal = json!({
            "model": "gpt-6-luna",
            "input": "hi",
            "tools": [{"type": "function", "name": "dummy", "parameters": {"type": "object"}}],
            "reasoning": {"effort": "minimal"}
        });
        assert_eq!(responses_to_chat(&minimal)["reasoning_effort"], "none");

        let no_effort = json!({
            "model": "gpt-6-luna",
            "input": "hi",
            "tools": [{"type": "function", "name": "dummy", "parameters": {"type": "object"}}]
        });
        assert_eq!(responses_to_chat(&no_effort)["reasoning_effort"], "none");

        // 不带 tools 时思考照常(该路由的限制只在带工具时生效)。
        let plain = json!({"model": "gpt-6-luna", "input": "hi", "reasoning": {"effort": "high"}});
        assert_eq!(responses_to_chat(&plain)["reasoning_effort"], "high");

        // 规则不外溢:gpt-5.6 带 tools 仍按用户选的档位转发(实测该路由可用)。
        let gpt56 = json!({
            "model": "gpt-5.6-luna",
            "input": "hi",
            "tools": [{"type": "function", "name": "dummy", "parameters": {"type": "object"}}],
            "reasoning": {"effort": "high"}
        });
        assert_eq!(responses_to_chat(&gpt56)["tools"][0]["function"]["name"], "dummy");
        assert_eq!(responses_to_chat(&gpt56)["reasoning_effort"], "high");
    }

    #[test]
    fn gpt6_sol_tool_turn_uses_its_own_effort_set() {
        // Sol 与 luna 相反:拒收 "none"(400「must be low, medium, high, xhigh, or max」),
        // 省略也不稳(2026-10-10 实测 4 次里 3 次 400),只有显式 low..max 稳定可用。
        let tool = json!([{"type": "function", "name": "dummy", "parameters": {"type": "object"}}]);
        let mk = |model: &str, effort: Option<&str>| -> Value {
            let mut b = json!({"model": model, "input": "hi", "tools": tool.clone()});
            if let Some(e) = effort {
                b["reasoning"] = json!({"effort": e});
            }
            b
        };
        for model in ["gpt-6-sol", "gpt-6.1-sol", "gpt-6-unknown-alias"] {
            // none / minimal 一律落到底限 low —— 发 none 必 400,该族没有关思考档。
            assert_eq!(
                responses_to_chat(&mk(model, Some("none")))["reasoning_effort"],
                "low",
                "{model}: none 必须换成该族的底限"
            );
            assert_eq!(responses_to_chat(&mk(model, Some("minimal")))["reasoning_effort"], "low");
            // 省略也要显式补上。
            assert_eq!(responses_to_chat(&mk(model, None))["reasoning_effort"], "low");
            // 上游接受的档位原样保留。
            assert_eq!(responses_to_chat(&mk(model, Some("high")))["reasoning_effort"], "high");
            assert_eq!(responses_to_chat(&mk(model, Some("max")))["reasoning_effort"], "max");
        }
        // 不带工具时该族照常思考:合法档位透传,非法的省掉(而不是发出去换 400)。
        let plain = json!({"model": "gpt-6.1-sol", "input": "hi", "reasoning": {"effort": "high"}});
        assert_eq!(responses_to_chat(&plain)["reasoning_effort"], "high");
        let plain_none = json!({"model": "gpt-6.1-sol", "input": "hi", "reasoning": {"effort": "none"}});
        assert!(responses_to_chat(&plain_none).get("reasoning_effort").is_none());
    }

    #[test]
    fn gpt6_sampling_stripped_only_where_the_upstream_refuses_it() {
        let tool = json!([{"type": "function", "name": "dummy", "parameters": {"type": "object"}}]);
        // Sol:带工具一律剥(4/4 400),不带工具保留(实测 200)。
        let sol_tools = json!({"model": "gpt-6.1-sol", "input": "hi", "tools": tool.clone(),
                               "temperature": 0.3, "top_p": 0.9});
        let out = responses_to_chat(&sol_tools);
        assert!(out.get("temperature").is_none() && out.get("top_p").is_none());
        let sol_plain = json!({"model": "gpt-6.1-sol", "input": "hi", "temperature": 0.3});
        assert_eq!(responses_to_chat(&sol_plain)["temperature"], 0.3);
        // luna:只认 temperature 的默认值,两种形状都剥(沿用原行为)。
        let luna_plain = json!({"model": "gpt-6-luna", "input": "hi", "temperature": 0.3});
        assert!(responses_to_chat(&luna_plain).get("temperature").is_none());
        // 其它模型不受影响。
        let other = json!({"model": "glm-5.3", "input": "hi", "temperature": 0.3});
        assert_eq!(responses_to_chat(&other)["temperature"], 0.3);
    }

    #[test]
    fn kimi_k31_pro_sampling_params_stripped() {
        // 网关:temperature 只能 1、top_p 只能 0.95,其它值 400;
        // 两个参数省略时 200(2026-12-23 复测)。转换路径直接剥掉。
        let body = json!({"model": "kimi-k3.1-pro", "input": "hi",
                          "temperature": 0.3, "top_p": 0.9});
        let out = responses_to_chat(&body);
        assert!(out.get("temperature").is_none());
        assert!(out.get("top_p").is_none());
        // 其它模型(含 kimi-k3)照旧透传。
        let other = json!({"model": "kimi-k3", "input": "hi", "temperature": 0.3, "top_p": 0.9});
        let out2 = responses_to_chat(&other);
        assert_eq!(out2["temperature"], 0.3);
        assert_eq!(out2["top_p"], 0.9);
        // Claude 5.6 两行:非默认采样参数官方不支持(实测 400/502),按 id 剥掉。
        for model in ["claude-opus-5.6", "claude-sonnet-5.6"] {
            let b = json!({"model": model, "input": "hi", "temperature": 0.3, "top_p": 0.9});
            let out3 = responses_to_chat(&b);
            assert!(out3.get("temperature").is_none(), "{model} temperature 应剥离");
            assert!(out3.get("top_p").is_none(), "{model} top_p 应剥离");
        }
        // gpt-6.3-astra:不带工具也剥(2026-12-23 实测 temperature 400)。
        let astra = json!({"model": "gpt-6.3-astra", "input": "hi", "temperature": 0.3, "top_p": 0.9});
        let astra_out = responses_to_chat(&astra);
        assert!(astra_out.get("temperature").is_none());
        assert!(astra_out.get("top_p").is_none());
        // gpt-6.3-astra 带工具 + 请求档位保留,缺省/关闭落 low。
        let tool = json!([{"type": "function", "name": "dummy", "parameters": {"type": "object"}}]);
        let astra_tools = json!({"model": "gpt-6.3-astra", "input": "hi", "tools": tool,
                                 "reasoning": {"effort": "high"}});
        assert_eq!(responses_to_chat(&astra_tools)["reasoning_effort"], "high");
        let astra_none = json!({"model": "gpt-6.3-astra", "input": "hi", "tools": tool,
                                "reasoning": {"effort": "none"}});
        assert_eq!(responses_to_chat(&astra_none)["reasoning_effort"], "low");
    }

    #[test]
    fn strip_effort_retry_skipped_for_exclusive_tools() {
        // 互斥族带 tools:剥掉 reasoning_effort 正好落回 400 形状,不该再白跑一次上游。
        let bad = json!({"model": "gpt-6-luna", "tools": [{"type": "function", "function": {"name": "d"}}], "reasoning_effort": "none", "messages": []});
        assert!(strip_effort_param(&bad, true).is_none());
        // 其它模型维持原行为:能剥就剥一次。
        let ok = json!({"model": "gpt-5.6-luna", "tools": [{"type": "function", "function": {"name": "d"}}], "reasoning_effort": "max", "messages": []});
        assert!(strip_effort_param(&ok, true).is_some());
        assert!(strip_effort_param(&ok, true).unwrap().get("reasoning_effort").is_none());
    }

    #[test]
    fn gpt6_chat_route_drops_sampling_params_and_json_schema() {
        // 上游 2026-09-29 说明:gpt-6 族在 chat 路由上不支持 temperature / top_p,
        // 也不支持 json_schema 强制结构化输出 → 转换路径必须剥掉(否则 400)。
        let body = json!({
            "model": "gpt-6-luna",
            "input": "hi",
            "temperature": 0.7,
            "top_p": 0.9,
            "max_output_tokens": 1000,
            "stream": true,
            "parallel_tool_calls": true,
            "text": {"format": {"type": "json_schema", "name": "out", "strict": true, "schema": {"type": "object"}}}
        });
        let chat = responses_to_chat(&body);
        assert!(chat.get("temperature").is_none(), "temperature 应被剥离");
        assert!(chat.get("top_p").is_none(), "top_p 应被剥离");
        // json_schema 不能剥:该族在 chat 路由上接受并约束输出(2026-09-29 活网关实测),
        // 「不支持」只对 Responses 路由成立,而转换路径打到的是 chat
        assert_eq!(chat["response_format"]["type"], "json_schema");
        assert_eq!(chat["response_format"]["json_schema"]["name"], "out");
        // 无关参数照常透传;token 上限仍走该族唯一接受的字段
        assert_eq!(chat["stream"], true);
        assert_eq!(chat["parallel_tool_calls"], true);
        assert_eq!(chat["max_completion_tokens"], 1000);
        assert!(chat.get("max_tokens").is_none());

        // json_object 不在该限制内:该族照常带
        let json_object = json!({
            "model": "gpt-6-luna",
            "input": "hi",
            "text": {"format": {"type": "json_object"}}
        });
        assert_eq!(responses_to_chat(&json_object)["response_format"]["type"], "json_object");

        // 规则不外溢:其它模型(含同网关的 gpt-5.6 族)保持透传 + 映射
        let other = json!({
            "model": "gpt-5.6-luna",
            "input": "hi",
            "temperature": 0.7,
            "top_p": 0.9,
            "text": {"format": {"type": "json_schema", "name": "out", "schema": {"type": "object"}}}
        });
        let other_chat = responses_to_chat(&other);
        assert_eq!(other_chat["temperature"], 0.7);
        assert_eq!(other_chat["top_p"], 0.9);
        assert_eq!(other_chat["response_format"]["type"], "json_schema");
    }

    /// 把 SSE 文本解析成事件 JSON 列表(serde_json::Value 键按字典序序列化,
    /// 故不用脆弱的键序字符串断言)。
    fn parse_sse_events(text: &str) -> Vec<Value> {
        text.lines()
            .filter_map(|l| l.strip_prefix("data: "))
            .filter_map(|d| serde_json::from_str::<Value>(d).ok())
            .collect()
    }

    #[test]
    fn structured_output_format_maps_to_chat() {
        // Codex 的 text.format:扁平 json_schema(name 可缺省)
        let body = json!({
            "model": "gpt-5.6-luna",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "x"}]}],
            "text": {"format": {"type": "json_schema", "name": "out", "strict": true, "schema": {"type": "object"}}}
        });
        let chat = responses_to_chat(&body);
        assert_eq!(chat["response_format"]["type"], "json_schema");
        assert_eq!(chat["response_format"]["json_schema"]["name"], "out");
        assert_eq!(chat["response_format"]["json_schema"]["strict"], true);
        assert_eq!(chat["response_format"]["json_schema"]["schema"]["type"], "object");
        // name 缺失 → 补默认(chat 校验 name 非空)
        let unnamed = json!({
            "model": "gpt-5.6-luna",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "x"}]}],
            "text": {"format": {"type": "json_schema", "schema": {"type": "object"}}}
        });
        assert_eq!(
            responses_to_chat(&unnamed)["response_format"]["json_schema"]["name"],
            "final_output"
        );
        // 嵌套形(chat 回显)也接受
        let nested = json!({
            "model": "m",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "x"}]}],
            "response_format": {"type": "json_schema", "json_schema": {"name": "n", "schema": {"type": "object"}}}
        });
        assert_eq!(responses_to_chat(&nested)["response_format"]["json_schema"]["name"], "n");
        // json_object 两边同构,原样带
        let jo = json!({"model": "m", "response_format": {"type": "json_object"}});
        assert_eq!(responses_to_chat(&jo)["response_format"]["type"], "json_object");
        // 缺 schema / 未知类型 → 不映射(不发畸形参数给上游)
        let no_schema = json!({"model": "m", "text": {"format": {"type": "json_schema"}}});
        assert!(responses_to_chat(&no_schema).get("response_format").is_none());
        let unknown = json!({"model": "m", "text": {"format": {"type": "future_thing"}}});
        assert!(responses_to_chat(&unknown).get("response_format").is_none());
    }

    #[tokio::test]
    async fn reasoning_stream_emits_summary_events_before_message() {
        let chunks: Vec<Result<Bytes, reqwest::Error>> = vec![
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"think \"},\"finish_reason\":null}]}\n\n")),
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"hard\"},\"finish_reason\":null}]}\n\n")),
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{\"content\":\"answer\"},\"finish_reason\":null}]}\n\n")),
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")),
            Ok(Bytes::from("data: [DONE]\n\n")),
        ];
        let s = transform_chat_sse(iter(chunks), "deepseek-v4-flash".to_string());
        let out = futures_util::StreamExt::collect::<Vec<_>>(Box::pin(s)).await;
        let text = out
            .into_iter()
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .collect::<Vec<_>>()
            .join("");
        let evs = parse_sse_events(&text);
        let kinds: Vec<&str> = evs.iter().filter_map(|e| e["type"].as_str()).collect();
        for want in [
            "response.reasoning_summary_part.added",
            "response.reasoning_summary_text.delta",
            "response.reasoning_summary_text.done",
            "response.reasoning_summary_part.done",
        ] {
            assert!(kinds.contains(&want), "missing {want}: {kinds:?}");
        }
        // added 时 summary 必须是空数组(Codex 拿不到该键会丢整个 item)
        let rs_added = evs
            .iter()
            .find(|e| e["type"] == "response.output_item.added" && e["item"]["type"] == "reasoning")
            .unwrap();
        assert_eq!(rs_added["item"]["summary"].as_array().unwrap().len(), 0);
        assert_eq!(rs_added["output_index"], 0);
        // summary_index 必带(Codex 无该键时静默丢弃 delta)
        let delta = evs
            .iter()
            .find(|e| e["type"] == "response.reasoning_summary_text.delta")
            .unwrap();
        assert_eq!(delta["summary_index"], 0);
        assert_eq!(delta["delta"], "think ");
        // reasoning 先关后开 message
        let rs_done = evs
            .iter()
            .position(|e| e["type"] == "response.reasoning_summary_text.done")
            .unwrap();
        let msg_added = evs
            .iter()
            .position(|e| e["type"] == "response.output_item.added" && e["item"]["type"] == "message")
            .unwrap();
        assert!(rs_done < msg_added, "reasoning 必须先于 message 收尾");
        // 终态:reasoning item 聚合完整且在首位
        let completed = evs.iter().find(|e| e["type"] == "response.completed").unwrap();
        assert_eq!(completed["response"]["output"][0]["type"], "reasoning");
        assert_eq!(completed["response"]["output"][0]["summary"][0]["text"], "think hard");
        assert_eq!(completed["response"]["output"][1]["type"], "message");
    }

    #[tokio::test]
    async fn truncated_stream_emits_response_incomplete() {
        let chunks: Vec<Result<Bytes, reqwest::Error>> = vec![
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{\"content\":\"trunc\"},\"finish_reason\":null}]}\n\n")),
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}\n\n")),
            Ok(Bytes::from("data: [DONE]\n\n")),
        ];
        let s = transform_chat_sse(iter(chunks), "gpt-5.6-luna".to_string());
        let out = futures_util::StreamExt::collect::<Vec<_>>(Box::pin(s)).await;
        let text = out
            .into_iter()
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .collect::<Vec<_>>()
            .join("");
        let evs = parse_sse_events(&text);
        let inc = evs.iter().find(|e| e["type"] == "response.incomplete").unwrap();
        assert_eq!(inc["response"]["status"], "incomplete");
        assert_eq!(inc["response"]["incomplete_details"]["reason"], "max_output_tokens");
        assert!(evs.iter().all(|e| e["type"] != "response.completed"));
    }

    #[test]
    fn nonstream_truncation_reports_incomplete_details() {
        let chat = json!({
            "choices": [{"message": {"role": "assistant", "content": "x"}, "finish_reason": "length"}]
        });
        let r = chat_to_responses_json(&chat, "gpt-5.6-luna");
        assert_eq!(r["status"], "incomplete");
        assert_eq!(r["incomplete_details"]["reason"], "max_output_tokens");
    }

    #[test]
    fn nonstream_reasoning_content_becomes_item() {
        let chat = json!({
            "choices": [{"message": {"role": "assistant", "content": "ans", "reasoning_content": "because"}, "finish_reason": "stop"}]
        });
        let r = chat_to_responses_json(&chat, "deepseek-v4-flash");
        assert_eq!(r["output"][0]["type"], "reasoning");
        assert_eq!(r["output"][0]["summary"][0]["text"], "because");
        assert_eq!(r["output"][1]["type"], "message");
    }

    #[test]
    fn tool_choice_forms_normalize_for_chat() {
        let chat = |v: Value| responses_to_chat(&json!({
            "model": "m",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "x"}]}],
            "tool_choice": v
        }))["tool_choice"]
            .clone();
        assert_eq!(chat(json!("auto")), "auto");
        // 对象形 none 不得降级为 auto(那会重新打开被禁用的工具)
        assert_eq!(chat(json!({"type": "none"})), "none");
        assert_eq!(chat(json!({"type": "required"})), "required");
        assert_eq!(chat(json!({"type": "tool"})), "required");
        assert_eq!(chat(json!({"type": "any"})), "required");
        // Responses 扁平形 → chat 嵌套形
        assert_eq!(
            chat(json!({"type": "function", "name": "f"})),
            json!({"type": "function", "function": {"name": "f"}})
        );
        assert_eq!(
            chat(json!({"type": "function", "function": {"name": "g"}})),
            json!({"type": "function", "function": {"name": "g"}})
        );
        // function 无名 → required;未知字符串 → auto
        assert_eq!(chat(json!({"type": "function"})), "required");
        assert_eq!(chat(json!("whatever")), "auto");
    }

    #[test]
    fn tool_parameters_gain_object_type() {
        let body = json!({
            "model": "m",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "x"}]}],
            "tools": [
                {"type": "function", "name": "no_params"},
                {"type": "function", "name": "loose", "parameters": {"properties": {"a": {"type": "string"}}}},
                {"type": "function", "name": "typed", "parameters": {"type": "object", "properties": {}}}
            ]
        });
        let tools = responses_to_chat(&body)["tools"].clone();
        assert_eq!(tools[0]["function"]["parameters"], json!({"type": "object"}));
        assert_eq!(tools[1]["function"]["parameters"]["type"], "object");
        assert!(tools[1]["function"]["parameters"]["properties"]["a"].is_object());
        assert_eq!(tools[2]["function"]["parameters"]["properties"], json!({}));
    }

    #[test]
    fn string_input_and_prompt_fallback() {
        // input 为纯字符串 → 单轮 user 消息
        let s = responses_to_chat(&json!({"model": "m", "input": "hello"}));
        let msgs = s["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0]["role"], "user");
        assert_eq!(msgs[0]["content"], "hello");
        // input 缺省时回退旧 prompt 字段
        let p = responses_to_chat(&json!({"model": "m", "prompt": "legacy"}));
        assert_eq!(p["messages"][0]["content"], "legacy");
    }

    #[test]
    fn instructions_dedup_only_on_identical_system_message() {
        // 同文 system 消息已在输入里 → 不重复前置
        let dup = responses_to_chat(&json!({
            "model": "m",
            "instructions": "be terse",
            "input": [
                {"type": "message", "role": "system", "content": [{"type": "input_text", "text": "be terse"}]},
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]}
            ]
        }));
        let msgs = dup["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0]["role"], "system");
        // 不同文的 system 消息存在时,instructions 仍然前置(不能整个丢系统提示)
        let other = responses_to_chat(&json!({
            "model": "m",
            "instructions": "base prompt",
            "input": [
                {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "extra rules"}]},
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]}
            ]
        }));
        let msgs = other["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[0]["content"], "base prompt");
        assert_eq!(msgs[1]["role"], "system"); // developer 归一
    }

    #[test]
    fn tool_output_parts_convert_to_chat_parts() {
        let body = json!({
            "model": "m",
            "input": [
                {"type": "function_call", "call_id": "c1", "name": "f", "arguments": "{}"},
                {"type": "function_call_output", "call_id": "c1", "output": [
                    {"type": "output_text", "text": "{\"ok\":"},
                    {"type": "output_text", "text": "true}"},
                    {"type": "input_image", "image_url": "data:image/png;base64,AAA"}
                ]}
            ]
        });
        let chat = responses_to_chat(&body);
        let content = &chat["messages"][1]["content"];
        assert_eq!(content[0], json!({"type": "text", "text": "{\"ok\":"}));
        assert_eq!(content[1], json!({"type": "text", "text": "true}"}));
        assert_eq!(content[2]["type"], "image_url");
        assert_eq!(content[2]["image_url"]["url"], "data:image/png;base64,AAA");
    }

    #[test]
    fn parallel_tool_calls_and_user_forwarded() {
        let chat = responses_to_chat(&json!({
            "model": "m",
            "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "x"}]}],
            "parallel_tool_calls": false,
            "user": "u-1"
        }));
        assert_eq!(chat["parallel_tool_calls"], false);
        assert_eq!(chat["user"], "u-1");
    }

    #[tokio::test]
    async fn refusal_streams_as_text_and_finishes_incomplete() {
        let chunks: Vec<Result<Bytes, reqwest::Error>> = vec![
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{\"refusal\":\"I can't\"},\"finish_reason\":null}]}\n\n")),
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"refusal\"}]}\n\n")),
            Ok(Bytes::from("data: [DONE]\n\n")),
        ];
        let s = transform_chat_sse(iter(chunks), "gpt-5.6-luna".to_string());
        let out = futures_util::StreamExt::collect::<Vec<_>>(Box::pin(s)).await;
        let text = out
            .into_iter()
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .collect::<Vec<_>>()
            .join("");
        let evs = parse_sse_events(&text);
        // 拒答以 output_text.delta 流给 Codex(无 refusal part:Codex 无该变体)
        let delta = evs
            .iter()
            .find(|e| e["type"] == "response.output_text.delta")
            .unwrap();
        assert_eq!(delta["delta"], "I can't");
        let inc = evs.iter().find(|e| e["type"] == "response.incomplete").unwrap();
        assert_eq!(inc["response"]["status"], "incomplete");
        assert!(inc["response"].get("incomplete_details").is_none());
        assert_eq!(inc["response"]["output"][0]["content"][0]["text"], "I can't");
        assert!(evs.iter().all(|e| e["type"] != "response.completed"));
    }

    #[test]
    fn nonstream_refusal_merges_into_text() {
        let chat = json!({
            "choices": [{"message": {"role": "assistant", "content": null, "refusal": "policy"}, "finish_reason": "refusal"}]
        });
        let r = chat_to_responses_json(&chat, "gpt-5.6-luna");
        assert_eq!(r["status"], "incomplete");
        assert_eq!(r["output"][0]["content"][0]["type"], "output_text");
        assert_eq!(r["output"][0]["content"][0]["text"], "policy");
    }

    #[tokio::test]
    async fn output_indices_align_after_text_then_tool() {
        // 先文本后工具:文本 item 占 0,function_call 必须是 1,added 与 done 一致
        let chunks: Vec<Result<Bytes, reqwest::Error>> = vec![
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{\"content\":\"Hi\"},\"finish_reason\":null}]}\n\n")),
            Ok(Bytes::from("data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c0\",\"type\":\"function\",\"function\":{\"name\":\"exec\",\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n")),
            Ok(Bytes::from("data: [DONE]\n\n")),
        ];
        let s = transform_chat_sse(iter(chunks), "gpt-5.6-sol".to_string());
        let out = futures_util::StreamExt::collect::<Vec<_>>(Box::pin(s)).await;
        let text = out
            .into_iter()
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .collect::<Vec<_>>()
            .join("");
        let evs = parse_sse_events(&text);
        let idx = |ev_type: &str, item_type: &str|
            evs.iter()
                .find(|e| e["type"] == ev_type && e["item"]["type"] == item_type)
                .unwrap()["output_index"]
                .clone();
        assert_eq!(idx("response.output_item.added", "message"), 0);
        assert_eq!(idx("response.output_item.added", "function_call"), 1);
        assert_eq!(idx("response.output_item.done", "function_call"), 1);
        let completed = evs.iter().find(|e| e["type"] == "response.completed").unwrap();
        assert_eq!(completed["response"]["output"][0]["type"], "message");
        assert_eq!(completed["response"]["output"][1]["type"], "function_call");
    }

    #[test]
    fn empty_text_parts_keep_their_text_field() {
        // 2026-12-22 实测:空 input_text part 若序列化成 {"type":"text"}(丢 text 字段),
        // 网关 provider 会 HTTP 422 "missing field `text`"。Codex 会把 hook 的空
        // additionalContext 变成只有 input_text "" 的 developer 消息(2026-12-25 复核)。
        let body = json!({
            "model": "deepseek-v4.1-flash",
            "input": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]},
                {"type": "message", "role": "developer", "content": [
                    {"type": "input_text", "text": ""},
                    {"type": "input_text", "text": "note"}
                ]},
                {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": ""}]}
            ]
        });
        let chat = responses_to_chat(&body);
        let msgs = chat["messages"].as_array().unwrap();
        assert_eq!(msgs[1]["role"], "system");
        let parts = msgs[1]["content"].as_array().unwrap();
        assert_eq!(parts[0], json!({"type": "text", "text": ""}), "空 text part 不得丢 text 字段");
        assert_eq!(parts[1], json!({"type": "text", "text": "note"}));
        // 单 part 的空消息折叠成空字符串;上游实测接受(2026-12-25 直连网关 chat 200)。
        assert_eq!(msgs[2], json!({"role": "system", "content": ""}));
    }

    #[test]
    fn interleaved_message_between_tool_calls_and_outputs_is_reordered() {
        // Codex 在回合中改 goal 时会把 user/developer 消息塞进 function_call 与
        // function_call_output 之间(2026-12-15 实测)。chat 要求 tool 消息紧跟
        // assistant tool_calls,否则上游 400;客户端每轮重放同一历史 → 线程永久失败。
        let body = json!({
            "model": "deepseek-v4.1-flash",
            "input": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "run two commands"}]},
                {"type": "function_call", "call_id": "call_1", "name": "exec_command", "arguments": "{\"cmd\":\"a\"}"},
                {"type": "function_call", "call_id": "call_2", "name": "exec_command", "arguments": "{\"cmd\":\"b\"}"},
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "goal edited"}]},
                {"type": "function_call_output", "call_id": "call_1", "output": "out-a"},
                {"type": "function_call_output", "call_id": "call_2", "output": "out-b"},
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "goal context"}]},
                {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "<command_sessions>running 1</command_sessions>"}]}
            ]
        });
        let chat = responses_to_chat(&body);
        let msgs = chat["messages"].as_array().unwrap();
        let roles: Vec<&str> = msgs.iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, vec!["user", "assistant", "tool", "tool", "user", "user", "system"]);
        let calls = msgs[1]["tool_calls"].as_array().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0]["id"], "call_1");
        assert_eq!(calls[1]["id"], "call_2");
        assert_eq!(msgs[2]["tool_call_id"], "call_1");
        assert_eq!(msgs[2]["content"], "out-a");
        assert_eq!(msgs[3]["tool_call_id"], "call_2");
        assert_eq!(msgs[3]["content"], "out-b");
        assert_eq!(msgs[4]["content"], "goal edited");
        assert_eq!(msgs[5]["content"], "goal context");
        assert_eq!(msgs[6]["content"], "<command_sessions>running 1</command_sessions>");
    }

    #[test]
    fn interleaved_incomplete_tool_block_left_untouched() {
        // 调用凑不齐(缺输出)的块重排也修不好:不得动顺序,更不得丢消息。
        let body = json!({
            "model": "m",
            "input": [
                {"type": "message", "role": "user", "content": "run"},
                {"type": "function_call", "call_id": "call_1", "name": "exec_command", "arguments": "{\"cmd\":\"a\"}"},
                {"type": "message", "role": "user", "content": "mid"}
            ]
        });
        let chat = responses_to_chat(&body);
        let msgs = chat["messages"].as_array().unwrap();
        let roles: Vec<&str> = msgs.iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, vec!["user", "assistant", "user"]);
    }

    #[test]
    fn empty_or_missing_function_call_arguments_become_empty_object() {
        // 回放的 function_call 可能带 arguments: ""(Codex 对没拿到参数的工具调用如此落盘,
        // 2026-12-25 实测)、null、空白或干脆没有该键;chat 线上一律给 "{}"。
        let body = json!({
            "model": "deepseek-v4.1-flash",
            "input": [
                {"type": "message", "role": "user", "content": "hi"},
                {"type": "function_call", "call_id": "c_empty", "name": "heartbeat", "arguments": ""},
                {"type": "function_call", "call_id": "c_missing", "name": "heartbeat"},
                {"type": "function_call", "call_id": "c_blank", "name": "heartbeat", "arguments": "   "},
                {"type": "function_call", "call_id": "c_null", "name": "heartbeat", "arguments": null},
                {"type": "function_call", "call_id": "c_ok", "name": "get_weather", "arguments": "{\"city\":\"SF\"}"},
                {"type": "function_call_output", "call_id": "c_empty", "output": "unsupported call: heartbeat"},
                {"type": "function_call_output", "call_id": "c_missing", "output": "unsupported call: heartbeat"},
                {"type": "function_call_output", "call_id": "c_blank", "output": "unsupported call: heartbeat"},
                {"type": "function_call_output", "call_id": "c_null", "output": "unsupported call: heartbeat"},
                {"type": "function_call_output", "call_id": "c_ok", "output": "{}"}
            ]
        });
        let chat = responses_to_chat(&body);
        let msgs = chat["messages"].as_array().unwrap();
        let calls = msgs[1]["tool_calls"].as_array().unwrap();
        assert_eq!(calls.len(), 5);
        for i in 0..4 {
            assert_eq!(calls[i]["function"]["arguments"], "{}", "call {i} 应归一为 {{}}");
        }
        assert_eq!(calls[4]["function"]["arguments"], "{\"city\":\"SF\"}");
    }

    #[test]
    fn provider_returned_422_is_not_channel_rotation() {
        // 422 是 provider 的请求体校验拒绝(如缺 `arguments` 字段,2026-12-25 实测):
        // 同一请求体必然复现,不是渠道轮换,不得把模型标成不可用(同 synapse v0.7.2)。
        let frame = b"data: {\"error\": {\"message\": \"Provider returned 422\", \"type\": \"api_error\", \"http_status\": 422}}\n\n";
        assert!(!is_transient_stream_error(frame));
        let body = r#"{"error": {"message": "Provider returned 422", "type": "api_error", "http_status": 422}}"#;
        assert!(!is_transient_upstream_error(StatusCode::BAD_REQUEST, body.as_bytes()));
        // 400 与 5xx 仍是渠道轮换形状(整句锚定不变)。
        assert!(is_transient_stream_error(b"data: {\"error\":{\"message\":\"Provider returned 400\"}}\n\n"));
        assert!(is_transient_stream_error(b"data: {\"error\":{\"message\":\"Provider returned 503\"}}\n\n"));
    }

    #[test]
    fn in_band_rejection_status_maps_like_synapse() {
        let cases = [
            (json!({"type": "api_error", "message": "Provider returned 422", "http_status": 422}), 400u16),
            (json!({"type": "forbidden", "message": "Monthly quota exceeded"}), 429),
            (json!({"type": "api_error", "message": "Too many requests in recent 10 seconds"}), 429),
            (json!({"type": "forbidden", "message": "Model access denied"}), 403),
            (json!({"type": "api_error", "message": "Provider returned 500"}), 502),
            (json!({"type": "api_error", "message": "channel went away"}), 502),
        ];
        for (err, want) in cases {
            assert_eq!(in_band_rejection_status(&err), want, "{err}");
        }
        assert!(is_provider_validation_frame(&json!({"message": "Provider returned 422"})));
        assert!(is_provider_validation_frame(&json!({"message": "x", "http_status": 422})));
        assert!(!is_provider_validation_frame(&json!({"message": "Provider returned 400"})));
        // 422 与额度/权限帧都不是渠道轮换帧(不得触发失败记账)。
        assert!(!is_transient_error_object(&json!({"message": "Provider returned 422", "http_status": 422})));
        assert!(!is_transient_error_object(&json!({"type": "forbidden", "message": "Model access denied"})));
        assert!(is_transient_error_object(&json!({"message": "Provider returned 400", "http_status": 400})));
    }

    #[tokio::test]
    async fn stream_in_band_provider_validation_relays_detail() {
        // 流式首帧是 "Provider returned 422"、非流式才带 provider 原文(FastAPI detail 形):
        // 代理应以 400 回给 Codex,并附上 provider 的真实 message(同 synapse v0.7.3)。
        use std::sync::atomic::{AtomicUsize, Ordering};
        let calls = std::sync::Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let upstream = Router::new().route(
            "/api/v1/chat/completions",
            post(move |Json(body): Json<Value>| {
                let counter = counter.clone();
                async move {
                    counter.fetch_add(1, Ordering::SeqCst);
                    if body.get("stream").and_then(|v| v.as_bool()).unwrap_or(false) {
                        return Response::builder()
                            .status(StatusCode::OK)
                            .header(header::CONTENT_TYPE, "text/event-stream")
                            .body(Body::from(
                                "data: {\"error\":{\"message\":\"Provider returned 422\",\"type\":\"api_error\",\"http_status\":422}}\n\n",
                            ))
                            .unwrap();
                    }
                    (
                        StatusCode::UNPROCESSABLE_ENTITY,
                        Json(json!({"detail": {
                            "message": "Failed to deserialize the JSON body into the target type: messages[2]: missing field `arguments`",
                            "type": "invalid_request_error",
                            "code": "invalid_request_error"
                        }})),
                    )
                        .into_response()
                }
            }),
        );
        let proxy = spawn_proxy(spawn_upstream(upstream).await).await;
        let resp = reqwest::Client::new()
            .post(format!("{proxy}/responses"))
            .json(&json!({"model": "deepseek-v4.1-flash", "input": "hi", "stream": true}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "provider 校验拒绝应按 400 回给客户端");
        let text = resp.text().await.unwrap();
        assert!(text.contains("missing field `arguments`"), "provider 原文必须透传: {text}");
        assert!(text.contains("invalid_request_error"), "type 应取 FastAPI detail.type: {text}");
        assert_eq!(calls.load(Ordering::SeqCst), 2, "一次流式 + 一次非流式重放");
    }

    #[tokio::test]
    async fn stream_in_band_provider_validation_replay_success_serves_completion() {
        // 流式路径给了 422 帧,但同一请求体走非流式反而成功:直接把重放的 completion
        // 合成为流式响应返回,而不是让一个本来能成的回合失败(同 synapse v0.7.3)。
        let upstream = Router::new().route(
            "/api/v1/chat/completions",
            post(|Json(body): Json<Value>| async move {
                if body.get("stream").and_then(|v| v.as_bool()).unwrap_or(false) {
                    return Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, "text/event-stream")
                        .body(Body::from(
                            "data: {\"error\":{\"message\":\"Provider returned 422\",\"type\":\"api_error\",\"http_status\":422}}\n\n",
                        ))
                        .unwrap();
                }
                (StatusCode::OK, Json(chat_ok_body())).into_response()
            }),
        );
        let proxy = spawn_proxy(spawn_upstream(upstream).await).await;
        let resp = reqwest::Client::new()
            .post(format!("{proxy}/responses"))
            .json(&json!({"model": "deepseek-v4.1-flash", "input": "hi", "stream": true}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "重放成功时应直接给流式 completion");
        let text = resp.text().await.unwrap();
        assert!(text.contains("event: response.completed"), "应有终局事件: {text}");
        assert!(text.contains("\"delta\":\"ok\""), "应带回重放的正文: {text}");
    }

    #[tokio::test]
    async fn stream_in_band_forbidden_is_relayed_as_http_status() {
        // 网关权限拒绝:200 + 首帧 {"error":{"type":"forbidden",...}} → HTTP 403
        // (同 synapse inBandRejectionStatus),不再只是流里一个 failed 事件。
        let upstream = Router::new().route(
            "/api/v1/chat/completions",
            post(|| async {
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "text/event-stream")
                    .body(Body::from(
                        "data: {\"error\":{\"message\":\"Model access denied\",\"type\":\"forbidden\"}}\n\n",
                    ))
                    .unwrap()
            }),
        );
        let proxy = spawn_proxy(spawn_upstream(upstream).await).await;
        let resp = reqwest::Client::new()
            .post(format!("{proxy}/responses"))
            .json(&json!({"model": "deepseek-v4.1-flash", "input": "hi", "stream": true}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let text = resp.text().await.unwrap();
        let v: Value = serde_json::from_str(&text).expect("403 应是 JSON 错误体");
        assert_eq!(v["error"]["message"], "Model access denied");
        assert_eq!(v["error"]["code"], "403");
        assert_eq!(v["error"]["type"], "invalid_request_error");
    }

    #[tokio::test]
    async fn stream_normal_first_frame_is_passed_through_after_peek() {
        // 预嗅读走的首帧必须原样接回流里:正常流照常产出 delta 与 response.completed。
        let upstream = Router::new().route(
            "/api/v1/chat/completions",
            post(|| async {
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "text/event-stream")
                    .body(Body::from(
                        "data: {\"id\":\"chatcmpl-x\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hel\"},\"finish_reason\":null}]}\n\n\
                         data: {\"id\":\"chatcmpl-x\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"lo\"},\"finish_reason\":\"stop\"}]}\n\n\
                         data: [DONE]\n\n",
                    ))
                    .unwrap()
            }),
        );
        let proxy = spawn_proxy(spawn_upstream(upstream).await).await;
        let resp = reqwest::Client::new()
            .post(format!("{proxy}/responses"))
            .json(&json!({"model": "deepseek-v4.1-flash", "input": "hi", "stream": true}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let text = resp.text().await.unwrap();
        assert!(text.contains("response.created"), "{text}");
        assert!(text.contains("\"delta\":\"Hel\""), "首帧正文丢失: {text}");
        assert!(text.contains("\"delta\":\"lo\""), "{text}");
        assert!(text.contains("event: response.completed"), "{text}");
    }

    #[tokio::test]
    async fn nonstream_convert_error_is_reshaped_with_clean_message() {
        // 转换路径的非流式错误:FastAPI {"detail":{message,type,code}} 抽成 Responses 形状的
        // 干净错误体(同 synapse forwardUpstreamError),状态码保留。
        let upstream = Router::new().route(
            "/api/v1/chat/completions",
            post(|| async {
                (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    Json(json!({"detail": {
                        "message": "Failed to deserialize the JSON body into the target type: messages[2]: missing field `arguments`",
                        "type": "invalid_request_error",
                        "code": "invalid_request_error"
                    }})),
                )
                    .into_response()
            }),
        );
        let proxy = spawn_proxy(spawn_upstream(upstream).await).await;
        let resp = reqwest::Client::new()
            .post(format!("{proxy}/responses"))
            .json(&json!({"model": "deepseek-v4.1-flash", "input": "hi"}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let text = resp.text().await.unwrap();
        assert!(text.contains("missing field `arguments`"), "{text}");
        assert!(text.contains("\"type\":\"invalid_request_error\""), "{text}");
        assert!(!text.contains("\"detail\""), "不应把 FastAPI 原始信封原样塞给客户端: {text}");
    }
}
