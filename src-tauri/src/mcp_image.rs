// 内置文生图 MCP 服务(stdio)。
//
// 由 app 可执行文件以 `--mcp-image` 启动,不依赖 Node.js / npm / npx:
// 实现 MCP 的 initialize / tools/list / tools/call,暴露 generate_image,
// 转发到网关的 {base}/images/generations(OpenAI Images 兼容接口;本网关当前模型 openai/gpt-image-2)。
// 凭据与端点由写入各 Agent MCP 配置的 env 传入:AXON_IMAGE_API_KEY / AXON_IMAGE_API_BASE_URL。

use base64::Engine as _;
use serde::Serialize;
use serde_json::{json, Value};
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

const SERVER_NAME: &str = "axon-image";
const SERVER_INSTRUCTIONS: &str = "Use generate_image to create an image from a text prompt through the configured image model. The tool saves the generated image to a local file and returns its path so it can be opened or referenced.";
const DEFAULT_API_BASE_URL: &str = "https://api.openai.com/v1";
const DEFAULT_MODEL: &str = "openai/gpt-image-2";
const MAX_PROMPT_CHARS: usize = 32_000;
const DEFAULT_TIMEOUT_MS: usize = 300_000;
const MAX_SIZE_SIDE: u32 = 3840;
const MIN_PIXELS: u64 = 655_360;
const MAX_PIXELS: u64 = 8_294_400;

// ---------------------------------------------------------------------------
// 配置(环境变量)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Config {
    api_key: Option<String>,
    api_base_url: String,
    model: String,
    output_dir: Option<PathBuf>,
    timeout: Duration,
    user_agent: String,
}

impl Config {
    fn from_env() -> Result<Self, String> {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let api_base_url = parse_http_base_url(
            get("AXON_IMAGE_API_BASE_URL").as_deref(),
            DEFAULT_API_BASE_URL,
            "AXON_IMAGE_API_BASE_URL",
        )?;
        let timeout_ms = positive_int(
            get("AXON_IMAGE_TIMEOUT_MS").as_deref(),
            DEFAULT_TIMEOUT_MS,
            1_000,
            600_000,
            "AXON_IMAGE_TIMEOUT_MS",
        )?;
        Ok(Self {
            api_key: non_empty(get("AXON_IMAGE_API_KEY").as_deref()),
            api_base_url,
            model: non_empty(get("AXON_IMAGE_MODEL").as_deref())
                .unwrap_or_else(|| DEFAULT_MODEL.to_string()),
            output_dir: non_empty(get("AXON_IMAGE_OUTPUT_DIR").as_deref())
                .map(|s| expand_tilde(&s)),
            timeout: Duration::from_millis(timeout_ms as u64),
            user_agent: non_empty(get("AXON_IMAGE_USER_AGENT").as_deref())
                .unwrap_or_else(|| "axon-llm-dispenser-mcp-image".to_string()),
        })
    }
}

fn non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

fn positive_int(
    raw: Option<&str>,
    fallback: usize,
    min: usize,
    max: usize,
    name: &str,
) -> Result<usize, String> {
    let Some(v) = non_empty(raw) else {
        return Ok(fallback);
    };
    if !v.chars().all(|c| c.is_ascii_digit()) {
        return Err(format!("{name} must be an integer from {min} to {max}"));
    }
    match v.parse::<usize>() {
        Ok(n) if n >= min && n <= max => Ok(n),
        _ => Err(format!("{name} must be an integer from {min} to {max}")),
    }
}

/// 绝对 http(s) URL,拒绝内嵌凭据(凭据只走 AXON_IMAGE_API_KEY)。
fn is_http_url(s: &str) -> bool {
    let Some(idx) = s.find("://") else {
        return false;
    };
    let scheme = s[..idx].to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return false;
    }
    let rest = &s[idx + 3..];
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    !authority.is_empty() && !authority.contains('@')
}

