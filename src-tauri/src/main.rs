// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // panic 也落盘:Windows 上从资源管理器启动没有控制台,panic 信息否则完全丢失
    std::panic::set_hook(Box::new(|info| {
        eprintln!("[axon-startup] PANIC {info}");
        axon_llm_dispenser_lib::log_startup(&format!("PANIC {info}"));
    }));
    let args: Vec<String> = std::env::args().collect();
    // 内置 MCP 搜索服务(stdio):由各 Agent 的 MCP 配置直接拉起本可执行文件,
    // 不经过 Tauri/日志初始化,stdout 只承载 JSON-RPC。
    if args.len() >= 2 && args[1] == "--mcp-search" {
        axon_llm_dispenser_lib::mcp_search::run_stdio();
        return;
    }
    // 内置文生图 MCP 服务(stdio):由各 Agent 的 MCP 配置直接拉起本可执行文件。
    if args.len() >= 2 && args[1] == "--mcp-image" {
        axon_llm_dispenser_lib::mcp_image::run_stdio();
        return;
    }
    axon_llm_dispenser_lib::log_startup("main(): start");
    // 独立代理模式:由 GUI 以 `--proxy-server <port> <upstream> <pattern>` 拉起,
    // 脱离窗口常驻,Codex 的 base_url 指向它(127.0.0.1)。
    // Claude 代理:--claude-proxy-server <port> <upstream> <bind_ips> <settings_path>
    if args.len() >= 5 && args[1] == "--claude-proxy-server" {
        let port: u16 = args
            .get(2)
            .and_then(|s| s.parse().ok())
            .unwrap_or(axon_llm_dispenser_lib::claude_proxy::DEFAULT_PORT);
        let upstream = args.get(3).cloned().unwrap_or_default();
        let bind_ips = args
            .get(4)
            .cloned()
            .unwrap_or_else(|| "127.0.0.1".to_string())
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        let settings_path = args.get(5).cloned().unwrap_or_default();
        axon_llm_dispenser_lib::claude_proxy::run_server_blocking(port, bind_ips, upstream, settings_path);
        return;
    }
    if args.len() >= 4 && args[1] == "--proxy-server" {
        let port: u16 = args
            .get(2)
            .and_then(|s| s.parse().ok())
            .unwrap_or(axon_llm_dispenser_lib::proxy::DEFAULT_PORT);
        let upstream = args.get(3).cloned().unwrap_or_default();
        let pattern = args
            .get(4)
            .cloned()
            .unwrap_or_else(|| axon_llm_dispenser_lib::proxy::DEFAULT_CONVERT_PATTERN.to_string());
        // 监听地址列表(逗号分隔,默认 127.0.0.1)与 codex 主机名(默认 localhost)
        let bind_ips = args
            .get(5)
            .cloned()
            .unwrap_or_else(|| "127.0.0.1".to_string())
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        let _codex_host = args.get(6).cloned().unwrap_or_else(|| "localhost".to_string());
        let models_json_path = args
            .get(7)
            .cloned()
            .filter(|v| !v.is_empty())
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        axon_llm_dispenser_lib::proxy::run_server_blocking(port, bind_ips, upstream, pattern, models_json_path);
        return;
    }
    axon_llm_dispenser_lib::run();
}
