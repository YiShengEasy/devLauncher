mod capture;
mod input;
mod server;
mod session;

use serde::{Deserialize, Serialize};
pub(crate) use server::Host;
use server::HostStatus;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::Manager;

use crate::builtins::remotedesk_rdp::{self, RdpClientKind, RdpLaunchResult};

// -----------------------------------------------
// Data Structures
// -----------------------------------------------

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct RemoteDeskProfile {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub client_mode: RdpClientKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_password: Option<bool>,
}

#[derive(Default)]
struct RemoteDeskHostState(tokio::sync::Mutex<Option<Host>>);

impl RemoteDeskHostState {
    // Serialize tunnel startup with revocation and only publish this session's actual port.
    fn active(&self, port: u16) -> Result<tokio::sync::MutexGuard<'_, Option<Host>>, String> {
        let slot = self
            .0
            .try_lock()
            .map_err(|_| "共享状态正在变化，请稍后重试")?;
        if !slot
            .as_ref()
            .is_some_and(|host| host.running() && host.port == port)
        {
            return Err("请先开启远程桌面共享".into());
        }
        Ok(slot)
    }
}

fn stop_process(child: &Mutex<Option<std::process::Child>>) -> Result<(), String> {
    let mut guard = child.lock().unwrap();
    if let Some(process) = guard.as_mut() {
        if process.try_wait().map_err(|e| e.to_string())?.is_none() {
            process.kill().map_err(|e| e.to_string())?;
            process.wait().map_err(|e| e.to_string())?;
        }
        *guard = None;
    }
    Ok(())
}

pub(crate) struct FrpState {
    pub child: Arc<Mutex<Option<std::process::Child>>>,
}

#[derive(Debug, Serialize)]
pub struct FrpStatus {
    pub running: bool,
}

pub(crate) struct NgrokState {
    pub child: Arc<Mutex<Option<std::process::Child>>>,
    pub public_addr: Arc<Mutex<Option<String>>>,
    pub error: Arc<Mutex<Option<String>>>,
}

#[derive(Debug, Serialize)]
pub struct NgrokStatus {
    pub running: bool,
    pub public_addr: Option<String>,
    pub error: Option<String>,
}

// -----------------------------------------------
// Setup
// -----------------------------------------------

pub fn setup(app: &mut tauri::App) {
    app.manage(RemoteDeskHostState::default());
    app.manage(FrpState {
        child: Arc::new(Mutex::new(None)),
    });
    app.manage(NgrokState {
        child: Arc::new(Mutex::new(None)),
        public_addr: Arc::new(Mutex::new(None)),
        error: Arc::new(Mutex::new(None)),
    });
}

// -----------------------------------------------
// Helpers
// -----------------------------------------------

fn remotedesk_profiles_path(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("remotedesk_profiles.json")
}

// -----------------------------------------------
// Remote Desktop Commands
// -----------------------------------------------

#[cfg(target_os = "macos")]
pub(crate) fn show_share_settings(app: &tauri::AppHandle) -> Result<(), String> {
    use tauri::Emitter;
    super::open_tool(app, "remotedesk", false)?;
    let _ = app.emit_to("remotedesk", "desktop-quick-settings", ());
    Ok(())
}

#[tauri::command(async)]
pub fn toggle_remotedesk_window(app: tauri::AppHandle) -> Result<(), String> {
    super::open_tool(&app, "remotedesk", true)
}