fn parse_http_base_url(raw: Option<&str>, fallback: &str, name: &str) -> Result<String, String> {
    let Some(value) = non_empty(raw) else {
        return Ok(fallback.to_string());
    };
    if !is_http_url(&value) {
        return Err(format!("{name} must be an absolute http(s) URL"));
    }
    Ok(value.trim_end_matches('/').to_string())
}

fn home_dir() -> Option<String> {
    std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()
        .filter(|s| !s.is_empty())
}

fn expand_tilde(raw: &str) -> PathBuf {
    let s = raw.trim();
    if s == "~" {
        if let Some(home) = home_dir() {
            return PathBuf::from(home);
        }
    }
    if let Some(rest) = s.strip_prefix("~/").or_else(|| s.strip_prefix("~\\")) {
        if let Some(home) = home_dir() {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(s)
}

fn default_output_dir() -> PathBuf {
    if let Some(home) = home_dir() {
        return PathBuf::from(home).join("Pictures").join("axon-images");
    }
    std::env::temp_dir().join("axon-images")
}

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct ToolError {
    code: Option<&'static str>,
    message: String,
}

impl ToolError {
    fn coded(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code: Some(code),
            message: message.into(),
        }
    }

    fn plain(message: impl Into<String>) -> Self {
        Self {
            code: None,
            message: message.into(),
        }
    }

    fn display(&self) -> String {
        match self.code {
            Some(code) => format!("{code}: {}", self.message),
            None => self.message.clone(),
        }
    }
}

fn invalid_response(subject: &str) -> ToolError {
    ToolError::coded(
        "INVALID_RESPONSE",
        format!("{subject} returned an invalid response body"),
    )
}

fn error_detail(body: &str) -> Option<String> {
    if let Ok(parsed) = serde_json::from_str::<Value>(body) {
        if let Some(o) = parsed.as_object() {
            let candidate = o
                .get("error")
                .and_then(|v| v.as_str().or_else(|| v.get("message").and_then(|m| m.as_str())))
                .or_else(|| o.get("detail").and_then(|v| v.as_str()))
                .or_else(|| o.get("message").and_then(|v| v.as_str()));
            if let Some(s) = candidate {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return Some(truncate_chars(trimmed, 500));
                }
            }
        }
    }
    let fallback = body.split_whitespace().collect::<Vec<_>>().join(" ");
    (!fallback.is_empty()).then(|| truncate_chars(&fallback, 500))
}

fn truncate_chars(value: &str, max_chars: usize) -> String {
    let chars: Vec<char> = value.chars().collect();
    if chars.len() <= max_chars {
        value.to_string()
    } else {
        format!("{}…", chars[..max_chars].iter().collect::<String>())
    }
}

// ---------------------------------------------------------------------------
// HTTP 客户端
// ---------------------------------------------------------------------------

struct Client<'a> {
    cfg: &'a Config,
    http: ureq::Agent,
}

impl<'a> Client<'a> {
    fn new(cfg: &'a Config) -> Self {
        let http = ureq::AgentBuilder::new()
            .try_proxy_from_env(false) // 内网网关直连,不走系统代理
            .timeout(cfg.timeout)
            .build();
        Self { cfg, http }
    }

    fn api_key(&self) -> Result<&str, ToolError> {
        match self.cfg.api_key.as_deref() {
            None => Err(ToolError::coded(
                "MISSING_API_KEY",
                "AXON_IMAGE_API_KEY is not configured. Add it to the MCP server environment and restart the server.",
            )),
            Some(key) if !key.chars().all(|c| ('\x21'..='\x7e').contains(&c)) => Err(ToolError::coded(
                "MISSING_API_KEY",
                "AXON_IMAGE_API_KEY contains whitespace, control characters, or non-ASCII text. Set it to the raw API key without quotes or newlines.",
            )),
            Some(key) => Ok(key),
        }
    }

    fn endpoint(&self) -> String {
        format!("{}/images/generations", self.cfg.api_base_url)
    }

