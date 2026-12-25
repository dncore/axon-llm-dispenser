mod agent_update;
mod app_update;
pub mod claude_proxy;
pub mod debug_server;
mod commands;
mod desktop_client;
pub mod mcp_image;
mod portal;
pub mod mcp_search;
pub mod proxy;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, RunEvent, WindowEvent};

/// 托盘图标 id(更新检查线程按 id 取回托盘刷新提示)。
const TRAY_ID: &str = "app-tray";
/// 托盘默认 tooltip(无新版时恢复)。
const TRAY_TOOLTIP: &str = "Axon LLM dispenser";

/// 托盘「打开主界面」:显示并聚焦主窗口。
fn show_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    // macOS:恢复 Dock 图标(关窗时已隐藏),窗口可见时表现为正常应用。
    #[cfg(target_os = "macos")]
    let _ = app.set_dock_visibility(true);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// 托盘「退出并停止代理」:先停掉 Codex 转换代理,再真正退出。
fn quit_app<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Ok(dir) = app.path().app_config_dir() {
        let _ = crate::proxy::stop(&dir.to_string_lossy());
        let _ = crate::claude_proxy::stop(&dir.to_string_lossy());
    }
    app.exit(0);
}

/// 托盘菜单:发现新版时首项插入「发现新版本 v…」(点击打开主界面,一键升级/下载入口
/// 在界面的提示条上,不在托盘里直接执行升级)。
fn build_tray_menu<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    latest: Option<&str>,
) -> tauri::Result<Menu<R>> {
    let show = MenuItem::with_id(app, "show", "打开主界面", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出并停止代理", true, None::<&str>)?;
    match latest {
        Some(v) => {
            let update =
                MenuItem::with_id(app, "update", format!("发现新版本 v{v}"), true, None::<&str>)?;
            Menu::with_items(app, &[&update, &show, &quit])
        }
        None => Menu::with_items(app, &[&show, &quit]),
    }
}

/// 托盘新版提示:tooltip + 菜单首项。由 app_update 的低频检查线程调用;
/// 主窗口 header 的提示条是前端另一路检查,互不耦合。
pub fn set_tray_update<R: tauri::Runtime>(app: &tauri::AppHandle<R>, latest: Option<&str>) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        // 托盘不存在(理论上不会):记一笔,便于后台场景排查
        eprintln!("[app-update] tray {TRAY_ID} not found, skip update hint");
        return;
    };
    let tooltip = match latest {
        Some(v) => format!("Axon LLM dispenser — 发现新版本 v{v}"),
        None => TRAY_TOOLTIP.to_string(),
    };
    if let Err(e) = tray.set_tooltip(Some(tooltip)) {
        eprintln!("[app-update] set tray tooltip failed: {e}");
    }
    match build_tray_menu(app, latest) {
        Ok(menu) => {
            if let Err(e) = tray.set_menu(Some(menu)) {
                eprintln!("[app-update] set tray menu failed: {e}");
            }
        }
        Err(e) => eprintln!("[app-update] build tray menu failed: {e}"),
    }
    // 只在状态变化时走到这里(调用方已去抖):一行日志便于排查后台常驻场景
    match latest {
        Some(v) => eprintln!("[app-update] 托盘已提示新版本 v{v}"),
        None => eprintln!("[app-update] 托盘提示已恢复为无新版"),
    }
}

