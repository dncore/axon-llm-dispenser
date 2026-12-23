//! 检测并重启本机的 ChatGPT / Codex 桌面客户端。
//!
//! 只处理桌面 GUI 主进程:
//! - macOS:可执行文件位于 `*.app/Contents/MacOS/{ChatGPT,Codex}` 的进程;
//! - Windows:ChatGPT 进程(含托盘/隐藏窗口),或拥有主窗口的 Codex 进程(不碰命令行 codex)。
//! 重启 = 先请求正常关闭,超时后强制结束,再用原可执行文件重新拉起。

use serde::Serialize;
#[cfg(target_os = "macos")]
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
const RESTART_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunningClient {
    pub kind: String,
    pub name: String,
    pub pid: u32,
    pub executable: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RestartResult {
    pub restarted: Vec<String>,
    pub failed: Vec<String>,
    pub running_before: Vec<RunningClient>,
    pub running_after: Vec<RunningClient>,
}

/// 列出当前运行的桌面客户端(仅 ChatGPT / Codex 主程序)。
pub fn list_running() -> Result<Vec<RunningClient>, String> {
    #[cfg(target_os = "macos")]
    {
        return list_running_macos();
    }
    #[cfg(windows)]
    {
        return list_running_windows();
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        Ok(Vec::new())
    }
}

/// 重启所有正在运行的 ChatGPT / Codex 桌面客户端。
pub fn restart_all() -> Result<RestartResult, String> {
    #[cfg(target_os = "macos")]
    {
        return restart_macos();
    }
    #[cfg(windows)]
    {
        return restart_windows();
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        Ok(RestartResult {
            restarted: Vec::new(),
            failed: Vec::new(),
            running_before: Vec::new(),
            running_after: Vec::new(),
        })
    }
}

fn client_kind(name: &str) -> Option<&'static str> {
    match name.to_ascii_lowercase().as_str() {
        "chatgpt" => Some("chatgpt"),
        "codex" => Some("codex"),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// macOS
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
fn list_running_macos() -> Result<Vec<RunningClient>, String> {
    let out = std::process::Command::new("ps")
        .args(["-ww", "-axo", "pid=,comm="])
        .output()
        .map_err(|e| format!("读取进程列表失败: {e}"))?;
    if !out.status.success() {
        return Err(format!("读取进程列表失败: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    Ok(parse_macos_ps(&String::from_utf8_lossy(&out.stdout)))
}

/// 解析 `ps -axo pid=,comm=` 输出;只保留 *.app/Contents/MacOS 下的 ChatGPT / Codex。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_macos_ps(out: &str) -> Vec<RunningClient> {
    let mut rows = Vec::new();
    for line in out.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Some((pid_s, exe)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let Ok(pid) = pid_s.trim().parse::<u32>() else {
            continue;
        };
        let exe = exe.trim();
        if !exe.contains(".app/Contents/MacOS/") {
            continue;
        }
        let basename = exe.rsplit('/').next().unwrap_or("");
        let Some(kind) = client_kind(basename) else {
            continue;
        };
        rows.push(RunningClient {
            kind: kind.to_string(),
            name: if kind == "chatgpt" { "ChatGPT" } else { "Codex" }.to_string(),
            pid,
            executable: Some(exe.to_string()),
        });
    }
    rows
}

#[cfg(target_os = "macos")]
fn app_bundle_from_exe(exe: &str) -> Option<String> {
    let idx = exe.find(".app/")?;
    Some(exe[..idx + 4].to_string())
}

#[cfg(target_os = "macos")]
fn pid_alive(pid: u32) -> bool {
    std::process::Command::new("kill")
        .arg("-0")
        .arg(pid.to_string())
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn restart_macos() -> Result<RestartResult, String> {
    let before = list_running_macos()?;
    if before.is_empty() {
        return Ok(RestartResult {
            restarted: Vec::new(),
            failed: Vec::new(),
            running_before: before,
            running_after: Vec::new(),
        });
    }

    // 按 .app 包去重:同一个 App 可能同时匹配到多个主进程记录。
    let mut bundles: Vec<(String, String)> = Vec::new();
    for c in &before {
        let Some(exe) = c.executable.as_deref() else { continue };
        let Some(bundle) = app_bundle_from_exe(exe) else { continue };
        if !bundles.iter().any(|(b, _)| b == &bundle) {
            bundles.push((bundle, c.name.clone()));
        }
    }

    let mut restarted = Vec::new();
    let mut failed = Vec::new();
    for (bundle, name) in &bundles {
        let pids: Vec<u32> = before
            .iter()
            .filter(|c| c.executable.as_deref().and_then(app_bundle_from_exe).as_deref() == Some(bundle.as_str()))
            .map(|c| c.pid)
            .collect();
        for pid in &pids {
            let _ = std::process::Command::new("kill")
                .arg("-TERM")
                .arg(pid.to_string())
                .output();
        }
        let deadline = Instant::now() + RESTART_TIMEOUT;
        while Instant::now() < deadline && pids.iter().any(|p| pid_alive(*p)) {
            std::thread::sleep(Duration::from_millis(150));
        }
        for pid in &pids {
            if pid_alive(*pid) {
                let _ = std::process::Command::new("kill")
                    .arg("-KILL")
                    .arg(pid.to_string())
                    .output();
            }
        }
        let opened = std::process::Command::new("open")
            .arg(bundle)
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if opened {
            restarted.push(name.clone());
        } else {
            failed.push(format!("{name}(打开失败)"));
        }
    }
    std::thread::sleep(Duration::from_secs(1));
    let after = list_running_macos().unwrap_or_default();
    Ok(RestartResult {
        restarted,
        failed,
        running_before: before,
        running_after: after,
    })
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

#[cfg(windows)]
const WINDOWS_LIST_SCRIPT: &str = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$names = @('ChatGPT','Codex')
$rows = @()
foreach ($n in $names) {
  Get-Process -Name $n -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -or $_.ProcessName -ieq 'ChatGPT' } | ForEach-Object {
    $path = $null
    try { $path = $_.Path } catch {}
    $rows += [pscustomobject]@{ kind = $n.ToLowerInvariant(); name = $n; pid = [int]$_.Id; executable = $path }
  }
}
if ($rows.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($rows) -Compress }
"#;

#[cfg(windows)]
const WINDOWS_RESTART_SCRIPT: &str = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$names = @('ChatGPT','Codex')
$targets = @()
foreach ($n in $names) {
  Get-Process -Name $n -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -or $_.ProcessName -ieq 'ChatGPT' } | ForEach-Object { $targets += $_ }
}
$restarted = @()
$failed = @()
foreach ($p in $targets) {
  $name = $p.ProcessName
  $path = $null
  try { $path = $p.Path } catch {}
  try {
    [void]$p.CloseMainWindow()
    if (-not $p.WaitForExit(4000)) {
      try { $p.Kill() } catch {}
      Start-Sleep -Milliseconds 500
    }
    if ($path -and (Test-Path -LiteralPath $path)) {
      Start-Process -FilePath $path | Out-Null
      $restarted += $name
    } else {
      Start-Process -FilePath $name | Out-Null
      $restarted += $name
    }
  } catch {
    $failed += $name
  }
}
Start-Sleep -Milliseconds 1200
$after = @()
foreach ($n in $names) {
  Get-Process -Name $n -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -or $_.ProcessName -ieq 'ChatGPT' } | ForEach-Object {
    $path2 = $null
    try { $path2 = $_.Path } catch {}
    $after += [pscustomobject]@{ kind = $n.ToLowerInvariant(); name = $n; pid = [int]$_.Id; executable = $path2 }
  }
}
$out = [pscustomobject]@{
  restarted = @($restarted)
  failed = @($failed)
  runningBefore = @()
  runningAfter = @($after)
}
ConvertTo-Json -InputObject $out -Depth 5 -Compress
"#;

#[cfg(windows)]
fn run_powershell(script: &str) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script])
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .output()
        .map_err(|e| format!("调用 PowerShell 失败: {e}"))?;
    if !out.status.success() {
        return Err(format!("PowerShell 失败: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_windows_clients(raw: &str) -> Vec<RunningClient> {
    if raw.trim().is_empty() {
        return Vec::new();
    }
    let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    let items: Vec<&serde_json::Value> = match &v {
        serde_json::Value::Array(a) => a.iter().collect(),
        serde_json::Value::Object(_) => vec![&v],
        _ => return Vec::new(),
    };
    let mut out = Vec::new();
    for item in items {
        let name = item.get("name").and_then(|x| x.as_str()).unwrap_or("");
        let Some(kind) = client_kind(name) else { continue };
        let Some(pid) = item.get("pid").and_then(|x| x.as_u64()) else { continue };
        let executable = item.get("executable").and_then(|x| x.as_str()).map(|s| s.to_string());
        out.push(RunningClient {
            kind: kind.to_string(),
            name: if kind == "chatgpt" { "ChatGPT" } else { "Codex" }.to_string(),
            pid: pid as u32,
            executable,
        });
    }
    out
}

#[cfg(windows)]
fn list_running_windows() -> Result<Vec<RunningClient>, String> {
    let raw = run_powershell(WINDOWS_LIST_SCRIPT)?;
    Ok(parse_windows_clients(&raw))
}

#[cfg(windows)]
fn restart_windows() -> Result<RestartResult, String> {
    let before = list_running_windows()?;
    if before.is_empty() {
        return Ok(RestartResult {
            restarted: Vec::new(),
            failed: Vec::new(),
            running_before: before,
            running_after: Vec::new(),
        });
    }
    let raw = run_powershell(WINDOWS_RESTART_SCRIPT)?;
    let mut restarted = Vec::new();
    let mut failed = Vec::new();
    let mut after = Vec::new();
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
        let arr = |key: &str| -> Vec<String> {
            match v.get(key) {
                Some(serde_json::Value::Array(a)) => a
                    .iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect(),
                Some(serde_json::Value::String(s)) => vec![s.clone()],
                _ => Vec::new(),
            }
        };
        restarted = arr("restarted");
        failed = arr("failed");
        if let Some(after_val) = v.get("runningAfter") {
            let after_raw = serde_json::to_string(after_val).unwrap_or_default();
            after = parse_windows_clients(&after_raw);
        }
    } else {
        failed.push("解析重启结果失败".to_string());
    }
    Ok(RestartResult {
        restarted,
        failed,
        running_before: before,
        running_after: after,
    })
}

// ---------------------------------------------------------------------------
// Tauri 命令
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn list_desktop_clients() -> Result<Vec<RunningClient>, String> {
    tauri::async_runtime::spawn_blocking(list_running)
        .await
        .map_err(|e| format!("检测桌面客户端失败: {e}"))?
}

#[tauri::command]
pub async fn restart_desktop_clients() -> Result<RestartResult, String> {
    tauri::async_runtime::spawn_blocking(restart_all)
        .await
        .map_err(|e| format!("重启桌面客户端失败: {e}"))?
}

// ---------------------------------------------------------------------------
// 单测
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_kind_matches_only_chatgpt_and_codex() {
        assert_eq!(client_kind("ChatGPT"), Some("chatgpt"));
        assert_eq!(client_kind("codex"), Some("codex"));
        assert_eq!(client_kind("Axon"), None);
        assert_eq!(client_kind("msedge"), None);
    }

    #[test]
    fn parse_macos_ps_keeps_only_app_bundles() {
        let raw = "  101 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT\n  202 /Applications/ChatGPT.app/Contents/Frameworks/Helper\n  303 /usr/local/bin/codex\n  404 /Applications/Codex.app/Contents/MacOS/Codex\n";
        let rows = parse_macos_ps(raw);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].kind, "chatgpt");
        assert_eq!(rows[0].pid, 101);
        assert_eq!(rows[1].kind, "codex");
        assert_eq!(rows[1].pid, 404);
    }

    #[test]
    fn windows_parser_handles_single_object_and_array() {
        let single = r#"{"kind":"chatgpt","name":"ChatGPT","pid":42,"executable":"C:\\ChatGPT.exe"}"#;
        let rows = parse_windows_clients(single);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].kind, "chatgpt");
        assert_eq!(rows[0].pid, 42);
        let multiple = r#"[{"kind":"chatgpt","name":"ChatGPT","pid":1,"executable":null},{"kind":"codex","name":"Codex","pid":2,"executable":"C:\\Codex.exe"}]"#;
        assert_eq!(parse_windows_clients(multiple).len(), 2);
        assert_eq!(parse_windows_clients("[]").len(), 0);
    }

}