    fn post_json(&self, endpoint: &str, body: &Value) -> Result<Value, ToolError> {
        let key = self.api_key()?;
        let resp = self
            .http
            .post(endpoint)
            .set("Authorization", &format!("Bearer {key}"))
            .set("Accept", "application/json")
            .set("User-Agent", &self.cfg.user_agent)
            .send_json(body);
        match resp {
            Ok(r) => {
                let text = r.into_string().map_err(|e| {
                    ToolError::coded(
                        "INVALID_RESPONSE",
                        format!("Failed to read the image generation response body: {e}"),
                    )
                })?;
                serde_json::from_str(&text).map_err(|_| {
                    ToolError::coded(
                        "INVALID_RESPONSE",
                        "image generation returned a response that was not valid JSON",
                    )
                })
            }
            Err(ureq::Error::Status(status, r)) => {
                let text = r.into_string().unwrap_or_default();
                let detail = error_detail(&text);
                let msg = format!(
                    "image generation request failed at {endpoint} with HTTP {status}{}",
                    detail.map(|d| format!(": {d}")).unwrap_or_default()
                );
                Err(ToolError::coded("HTTP_ERROR", msg))
            }
            Err(e) => {
                let text = e.to_string();
                let lower = text.to_lowercase();
                if lower.contains("timed out") || lower.contains("timeout") {
                    return Err(ToolError::coded(
                        "TIMEOUT",
                        format!(
                            "image generation request timed out after {}s",
                            self.cfg.timeout.as_secs()
                        ),
                    ));
                }
                Err(ToolError::coded(
                    "HTTP_ERROR",
                    format!(
                        "image generation request failed at {endpoint}: {}",
                        truncate_chars(&text, 500)
                    ),
                ))
            }
        }
    }

    fn get_bytes(&self, url: &str) -> Result<Vec<u8>, ToolError> {
        let resp = self
            .http
            .get(url)
            .set("User-Agent", &self.cfg.user_agent)
            .call();
        match resp {
            Ok(r) => {
                let mut buf = Vec::new();
                r.into_reader()
                    .read_to_end(&mut buf)
                    .map_err(|e| ToolError::coded("INVALID_RESPONSE", format!("failed to read image from {url}: {e}")))?;
                Ok(buf)
            }
            Err(ureq::Error::Status(status, r)) => {
                let text = r.into_string().unwrap_or_default();
                Err(ToolError::coded(
                    "HTTP_ERROR",
                    format!(
                        "failed to download generated image from {url}: HTTP {status}{}",
                        error_detail(&text).map(|d| format!(": {d}")).unwrap_or_default()
                    ),
                ))
            }
            Err(e) => Err(ToolError::coded(
                "HTTP_ERROR",
                format!("failed to download generated image from {url}: {}", truncate_chars(&e.to_string(), 500)),
            )),
        }
    }
}

// ---------------------------------------------------------------------------
// 参数与生图
// ---------------------------------------------------------------------------

struct GenerateArgs {
    prompt: String,
    size: Option<String>,
    quality: Option<String>,
    model: String,
    output_path: Option<String>,
}

fn validate_size(raw: &str) -> Result<(), ToolError> {
    if raw.eq_ignore_ascii_case("auto") {
        return Ok(());
    }
    let Some((w_str, h_str)) = raw.split_once(['x', 'X']) else {
        return Err(ToolError::plain(format!(
            "size must be 'auto' or WIDTHxHEIGHT (e.g. 1024x1024), got '{raw}'"
        )));
    };
    let (Ok(w), Ok(h)) = (w_str.trim().parse::<u32>(), h_str.trim().parse::<u32>()) else {
        return Err(ToolError::plain(format!(
            "size must be 'auto' or WIDTHxHEIGHT (e.g. 1024x1024), got '{raw}'"
        )));
    };
    if w == 0 || h == 0 {
        return Err(ToolError::plain(format!("invalid size '{raw}': width and height must be positive")));
    }
    if w % 16 != 0 || h % 16 != 0 {
        return Err(ToolError::plain(format!(
            "invalid size '{raw}': width and height must both be multiples of 16"
        )));
    }
    if w > MAX_SIZE_SIDE || h > MAX_SIZE_SIDE {
        return Err(ToolError::plain(format!(
            "invalid size '{raw}': maximum side length is {MAX_SIZE_SIDE}"
        )));
    }
    let (long, short) = (w.max(h), w.min(h));
    if long > short * 3 {
        return Err(ToolError::plain(format!(
            "invalid size '{raw}': aspect ratio must be at most 3:1"
        )));
    }
    let pixels = w as u64 * h as u64;
    if pixels < MIN_PIXELS || pixels > MAX_PIXELS {
        return Err(ToolError::plain(format!(
            "invalid size '{raw}': total pixels must be between {MIN_PIXELS} and {MAX_PIXELS}"
        )));
    }
    Ok(())
}