/// 系统托盘:左键点击恢复主窗口;右键菜单「打开主界面 / 退出并停止代理」。
/// 真正退出只走托盘菜单——关闭窗口(CloseRequested)一律拦截并隐藏到托盘,Codex 转换
/// 代理进程与 GUI 相互独立,关窗/退出 GUI 均不影响 Codex 继续可用。
fn setup_tray<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<()> {
    let menu = build_tray_menu(app, None)?;

    // macOS 菜单栏图标按 HIG 用「模板图」:纯白绘制、只有 alpha 有意义,
    // 系统会按明暗模式自动着色(浅色栏=黑、深色栏=白),不需要单独出两套图。
    // 其它平台(Windows 托盘)仍用彩色应用图标。
    #[cfg(target_os = "macos")]
    let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png")).ok();
    #[cfg(not(target_os = "macos"))]
    let tray_icon: Option<tauri::image::Image> = None;

    let builder = TrayIconBuilder::with_id(TRAY_ID)
        .icon(tray_icon.or_else(|| app.default_window_icon().cloned()).unwrap_or_else(|| tauri::image::Image::new(&[], 0, 0)))
        .tooltip(TRAY_TOOLTIP)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "update" => show_main_window(app),
            "show" => show_main_window(app),
            "quit" => quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, .. } = event {
                show_main_window(tray.app_handle());
            }
        });
    #[cfg(target_os = "macos")]
    let builder = builder.icon_as_template(true); // 关键:让系统把白色当模板重新着色
    builder.build(app)?;
    Ok(())
}

/// 是否为开机自启后台启动(自启启动项带 --background;手动启动不带本参数)。
fn is_background_launch<I: IntoIterator<Item = String>>(args: I) -> bool {
    args.into_iter().any(|a| a == "--background")
}

/// 启动诊断:追加一行到 `C:\Users\Public\axon-startup.log`(所有用户可写,
/// 避免不同启动方式下 TEMP 不一致导致日志丢失;非 Windows 用系统临时目录)。
pub fn log_startup(msg: &str) {
    use std::io::Write;
    eprintln!("[axon-startup] {msg}");
    // 依序尝试多个位置:用户配置目录 → exe 同目录 → 公共目录 → 系统临时目录。
    // 某些启动方式(受限令牌/沙箱)下前几项可能被拒绝,全部失败也不会影响主流程。
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Some(dir) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(std::path::PathBuf::from(dir).join("axon-startup.log"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("axon-startup.log"));
        }
    }
    if cfg!(windows) {
        candidates.push(std::path::PathBuf::from(r"C:\Users\Public\axon-startup.log"));
    }
    candidates.push(std::env::temp_dir().join("axon-startup.log"));
    for path in candidates {
        match std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            Ok(mut f) => {
                let _ = writeln!(f, "{msg}");
                return;
            }
            Err(e) => eprintln!("[axon-startup] open {} failed: {e}", path.display()),
        }
    }
}

