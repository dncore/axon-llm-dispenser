//! App 自身更新检查与升级。
//!
//! - 检查:查询 GitHub Releases 最新 tag,与当前 App 版本比对。
//! - macOS(Homebrew cask 用户):一键执行 `brew upgrade axon-llm-dispenser`,
//!   升级期间拦截系统退出请求(cask preflight 会尝试 AppleScript quit 旧版),
//!   完成后自动重启到新 bundle。
//! - Windows(便携 exe):只负责跳转下载页,由用户手动替换(运行中 exe 不可覆盖)。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{Value, json};

/// brew 升级进行中:期间拦截 AppleScript quit / 关窗触发的退出请求(lib.rs 的
/// RunEvent::ExitRequested 处理),保证升级完成后能走到自动重启。
pub static UPGRADING: AtomicBool = AtomicBool::new(false);

/// 解析 `vX.Y.Z` 为元组比较;非 `v` 前缀时按原样处理。简易数值比较,忽略预发布段。
fn parse_version(v: &str) -> Vec<u64> {
    let s = v.trim().trim_start_matches('v');
    s.split('.')
        .map(|p| {
            p.chars()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>()
                .parse::<u64>()
                .unwrap_or(0)
        })
        .collect()
}

fn is_newer(latest: &str, current: &str) -> bool {
    let l = parse_version(latest);
    let c = parse_version(current);
    for i in 0..l.len().max(c.len()) {
        let a = l.get(i).copied().unwrap_or(0);
        let b = c.get(i).copied().unwrap_or(0);
        if a > b {
            return true;
        }
        if a < b {
            return false;
        }
    }
    false
}

/// 版本检查结果(命令与托盘检查线程共用)。
struct UpdateInfo {
    current: String,
    latest: String,
    url: String,
    update_available: bool,
}

/// 查询 GitHub Releases 最新版本信息。返回 { current, latest, url, updateAvailable }。
/// async + spawn_blocking:同步命令在主线程执行,15s 超时的 HTTP 会卡住整个 UI。
#[tauri::command]
pub async fn check_update(app: tauri::AppHandle) -> Result<Value, String> {
    let info = tauri::async_runtime::spawn_blocking(move || check_update_blocking(app))
        .await
        .map_err(|e| format!("查询任务失败: {e}"))??;
    Ok(json!({
        "current": info.current,
        "latest": info.latest,
        "url": info.url,
        "updateAvailable": info.update_available,
    }))
}

/// 托盘新版提示的低频检查线程:启动约 15s 后首查,此后每 6h 一次,结果同步到托盘
/// (tooltip + 菜单首项「发现新版本」)。主窗口 header 的提示条是前端另一路检查,
/// 这里不与其耦合 —— 多一次 GitHub API 调用换来后台常驻(自启 --background、
/// 关窗仅隐藏)时也能感知新版;未认证限额 60 次/时/IP,量级无虞。
pub fn spawn_update_watcher(app: tauri::AppHandle) {
    const FIRST_DELAY: Duration = Duration::from_secs(15);
    const INTERVAL: Duration = Duration::from_secs(6 * 3600);
    std::thread::spawn(move || {
        // 当前已提示的版本:仅状态变化时刷托盘(避免每轮重建菜单)
        let mut shown: Option<String> = None;
        let mut first = true;
        loop {
            std::thread::sleep(if first { FIRST_DELAY } else { INTERVAL });
            first = false;
            let latest = match check_update_blocking(app.clone()) {
                Ok(info) if info.update_available => Some(info.latest),
                Ok(_) => None,
                // 网络失败(离线/GitHub 不可达):保持现状,不抹掉已有提示
                Err(_) => continue,
            };
            if latest != shown {
                crate::set_tray_update(&app, latest.as_deref());
                shown = latest;
            }
        }
    });
}

fn check_update_blocking(app: tauri::AppHandle) -> Result<UpdateInfo, String> {
    use tauri::Manager;
    let current = app.package_info().version.to_string();
    let url = "https://api.github.com/repos/dncore/axon-llm-dispenser/releases/latest";
    let agent = ureq::AgentBuilder::new()
        .try_proxy_from_env(false) // 直连;避免本机 http_proxy 劫持(与 fetch_models 一致)
        .timeout(Duration::from_secs(15))
        .build();
    let body = agent
        .get(url)
        .set("User-Agent", "axon-llm-dispenser")
        .set("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| format!("查询更新失败(GitHub 不可达?): {e}"))?
        .into_string()
        .map_err(|e| e.to_string())?;
    let data: Value =
        serde_json::from_str(&body).map_err(|e| format!("GitHub 响应异常: {e}"))?;

    let latest = data
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim_start_matches('v')
        .to_string();
    let html_url = data
        .get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or("https://github.com/dncore/axon-llm-dispenser/releases")
        .to_string();
    let update_available = !latest.is_empty() && is_newer(&latest, &current);

    Ok(UpdateInfo {
        current,
        latest,
        url: html_url,
        update_available,
    })
}

/// macOS:执行 `brew upgrade axon-llm-dispenser`(流式日志走 agent-update-log 事件)。
/// async + spawn_blocking:同步命令在主线程执行,阻塞的 child.wait() 会冻住整个 UI
/// (事件循环停摆,弹窗确认后 app 假死即此因)。失败报错;成功自动重启到新版。
#[tauri::command]
pub async fn update_macos(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = &app;
        return Err("当前平台请从下载页手动更新".to_string());
    }
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || run_brew_upgrade(&app))
            .await
            .map_err(|e| format!("升级任务失败: {e}"))?
    }
}