fn parse_generate_args(args: &Value, cfg: &Config) -> Result<GenerateArgs, ToolError> {
    let o = args
        .as_object()
        .ok_or_else(|| ToolError::plain("arguments must be an object"))?;
    let prompt = o
        .get("prompt")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if prompt.is_empty() {
        return Err(ToolError::plain("prompt must be a non-empty string"));
    }
    if prompt.chars().count() > MAX_PROMPT_CHARS {
        return Err(ToolError::plain(format!(
            "prompt must be at most {MAX_PROMPT_CHARS} characters"
        )));
    }
    let size = match o.get("size") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v
                .as_str()
                .ok_or_else(|| ToolError::plain("size must be a string"))?
                .trim();
            if s.is_empty() {
                None
            } else {
                validate_size(s)?;
                Some(s.to_string())
            }
        }
    };
    let quality = match o.get("quality") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v
                .as_str()
                .ok_or_else(|| ToolError::plain("quality must be a string"))?
                .trim()
                .to_ascii_lowercase();
            if s.is_empty() {
                None
            } else if matches!(s.as_str(), "auto" | "low" | "medium" | "high") {
                Some(s)
            } else {
                return Err(ToolError::plain(
                    "quality must be one of: auto, low, medium, high",
                ));
            }
        }
    };
    let model = match o.get("model") {
        None | Some(Value::Null) => cfg.model.clone(),
        Some(v) => {
            let s = v
                .as_str()
                .ok_or_else(|| ToolError::plain("model must be a string"))?
                .trim();
            if s.is_empty() {
                cfg.model.clone()
            } else {
                s.to_string()
            }
        }
    };
    let output_path = match o.get("output_path") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v
                .as_str()
                .ok_or_else(|| ToolError::plain("output_path must be a string"))?
                .trim();
            if s.is_empty() {
                None
            } else {
                Some(s.to_string())
            }
        }
    };
    Ok(GenerateArgs {
        prompt: prompt.to_string(),
        size,
        quality,
        model,
        output_path,
    })
}

#[derive(Debug, Serialize)]
struct GenerateOutcome {
    path: String,
    bytes: usize,
    format: String,
    size: String,
    quality: String,
    model: String,
}

fn decode_b64_image(raw: &str) -> Result<Vec<u8>, ToolError> {
    let cleaned: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    base64::engine::general_purpose::STANDARD
        .decode(cleaned.as_bytes())
        .map_err(|e| {
            ToolError::coded(
                "INVALID_RESPONSE",
                format!("images response contained invalid base64 data: {e}"),
            )
        })
}