#[tauri::command]
pub fn load_remotedesk_profiles(app: tauri::AppHandle) -> Result<Vec<RemoteDeskProfile>, String> {
    let path = remotedesk_profiles_path(&app);
    if !path.exists() {
        return Ok(vec![]);
    }
    let data = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&data).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_remotedesk_profiles(
    app: tauri::AppHandle,
    profiles: Vec<RemoteDeskProfile>,
) -> Result<(), String> {
    let path = remotedesk_profiles_path(&app);
    if let Some(p) = path.parent() {
        let _ = fs::create_dir_all(p);
    }
    let data = serde_json::to_string_pretty(&profiles).map_err(|e| e.to_string())?;
    fs::write(&path, data).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_remotedesk_password(id: String, password: String) -> Result<(), String> {
    let entry = keyring::Entry::new("devlauncher-remotedesk", &id).map_err(|e| e.to_string())?;
    entry.set_password(&password).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_remotedesk_password(id: String) -> Result<(), String> {
    let entry = keyring::Entry::new("devlauncher-remotedesk", &id).map_err(|e| e.to_string())?;
    let _ = entry.delete_credential();
    Ok(())
}

#[tauri::command]
pub fn launch_rdp(app: tauri::AppHandle, id: String) -> Result<RdpLaunchResult, String> {
    let profiles = load_remotedesk_profiles(app.clone())?;
    let profile = profiles
        .iter()
        .find(|p| p.id == id)
        .ok_or_else(|| format!("Profile '{}' not found", id))?
        .clone();

    let password = if profile.has_password.unwrap_or(false) {
        let entry =
            keyring::Entry::new("devlauncher-remotedesk", &id).map_err(|e| e.to_string())?;
        entry.get_password().ok()
    } else {
        None
    };

    remotedesk_rdp::launch_profile(&app, &profile, password.as_deref())
}

#[tauri::command]
pub async fn start_remotedesk_host(
    app: tauri::AppHandle,
    port: Option<u16>,
) -> Result<HostStatus, String> {
    let state = app.state::<RemoteDeskHostState>();
    let mut slot = state.0.lock().await;
    if let Some(host) = slot.as_ref() {
        if host.running() {
            return Ok(host.status());
        }
    }
    let host = Host::start(port).await?;
    let status = host.status();
    *slot = Some(host);
    Ok(status)
}

#[tauri::command]
pub async fn stop_remotedesk_host(app: tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<RemoteDeskHostState>();
    let mut slot = state.0.lock().await;
    if let Some(host) = slot.take() {
        host.stop().await;
    }
    let frp = stop_frp(app.clone());
    let ngrok = stop_ngrok(app.clone());
    frp.and(ngrok)
}

#[tauri::command]
pub async fn get_remotedesk_host_status(app: tauri::AppHandle) -> HostStatus {
    let state = app.state::<RemoteDeskHostState>();
    let slot = state.0.lock().await;
    slot.as_ref().map(Host::status).unwrap_or_default()
}

// -----------------------------------------------
// frp Commands
// -----------------------------------------------

#[tauri::command(async)]
pub fn start_frp(
    app: tauri::AppHandle,
    frpc_path: String,
    vps_ip: String,
    vps_server_port: u16,
    remote_port: u16,
    local_port: u16,
) -> Result<(), String> {
    let host = app.state::<RemoteDeskHostState>();
    let _active = host.active(local_port)?;
    if vps_ip.is_empty()
        || !vps_ip
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return Err("请输入有效的 frp 服务器地址".into());
    }
    stop_frp(app.clone())?;

    let config = format!(
        "[common]\nserver_addr = {}\nserver_port = {}\n\n[remotedesk-ws]\ntype = tcp\nlocal_ip = 127.0.0.1\nlocal_port = {}\nremote_port = {}\n",
        vps_ip, vps_server_port, local_port, remote_port
    );

    let config_path = std::env::temp_dir().join("devlauncher_frpc.ini");
    fs::write(&config_path, config).map_err(|e| format!("写入 frpc.ini 失败: {}", e))?;

    let child = std::process::Command::new(&frpc_path)
        .args(["-c", config_path.to_str().unwrap_or("")])
        .spawn()
        .map_err(|e| format!("frpc 启动失败: {} (路径: {})", e, frpc_path))?;

    *app.state::<FrpState>().child.lock().unwrap() = Some(child);
    Ok(())
}

#[tauri::command]
pub fn stop_frp(app: tauri::AppHandle) -> Result<(), String> {
    stop_process(&app.state::<FrpState>().child)
}

#[tauri::command]
pub fn get_frp_status(app: tauri::AppHandle) -> FrpStatus {
    let state = app.state::<FrpState>();
    let mut guard = state.child.lock().unwrap();
    let running = if let Some(child) = guard.as_mut() {
        match child.try_wait() {
            Ok(None) => true,
            _ => {
                *guard = None;
                false
            }
        }
    } else {
        false
    };
    FrpStatus { running }
}

// -----------------------------------------------
// ngrok Commands
// -----------------------------------------------

#[tauri::command(async)]
pub fn start_ngrok(app: tauri::AppHandle, local_port: u16) -> Result<(), String> {
    let host = app.state::<RemoteDeskHostState>();
    let _active = host.active(local_port)?;
    stop_ngrok(app.clone())?;
    let state = app.state::<NgrokState>();

    let ngrok_candidates = [
        "ngrok",
        #[cfg(unix)]
        "/opt/homebrew/bin/ngrok",
        #[cfg(unix)]
        "/usr/local/bin/ngrok",
        r"C:\ngrok\ngrok.exe",
        r"C:\tools\ngrok.exe",
        r"C:\Users\Public\ngrok.exe",
    ];
    let ngrok_exe = ngrok_candidates
        .iter()
        .find(|&&p| {
            std::process::Command::new(p)
                .arg("version")
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false)
        })
        .copied()
        .ok_or("未找到 ngrok，请先安装并加入 PATH")?;

    let child = std::process::Command::new(ngrok_exe)
        .args(["http", &local_port.to_string()])
        .env_remove("http_proxy")
        .env_remove("https_proxy")
        .env_remove("HTTP_PROXY")
        .env_remove("HTTPS_PROXY")
        .env_remove("ALL_PROXY")
        .env_remove("all_proxy")
        .stderr(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("ngrok 启动失败: {}", e))?;

    let process_id = child.id();
    *state.child.lock().unwrap() = Some(child);

    let public_addr_arc = Arc::clone(&state.public_addr);
    let child_arc = Arc::clone(&state.child);
    let error_arc = Arc::clone(&state.error);

    std::thread::spawn(move || {
        for attempt in 0..40 {
            std::thread::sleep(std::time::Duration::from_millis(500));

            {
                let mut guard = child_arc.lock().unwrap();
                if let Some(child) = guard.as_mut() {
                    if child.id() != process_id {
                        return;
                    }
                    if let Ok(Some(status)) = child.try_wait() {
                        let mut msg = format!("ngrok 已退出 (code {})", status);
                        if let Some(mut stderr) = child.stderr.take() {
                            use std::io::Read;
                            let mut buf = String::new();
                            let _ = stderr.read_to_string(&mut buf);
                            if buf.contains("ERR_NGROK_4018")
                                || buf.contains("ERR_NGROK_105")
                                || (buf.contains("authtoken")
                                    && (buf.contains("ERR_")
                                        || buf.contains("invalid")
                                        || buf.contains("missing")
                                        || buf.contains("not set")))
                            {
                                msg =
                                    "未配置 authtoken，请运行: ngrok config add-authtoken <token>"
                                        .into();
                            } else if buf.contains("ERR_NGROK_9009") {
                                msg = "代理冲突 (ERR_NGROK_9009)：已自动清除代理变量，请重试一次"
                                    .into();
                            } else if buf.contains("already")
                                || buf.contains("address already in use")
                            {
                                msg = "ngrok 已在运行，请先关闭其他 ngrok 实例".into();
                            } else {
                                let first_msg = buf
                                    .lines()
                                    .map(|l| l.trim_start_matches("ERROR:").trim())
                                    .find(|l| l.len() > 4)
                                    .unwrap_or("");
                                if !first_msg.is_empty() {
                                    msg = first_msg.to_string();
                                }
                            }
                        }
                        *error_arc.lock().unwrap() = Some(msg);
                        *guard = None;
                        return;
                    }
                } else {
                    return;
                }
            }

            match ureq::get("http://127.0.0.1:4040/api/tunnels")
                .timeout(std::time::Duration::from_secs(2))
                .call()
            {
                Ok(resp) => {
                    if let Ok(body) = resp.into_string() {
                        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&body) {
                            if let Some(tunnels) = json["tunnels"].as_array() {
                                for t in tunnels {
                                    if let Some(url) = matching_tunnel(t, local_port) {
                                        let guard = child_arc.lock().unwrap();
                                        if guard.as_ref().map(|child| child.id())
                                            != Some(process_id)
                                        {
                                            return;
                                        }
                                        *public_addr_arc.lock().unwrap() = Some(url.to_string());
                                        return;
                                    }
                                }
                            }
                        }
                    }
                }
                Err(ureq::Error::Status(code, resp)) if code == 401 || code == 403 => {
                    let body = resp.into_string().unwrap_or_default();
                    let msg = serde_json::from_str::<serde_json::Value>(&body)
                        .ok()
                        .and_then(|v| v["msg"].as_str().map(|s| s.to_string()))
                        .unwrap_or_else(|| "认证失败，请配置 authtoken".into());
                    *error_arc.lock().unwrap() = Some(msg);
                    return;
                }
                _ => {}
            }

            if attempt == 39 {
                *error_arc.lock().unwrap() =
                    Some("超时：20s 内未获取到公网地址，请检查 authtoken 和网络连接".into());
            }
        }
    });

    Ok(())
}