pub fn run() {
    log_startup("run(): entering builder");
    let app = tauri::Builder::default()
        .manage(debug_server::DebugState::default())
        .on_window_event(|window, event| {
            // 关闭按钮仅隐藏到托盘;真正退出走托盘「退出并停止代理」。
            if let WindowEvent::CloseRequested { api, .. } = event {
                // 门户登录窗口:正常关闭(不隐藏、不拦),用它取消登录。
                if window.label() == portal::LOGIN_WINDOW_LABEL {
                    return;
                }
                let _ = window.hide();
                // macOS:窗口隐藏后移除 Dock 运行态,只留菜单栏图标。
                #[cfg(target_os = "macos")]
                let _ = window.app_handle().set_dock_visibility(false);
                api.prevent_close();
            }
        })
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // 二次启动:通知已在运行的实例显示主窗口,本进程随即退出。
            show_main_window(app);
        }))
        // 开机自启:macOS 用 LaunchAgent(~/Library/LaunchAgents),Windows 用注册表 HKCU\...\Run。
        // 启动项注入 --background:自启时后台运行(不弹主窗口,只留托盘),手动启动不受影响。
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--background"]),
        ))
        .setup(|app| {
            log_startup(&format!("setup args={:?}", std::env::args().collect::<Vec<_>>()));
            setup_tray(app.handle())?;
            // 低频检查 App 新版并同步托盘提示(后台常驻场景下用户也能看到新版信号)
            app_update::spawn_update_watcher(app.handle().clone());
            // 主窗口默认隐藏(visible:false,避免自启后台时闪烁)。
            // 开机自启(带 --background)→ 后台运行只留托盘图标;手动启动 → 显示主窗口。
            if is_background_launch(std::env::args()) {
                // macOS:与关窗行为一致,移除 Dock 运行态,只留菜单栏图标。
                #[cfg(target_os = "macos")]
                app.set_dock_visibility(false);
            } else if let Some(w) = app.get_webview_window("main") {
                log_startup(&format!("show() -> {:?}", w.show()));
                // Windows 上偶发:窗口在 setup 里 show 之后仍不出现(启动信息/桌面切换竞争)。
                // 事件循环跑起来后再兜底显示一次,并聚焦到前台。
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(400));
                    if let Some(w) = handle.get_webview_window("main") {
                        log_startup(&format!(
                            "deferred show() -> {:?} visible={:?}",
                            w.show(),
                            w.is_visible()
                        ));
                        let _ = w.set_focus();
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::home_dir,
            commands::path_join,
            commands::config_dir,
            commands::read_file,
            commands::write_file,
            commands::chmod,
            commands::rename_file,
            commands::delete_file,
            commands::validate_config,
            commands::exists,
            commands::read_dir,
            commands::mkdir,
            commands::detect_cli,
            commands::detect_cli_in,
            commands::fetch_models,
            commands::probe_tools_endpoint,
            commands::probe_images_endpoint,
            commands::open_url,
            commands::app_version,
            commands::self_exe_path,
            desktop_client::list_desktop_clients,
            desktop_client::restart_desktop_clients,
            commands::proxy_start,
            commands::proxy_status,
            commands::proxy_stop,
            commands::claude_proxy_start,
            commands::claude_proxy_status,
            commands::claude_proxy_stop,
            agent_update::agent_check,
            agent_update::agent_update,
            agent_update::agent_install,
            agent_update::pi_extensions_update,
            app_update::check_update,
            app_update::update_macos,
            debug_server::debug_start,
            debug_server::debug_stop,
            debug_server::debug_status,
            debug_server::debug_push_log,
            debug_server::debug_push_agents,
            debug_server::debug_poll_commands,
            debug_server::debug_post_result,
            portal::portal_login,
            portal::portal_key,
            portal::portal_pricing,
            portal::portal_logout,
            portal::portal_status,
        ])
        .build(tauri::generate_context!())
        .expect("error while building axon-llm-dispenser");
    log_startup("run(): build ok, entering event loop");
    app.run(|_app_handle, event| match event {
            // macOS:点击 Dock 图标 / Finder 重新打开应用时恢复主窗口。
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => show_main_window(_app_handle),
            // brew 一键升级进行中:拦截退出请求(cask preflight 的 AppleScript quit /
            // 关窗),升级完成后由 update_macos 自动重启为新版。托盘显式退出(code=Some)不拦。
            RunEvent::ExitRequested { code: None, api, .. } => {
                if app_update::UPGRADING.load(std::sync::atomic::Ordering::SeqCst) {
                    api.prevent_exit();
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::is_background_launch;

    fn args<'a>(v: &'a [&'a str]) -> impl Iterator<Item = String> + 'a {
        v.iter().map(|s| s.to_string())
    }

    #[test]
    fn manual_launch_without_background_shows_window() {
        assert!(!is_background_launch(args(&["/Applications/Axon.app/Contents/MacOS/axon-llm-dispenser"])));
        assert!(!is_background_launch(args(&[])));
    }

    #[test]
    fn autostart_launch_with_background_hides_window() {
        assert!(is_background_launch(args(&[
            "C:\\Users\\shw93\\Desktop\\Axon.exe",
            "--background"
        ])));
    }

    #[test]
    fn other_args_do_not_match() {
        assert!(!is_background_launch(args(&["app", "--help", "--proxy-server", "17321"])));
    }
}