fn sniff_format(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        Some("png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

fn normalize_format(payload: &Value, bytes: &[u8]) -> String {
    if let Some(raw) = payload.get("output_format").and_then(|v| v.as_str()) {
        match raw.trim().to_ascii_lowercase().as_str() {
            "png" => return "png".to_string(),
            "jpeg" | "jpg" => return "jpg".to_string(),
            "webp" => return "webp".to_string(),
            _ => {}
        }
    }
    sniff_format(bytes).unwrap_or("png").to_string()
}

fn default_file_name(ext: &str) -> String {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    format!("axon-image-{stamp}.{ext}")
}

fn unique_file_in_dir(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let stem = Path::new(name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("axon-image");
    let ext = Path::new(name)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("png");
    for i in 2..1000 {
        let p = dir.join(format!("{stem}-{i}.{ext}"));
        if !p.exists() {
            return p;
        }
    }
    first
}

/// 解析保存位置:显式路径(绝对 / 相对 cwd / 以 / 结尾或已存在目录则自动起名)
/// 或默认目录(AXON_IMAGE_OUTPUT_DIR / ~/Pictures/axon-images)。
fn output_file_path(cfg: &Config, explicit: Option<&str>, ext: &str) -> PathBuf {
    if let Some(raw) = explicit {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let mut p = expand_tilde(trimmed);
            if p.is_relative() {
                if let Ok(cwd) = std::env::current_dir() {
                    p = cwd.join(p);
                }
            }
            let looks_dir = trimmed.ends_with('/')
                || trimmed.ends_with('\\')
                || p.is_dir();
            if looks_dir {
                return unique_file_in_dir(&p, &default_file_name(ext));
            }
            if p.extension().is_none() {
                p.set_extension(ext);
            }
            return p;
        }
    }
    let dir = cfg.output_dir.clone().unwrap_or_else(default_output_dir);
    unique_file_in_dir(&dir, &default_file_name(ext))
}

fn save_image_bytes(
    cfg: &Config,
    bytes: &[u8],
    format: &str,
    explicit: Option<&str>,
) -> Result<PathBuf, ToolError> {
    let path = output_file_path(cfg, explicit, format);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| {
                ToolError::plain(format!(
                    "failed to create output directory {}: {e}",
                    parent.display()
                ))
            })?;
        }
    }
    std::fs::write(&path, bytes)
        .map_err(|e| ToolError::plain(format!("failed to write {}: {e}", path.display())))?;
    Ok(path)
}

fn run_generate(client: &Client<'_>, args: &GenerateArgs) -> Result<GenerateOutcome, ToolError> {
    let mut body = json!({ "model": args.model, "prompt": args.prompt });
    if let Some(size) = &args.size {
        body["size"] = json!(size);
    }
    if let Some(quality) = &args.quality {
        body["quality"] = json!(quality);
    }
    let endpoint = client.endpoint();
    let payload = client.post_json(&endpoint, &body)?;

    let data = payload
        .get("data")
        .and_then(|v| v.as_array())
        .ok_or_else(|| invalid_response("images"))?;
    let first = data
        .first()
        .ok_or_else(|| ToolError::coded("INVALID_RESPONSE", "images returned an empty data array"))?;
    let bytes = if let Some(b64) = first.get("b64_json").and_then(|v| v.as_str()) {
        decode_b64_image(b64)?
    } else if let Some(url) = first.get("url").and_then(|v| v.as_str()) {
        client.get_bytes(url)?
    } else {
        return Err(ToolError::coded(
            "INVALID_RESPONSE",
            "images response contained neither b64_json nor url",
        ));
    };
    if bytes.is_empty() {
        return Err(ToolError::coded(
            "INVALID_RESPONSE",
            "images response returned empty image data",
        ));
    }
    let format = normalize_format(&payload, &bytes);
    let path = save_image_bytes(client.cfg, &bytes, &format, args.output_path.as_deref())?;
    let size = payload
        .get("size")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .or_else(|| args.size.clone())
        .unwrap_or_else(|| "auto".to_string());
    let quality = payload
        .get("quality")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .or_else(|| args.quality.clone())
        .unwrap_or_else(|| "auto".to_string());
    Ok(GenerateOutcome {
        path: path.to_string_lossy().to_string(),
        bytes: bytes.len(),
        format,
        size,
        quality,
        model: args.model.clone(),
    })
}

fn format_outcome(o: &GenerateOutcome) -> String {
    format!(
        "Image generated and saved to {}\nModel: {} · Size: {} · Quality: {} · Format: {} · {} bytes",
        o.path, o.model, o.size, o.quality, o.format, o.bytes
    )
}