#[tauri::command]
pub fn stop_ngrok(app: tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<NgrokState>();
    stop_process(&state.child)?;
    *state.public_addr.lock().unwrap() = None;
    *state.error.lock().unwrap() = None;
    Ok(())
}

#[tauri::command]
pub fn get_ngrok_status(app: tauri::AppHandle) -> NgrokStatus {
    let state = app.state::<NgrokState>();
    let mut child_guard = state.child.lock().unwrap();
    let running = if let Some(child) = child_guard.as_mut() {
        match child.try_wait() {
            Ok(None) => true,
            _ => {
                *child_guard = None;
                false
            }
        }
    } else {
        false
    };
    if !running {
        *state.public_addr.lock().unwrap() = None;
    }
    let public_addr = state.public_addr.lock().unwrap().clone();
    let error = state.error.lock().unwrap().clone();
    NgrokStatus {
        running,
        public_addr,
        error,
    }
}

// The local ngrok API can report several tunnels, including other applications.
fn matching_tunnel(tunnel: &serde_json::Value, port: u16) -> Option<&str> {
    let addr = tunnel["config"]["addr"].as_str()?;
    let upstream = addr
        .strip_prefix("http://")
        .unwrap_or(addr)
        .trim_end_matches('/');
    let (host, value) = upstream.rsplit_once(':')?;
    if !matches!(host, "localhost" | "127.0.0.1" | "[::1]") || value.parse::<u16>().ok()? != port {
        return None;
    }
    tunnel["public_url"]
        .as_str()
        .filter(|url| url.starts_with("https://"))
}