/// 启动 brew 子进程并把 stdout/stderr 逐行转成 agent-update-log 事件(前端日志面板可见)。
#[cfg(target_os = "macos")]
fn spawn_brew_streaming(
    app: &tauri::AppHandle,
    cmd: &mut std::process::Command,
) -> Result<std::process::Child, String> {
    use std::io::BufRead;
    use std::process::Stdio;
    use tauri::Emitter;

    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动 brew 失败: {e}"))?;

    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let a1 = app.clone();
    let a2 = app.clone();
    std::thread::spawn(move || {
        for line in std::io::BufReader::new(out).lines() {
            if let Ok(l) = line {
                a1.emit("agent-update-log", l).ok();
            }
        }
    });
    std::thread::spawn(move || {
        for line in std::io::BufReader::new(err).lines() {
            if let Ok(l) = line {
                a2.emit("agent-update-log", format!("[brew] {l}")).ok();
            }
        }
    });
    Ok(child)
}

/// 读当前 app bundle 的 Info.plist 版本(brew 升级后 bundle 已被替换为新版时返回新值)。
#[cfg(target_os = "macos")]
fn bundle_version() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let mut cur = Some(exe.as_path());
    let mut app = None;
    while let Some(p) = cur {
        if p.extension().map(|e| e == "app").unwrap_or(false) {
            app = Some(p.to_path_buf());
            break;
        }
        cur = p.parent();
    }
    let plist = app?.join("Contents/Info.plist");
    let out = std::process::Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleShortVersionString", "raw"])
        .arg(&plist)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if v.is_empty() {
        None
    } else {
        Some(v)
    }
}

#[cfg(target_os = "macos")]
fn run_brew_upgrade(app: &tauri::AppHandle) -> Result<(), String> {
    use std::process::Command;
    use tauri::Emitter;

    let brew = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]
        .iter()
        .find(|b| std::path::Path::new(b).exists())
        .map(|s| s.to_string())
        .unwrap_or_else(|| "brew".to_string());

    // 先刷新 tap:brew 的本地 tap 克隆有缓存,而这里设了 HOMEBREW_NO_AUTO_UPDATE=1 跳过
    // 自动更新;不刷新的话 `brew upgrade` 会拿旧 cask 判定「已是最新」并 exit 0,
    // 表现为「确认后重启了但版本没变」。刷新失败(离线/超时)不阻断,继续尝试升级。
    app.emit("agent-update-log", "── 刷新 Homebrew 索引 (brew update) ──".to_string()).ok();
    let mut upd = Command::new(&brew);
    upd.args(["update", "--quiet"])
        .env("HOMEBREW_NO_AUTO_UPDATE", "1");
    if let Ok(mut c) = spawn_brew_streaming(app, &mut upd) {
        let start = std::time::Instant::now();
        loop {
            match c.try_wait() {
                Ok(Some(st)) => {
                    if !st.success() {
                        app.emit(
                            "agent-update-log",
                            format!("⚠ brew update 退出码 {},继续尝试升级", st.code().unwrap_or(-1)),
                        )
                        .ok();
                    }
                    break;
                }
                Ok(None) if start.elapsed() < Duration::from_secs(120) => {
                    std::thread::sleep(Duration::from_millis(100));
                }
                _ => {
                    let _ = c.kill();
                    break;
                }
            }
        }
    }

    let mut upg = Command::new(&brew);
    upg.args(["upgrade", "--cask", "axon-llm-dispenser"])
        .env("HOMEBREW_NO_AUTO_UPDATE", "1"); // 已在上面显式 update 过
    let mut child = spawn_brew_streaming(app, &mut upg)?;

    // 升级进行中:cask preflight 的 AppleScript quit 被拦截(lib.rs),保证 bundle 替换完整。
    UPGRADING.store(true, Ordering::SeqCst);

    let status = child.wait().map_err(|e| {
        UPGRADING.store(false, Ordering::SeqCst);
        format!("等待 brew 升级失败: {e}")
    })?;
    if status.success() {
        // 防「假成功」:brew 若因 tap 未刷新判定「已是最新」exit 0,bundle 版本仍是旧值 →
        // 不重启并明确报错,避免再现「确认升级后重启了但版本没变」。
        let cur = app.package_info().version.to_string();
        if let Some(v) = bundle_version() {
            if v == cur {
                UPGRADING.store(false, Ordering::SeqCst);
                return Err(format!(
                    "brew 返回成功但应用版本仍是 {cur}(安装包未更新,可能 Homebrew 索引未刷新);请重试"
                ));
            }
        }
        // bundle 已被替换为新版:重启即新二进制(进程内旧代码到此为止)。
        app.restart();
    }
    UPGRADING.store(false, Ordering::SeqCst);
    Err(format!("brew 升级退出码 {}", status.code().unwrap_or(-1)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_compare_newer() {
        assert!(is_newer("0.5.17", "0.5.16"));
        assert!(is_newer("0.6.0", "0.5.99"));
        assert!(is_newer("1.0.0", "0.9.9"));
        assert!(!is_newer("0.5.16", "0.5.16"));
        assert!(!is_newer("0.5.15", "0.5.16"));
        assert!(!is_newer("0.5.16", "0.5.16.1"));
        assert!(is_newer("0.5.16.1", "0.5.16"));
    }
}