// ---------------------------------------------------------------------------
// MCP 协议(换行分隔的 JSON-RPC 2.0,stdio)
// ---------------------------------------------------------------------------

fn tools_list() -> Value {
    json!([
        {
            "name": "generate_image",
            "title": "Generate Image",
            "description": "Generate an image from a text prompt using the configured image model (OpenAI Images-compatible endpoint) and save it to a local file. Returns the saved file path. Image generation can take 30-60+ seconds.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "prompt": {
                        "type": "string",
                        "description": "Text description of the image to generate (up to ~32000 characters)."
                    },
                    "size": {
                        "type": "string",
                        "description": "Output size: auto (default), 1024x1024, 1536x1024, 1024x1536, 2048x2048, 2048x1152, 3840x2160, 2160x3840, or a custom WIDTHxHEIGHT (both sides multiples of 16, max side 3840, aspect ratio <= 3:1, total pixels 655360-8294400)."
                    },
                    "quality": {
                        "type": "string",
                        "enum": ["auto", "low", "medium", "high"],
                        "description": "Image quality (default auto)."
                    },
                    "output_path": {
                        "type": "string",
                        "description": "Optional path to save the image (absolute, or relative to the current working directory). Defaults to a timestamped file under AXON_IMAGE_OUTPUT_DIR or ~/Pictures/axon-images."
                    },
                    "model": {
                        "type": "string",
                        "description": "Optional image model override. Defaults to AXON_IMAGE_MODEL or openai/gpt-image-2."
                    }
                },
                "required": ["prompt"]
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "bytes": { "type": "integer" },
                    "format": { "type": "string" },
                    "size": { "type": "string" },
                    "quality": { "type": "string" },
                    "model": { "type": "string" }
                },
                "required": ["path", "bytes", "format", "size", "quality", "model"]
            },
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false,
                "openWorldHint": true
            }
        }
    ])
}

fn error_tool_result(err: &ToolError) -> Value {
    json!({
        "content": [{ "type": "text", "text": err.display() }],
        "isError": true
    })
}

fn call_tool(cfg: &Config, client: &Client<'_>, params: &Value) -> Result<Value, Value> {
    let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    match name {
        "generate_image" => {
            let result = (|| -> Result<Value, ToolError> {
                let parsed = parse_generate_args(&args, cfg)?;
                let outcome = run_generate(client, &parsed)?;
                let text = format_outcome(&outcome);
                let structured = serde_json::to_value(&outcome)
                    .map_err(|e| ToolError::plain(format!("failed to serialize result: {e}")))?;
                Ok(json!({
                    "content": [{ "type": "text", "text": text }],
                    "structuredContent": structured
                }))
            })();
            // 工具执行错误按 MCP 约定放在 result.isError,不是 JSON-RPC error
            Ok(result.unwrap_or_else(|e| error_tool_result(&e)))
        }
        _ => Err(json!({
            "code": -32602,
            "message": format!("Unknown tool: {name}")
        })),
    }
}

fn handle_message(cfg: &Config, client: &Client<'_>, msg: &Value) -> Option<Value> {
    let id = msg.get("id")?.clone();
    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let response = match method {
        "initialize" => {
            let protocol_version = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2024-11-05");
            json!({
                "protocolVersion": protocol_version,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
                "instructions": SERVER_INSTRUCTIONS
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tools_list() }),
        "tools/call" => match call_tool(cfg, client, &params) {
            Ok(result) => result,
            Err(error) => {
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": error
                }));
            }
        },
        _ => {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            }));
        }
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": response }))
}

fn send_line(out: &mut impl Write, msg: &Value) {
    if let Ok(line) = serde_json::to_string(msg) {
        let _ = writeln!(out, "{line}");
        let _ = out.flush();
    }
}

/// stdio 服务主循环:逐行读取 JSON-RPC,处理并写回响应。
pub fn run_stdio() {
    let cfg = match Config::from_env() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{SERVER_NAME}: {e}");
            std::process::exit(1);
        }
    };
    let client = Client::new(&cfg);
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => {
                send_line(
                    &mut out,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": null,
                        "error": { "code": -32700, "message": "Parse error" }
                    }),
                );
                continue;
            }
        };
        // 没有 id 的是通知(notifications/initialized、notifications/cancelled 等),无需响应
        if msg.get("id").is_none() {
            continue;
        }
        if let Some(resp) = handle_message(&cfg, &client, &msg) {
            send_line(&mut out, &resp);
        }
    }
}

// ---------------------------------------------------------------------------
// 单测
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn test_cfg() -> Config {
        Config {
            api_key: Some("sk-test".to_string()),
            api_base_url: "http://gw.example:11636/api/v1".to_string(),
            model: DEFAULT_MODEL.to_string(),
            output_dir: None,
            timeout: Duration::from_secs(300),
            user_agent: "test".to_string(),
        }
    }

    #[test]
    fn config_defaults_and_validation() {
        let cfg = Config::from_lookup(|k| match k {
            "AXON_IMAGE_API_KEY" => Some(" sk-abc ".to_string()),
            "AXON_IMAGE_API_BASE_URL" => Some("http://gw.example:11636/api/v1/".to_string()),
            _ => None,
        })
        .unwrap();
        assert_eq!(cfg.api_key.as_deref(), Some("sk-abc"));
        assert_eq!(cfg.api_base_url, "http://gw.example:11636/api/v1");
        assert_eq!(cfg.model, DEFAULT_MODEL);
        assert_eq!(cfg.timeout, Duration::from_millis(DEFAULT_TIMEOUT_MS as u64));
        assert!(Config::from_lookup(|k| match k {
            "AXON_IMAGE_API_BASE_URL" => Some("ftp://x".to_string()),
            _ => None,
        })
        .is_err());
        assert!(Config::from_lookup(|k| match k {
            "AXON_IMAGE_TIMEOUT_MS" => Some("0".to_string()),
            _ => None,
        })
        .is_err());
    }

    #[test]
    fn parse_args_validates_prompt_size_and_quality() {
        let cfg = test_cfg();
        let ok = parse_generate_args(
            &json!({"prompt":"a cat","size":"1024x1024","quality":"low"}),
            &cfg,
        )
        .unwrap();
        assert_eq!(ok.prompt, "a cat");
        assert_eq!(ok.size.as_deref(), Some("1024x1024"));
        assert_eq!(ok.quality.as_deref(), Some("low"));
        assert_eq!(ok.model, DEFAULT_MODEL);
        assert!(ok.output_path.is_none());

        assert!(parse_generate_args(&json!({}), &cfg).is_err());
        assert!(parse_generate_args(&json!({"prompt":"  "}), &cfg).is_err());
        assert!(parse_generate_args(&json!({"prompt":"x","quality":"ultra"}), &cfg).is_err());
        assert!(parse_generate_args(&json!({"prompt":"x","size":"999x999"}), &cfg).is_err());
        assert!(parse_generate_args(&json!({"prompt":"x","size":"1024x1024x"}), &cfg).is_err());
        // 自定义 model 覆盖默认值
        let m = parse_generate_args(&json!({"prompt":"x","model":"gpt-image-9"}), &cfg).unwrap();
        assert_eq!(m.model, "gpt-image-9");
    }

    #[test]
    fn size_constraints_follow_documented_limits() {
        // 合法预设
        for s in [
            "auto", "1024x1024", "1536x1024", "1024x1536", "2048x2048", "2048x1152",
            "3840x2160", "2160x3840",
        ] {
            assert!(validate_size(s).is_ok(), "should accept {s}");
        }
        // 非 16 倍数
        assert!(validate_size("1024x1000").is_err());
        // 超过 3840
        assert!(validate_size("4096x2160").is_err());
        // 3:1 允许,超过 3:1 拒绝
        assert!(validate_size("3072x1024").is_ok());
        assert!(validate_size("3200x1024").is_err());
        // 像素过小
        assert!(validate_size("512x512").is_err());
        // 像素过大
        assert!(validate_size("3840x2314").is_err());
    }

    #[test]
    fn decode_b64_and_format_sniffing() {
        let png = b"\x89PNG\r\n\x1a\n1234";
        let b64 = base64::engine::general_purpose::STANDARD.encode(png);
        assert_eq!(decode_b64_image(&b64).unwrap(), png);
        assert_eq!(sniff_format(png), Some("png"));
        assert_eq!(sniff_format(&[0xFF, 0xD8, 0xFF, 0x00]), Some("jpg"));
        let mut webp = b"RIFF".to_vec();
        webp.extend_from_slice(&[0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
        assert_eq!(sniff_format(&webp), Some("webp"));
        // 带换行的 base64 也能解
        let wrapped = format!("{}\n{}", &b64[..4], &b64[4..]);
        assert_eq!(decode_b64_image(&wrapped).unwrap(), png);
        assert!(decode_b64_image("not base64!!").is_err());
        // 响应里带 output_format 时优先用它
        let payload = json!({"output_format": "jpeg"});
        assert_eq!(normalize_format(&payload, png), "jpg");
    }

    #[test]
    fn save_image_bytes_writes_to_dir_and_explicit_path() {
        let dir = std::env::temp_dir().join(format!("aximg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut cfg = test_cfg();
        cfg.output_dir = Some(dir.join("out"));
        let p = save_image_bytes(&cfg, b"abc", "png", None).unwrap();
        assert!(p.exists());
        assert_eq!(std::fs::read(&p).unwrap(), b"abc");
        assert!(p.extension().and_then(|s| s.to_str()) == Some("png"));
        assert!(p.file_name().and_then(|s| s.to_str()).unwrap().starts_with("axon-image-"));

        // 显式相对文件名(无扩展名 → 自动补)
        let explicit = dir.join("nested").join("cat");
        let p2 = save_image_bytes(&cfg, b"xyz", "jpg", Some(explicit.to_str().unwrap())).unwrap();
        assert_eq!(p2, dir.join("nested").join("cat.jpg"));
        assert!(p2.exists());
        // 显式目录(以 / 结尾)→ 目录内自动起名
        let dir_explicit = format!("{}/sub/", dir.to_string_lossy());
        let p3 = save_image_bytes(&cfg, b"123", "png", Some(&dir_explicit)).unwrap();
        assert_eq!(p3.parent().unwrap(), dir.join("sub"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn initialize_and_tools_list_shapes() {
        let cfg = test_cfg();
        let client = Client::new(&cfg);
        let init = handle_message(
            &cfg,
            &client,
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}),
        )
        .unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(init["result"]["serverInfo"]["name"], SERVER_NAME);

        let list = handle_message(
            &cfg,
            &client,
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
        )
        .unwrap();
        let tools = list["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["name"], "generate_image");
        assert_eq!(tools[0]["inputSchema"]["required"][0], "prompt");
        assert!(tools[0]["inputSchema"]["properties"]["size"].is_object());
        assert!(tools[0]["inputSchema"]["properties"]["quality"]["enum"].is_array());

        // 通知(无 id)不产生响应
        assert!(handle_message(
            &cfg,
            &client,
            &json!({"jsonrpc":"2.0","method":"notifications/initialized"})
        )
        .is_none());
    }

    #[test]
    fn missing_api_key_returns_tool_error() {
        let mut cfg = test_cfg();
        cfg.api_key = None;
        let client = Client::new(&cfg);
        let result = call_tool(
            &cfg,
            &client,
            &json!({"name":"generate_image","arguments":{"prompt":"a cat"}}),
        )
        .unwrap();
        assert_eq!(result["isError"], true);
        assert!(result["content"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("MISSING_API_KEY:"));
    }
}
