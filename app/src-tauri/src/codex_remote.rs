//! Local-only lifecycle and pairing control. No management API is exposed over HTTP.
#[cfg(target_os = "macos")]
mod background;
mod lan;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    net::UdpSocket,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};
use tauri::Manager;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    sync::mpsc as channel,
};

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Mode {
    Preview,
    Lan,
    Public,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Options {
    mode: Mode,
    port: u16,
    origin: String,
    ip: String,
    cert: String,
    key: String,
    codex: String,
    frpc: String,
    frpc_config: String,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    Status,
    Refresh,
    #[cfg(target_os = "macos")]
    EnableBackground,
    #[cfg(target_os = "macos")]
    DisableBackground,
    Start {
        options: Options,
    },
    Stop,
    Pair {
        #[serde(rename = "readOnly")]
        read_only: bool,
        projects: Vec<String>,
    },
    CancelPair,
    GuestPair {},
    CancelGuestPair {},
    Workbuddy {
        id: String,
        enabled: bool,
    },
    Files {
        id: String,
        library: bool,
        folders: Vec<String>,
        upload: bool,
    },
    #[cfg(target_os = "macos")]
    WorkbuddyLogin {},
    Revoke {
        id: String,
    },
    Certificate {
        ip: String,
    },
    ShowCertificates,
}

impl Request {
    // This allowlist is shared by the process pipe and the local control socket.
    // Lifecycle and certificate operations are always handled by DevLauncher.
    fn message(&self) -> Option<Value> {
        match self {
            Self::Status => Some(json!({"action":"status"})),
            Self::Refresh => Some(json!({"action":"refresh"})),
            Self::Pair {
                read_only,
                projects,
            } => Some(json!({"action":"pair", "readOnly":read_only, "projects":projects})),
            Self::CancelPair => Some(json!({"action":"cancelPair"})),
            Self::GuestPair {} => Some(json!({"action":"guestPair"})),
            Self::CancelGuestPair {} => Some(json!({"action":"cancelGuestPair"})),
            Self::Workbuddy { id, enabled } => {
                Some(json!({"action":"workbuddy","id":id,"enabled":enabled}))
            }
            Self::Files {
                id,
                library,
                folders,
                upload,
            } => Some(json!({
                "action":"files", "id":id, "library":library, "folders":folders, "upload":upload
            })),
            Self::Revoke { id } => Some(json!({"action":"revoke","id":id})),
            _ => None,
        }
    }
}

#[derive(Default)]
struct Runtime {
    tx: Option<channel::Sender<Value>>,
    done: Option<mpsc::Receiver<()>>,
    snapshot: Option<Value>,
    options: Option<Options>,
    error: Option<String>,
}

#[derive(Default, Clone)]
pub struct Remote(
    Arc<Mutex<Runtime>>,
    // Serialize mode changes without holding the synchronous child lock over I/O.
    Arc<tokio::sync::Mutex<()>>,
);

fn service_base(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if cfg!(debug_assertions) {
        Ok(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../codex-remote"))
    } else {
        Ok(app
            .path()
            .resource_dir()
            .map_err(|err| err.to_string())?
            .join("codex-remote"))
    }
}

#[cfg(target_os = "macos")]
fn workbuddy_login_script(base: &Path) -> Result<PathBuf, String> {
    use std::os::unix::fs::PermissionsExt;

    let script = base.join("登录 WorkBuddy.command");
    let info = script
        .symlink_metadata()
        .map_err(|_| "找不到 WorkBuddy 登录脚本，请检查 DevLauncher 版本")?;
    if !info.is_file() || info.permissions().mode() & 0o111 == 0 {
        return Err("WorkBuddy 登录脚本不可执行，请检查 DevLauncher 安装".into());
    }
    Ok(script)
}

fn executable(name: &str) -> Result<PathBuf, String> {
    let file = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.into()
    };
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .chain(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from))
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(&file))
        .find(|path| path.is_file())
        .ok_or_else(|| format!("未找到 {name}，请安装后重新启动 DevLauncher"))
}

fn file<'a>(path: &'a str, name: &str) -> Result<&'a str, String> {
    if !Path::new(path).is_absolute() || !Path::new(path).is_file() {
        return Err(format!("请填写有效的{name}文件绝对路径"));
    }
    Ok(path)
}

fn origin(input: &str) -> Result<String, String> {
    let url = tauri::Url::parse(input).map_err(|_| "请填写公网 HTTPS 地址")?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("请填写纯 HTTPS 域名和可选端口，去掉路径、账号、参数和片段".into());
    }
    Ok(url.origin().ascii_serialization())
}

fn program(path: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd
}

fn commands(base: &Path, options: &Options) -> Result<(Command, Option<Command>), String> {
    if options.port == 0 {
        return Err("端口范围是 1 到 65535".into());
    }
    if !base.join("dist/index.html").is_file() || !base.join("server/main.mjs").is_file() {
        return Err(
            "找不到 Codex 远程访问资源。开发环境请在 app 目录运行 npm run build:remote".into(),
        );
    }
    let mut node = program(executable("node")?);
    node.arg(base.join("server/main.mjs"))
        .current_dir(base)
        .args(["--managed", "--port", &options.port.to_string()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    if !options.codex.is_empty() {
        node.args(["--codex", file(&options.codex, "Codex")?]);
    }
    let mut proxy = None;
    match options.mode {
        Mode::Preview => {}
        Mode::Lan => {
            lan::address(&options.ip)?;
            node.args([
                "--listen",
                &options.ip,
                "--cert",
                file(&options.cert, "证书")?,
                "--key",
                file(&options.key, "私钥")?,
            ]);
        }
        Mode::Public => {
            node.args(["--origin", &origin(&options.origin)?]);
            if !options.frpc_config.is_empty() {
                let binary = if options.frpc.is_empty() {
                    executable("frpc")?
                } else {
                    PathBuf::from(file(&options.frpc, "frpc")?)
                };
                let config = Path::new(file(&options.frpc_config, "frpc 配置")?);
                let mut frpc = program(binary);
                frpc.arg("-c").arg(config);
                if let Some(dir) = config.parent() {
                    frpc.current_dir(dir);
                }
                proxy = Some(frpc);
            }
        }
    }
    Ok((node, proxy))
}

async fn manage(
    remote: Remote,
    mut service: Child,
    mut proxy: Option<Command>,
    mut control: channel::Receiver<Value>,
    done: mpsc::Sender<()>,
) {
    let mut output = BufReader::new(service.stdout.take().unwrap()).lines();
    let mut input = service.stdin.take().unwrap();
    let mut frpc: Option<Child> = None;
    let mut ready = false;
    let deadline = tokio::time::sleep(Duration::from_secs(40));
    tokio::pin!(deadline);
    let error = loop {
        tokio::select! {
            request = control.recv() => {
                let Some(request) = request else { break None };
                let line = format!("{request}\n");
                if !matches!(tokio::time::timeout(Duration::from_secs(2), input.write_all(line.as_bytes())).await, Ok(Ok(()))) {
                    break Some("本机服务未响应，请重新开启".into());
                }
            }
            _ = &mut deadline, if !ready => break Some("服务启动超时，请检查本机 Codex 和 Node.js".into()),
            _ = async { frpc.as_mut().unwrap().wait().await }, if frpc.is_some() => {
                break Some("frpc 已退出，远程访问已关闭。请检查独立配置和网络".into());
            }
            line = output.next_line() => {
                let Ok(Some(line)) = line else {
                    break Some("本机服务已退出，请检查 Node.js 版本（至少 22.13）与 Codex 配置".into());
                };
                let Ok(state) = serde_json::from_str::<Value>(&line) else { continue };
                if state["type"] == "error" {
                    break Some(state["message"].as_str().unwrap_or("服务异常").to_owned());
                }
                if state["type"] != "state" { continue }
                // Never forward an occupied port if the bridge failed to bind.
                if let Some(mut cmd) = proxy.take() {
                    frpc = match cmd.spawn() {
                        Ok(process) => Some(process),
                        Err(err) => break Some(format!("无法启动 frpc：{err}")),
                    };
                }
                ready = true;
                remote.0.lock().unwrap().snapshot = Some(state);
            }
        }
    };
    if let Some(mut frpc) = frpc {
        let _ = frpc.kill().await;
    }
    // The managed server treats EOF as stop, even on abrupt desktop shutdown.
    drop(input);
    if tokio::time::timeout(Duration::from_secs(2), service.wait())
        .await
        .is_err()
    {
        let _ = service.kill().await;
    }
    let mut runtime = remote.0.lock().unwrap();
    runtime.error = if runtime.tx.is_some() { error } else { None };
    runtime.done = None;
    runtime.tx = None;
    runtime.snapshot = None;
    let _ = done.send(());
}

pub fn shutdown(remote: &Remote) {
    let done = {
        let mut runtime = remote.0.lock().unwrap();
        runtime.tx = None;
        runtime.done.take()
    };
    if let Some(done) = done {
        let _ = done.recv_timeout(Duration::from_secs(5));
    }
}

fn suggested_ip() -> Option<String> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    // Route selection only. No datagram is sent.
    socket.connect("192.0.2.1:9").ok()?;
    let ip = socket.local_addr().ok()?.ip().to_string();
    lan::address(&ip).ok().map(|_| ip)
}

fn suggested_frpc(data_dir: &Path) -> Option<Value> {
    let dir = data_dir.join("DevLauncher/codex-remote/frp");
    let bin = dir.join(if cfg!(windows) { "frpc.exe" } else { "frpc" });
    let config = ["frpc.ini", "frpc.toml"]
        .map(|name| dir.join(name))
        .into_iter()
        .find(|path| path.is_file())?;
    if !bin.is_file() {
        return None;
    }
    let mut preset = json!({"frpc":bin,"frpcConfig":config});
    let path = dir.join("origin.txt");
    if std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= 300) {
        if let Ok(text) = std::fs::read_to_string(path) {
            let origin = text.trim();
            if tauri::Url::parse(origin).is_ok_and(|url| {
                url.origin().ascii_serialization() == origin
                    && origin.starts_with("https://codex-remote.")
            }) {
                preset["origin"] = json!(origin);
            }
        }
    }
    Some(preset)
}

fn can_manage_remote(label: &str) -> bool {
    matches!(label, "main" | crate::builtins::codexremote::LABEL)
}

// Separate from the service lock so downloading an optional accelerator cannot
// block stop, revoke, pairing or ordinary HTTPS requests.
#[tauri::command]
pub async fn codex_lan_acceleration(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    install: bool,
) -> Result<Value, String> {
    if !cfg!(target_os = "macos") || !can_manage_remote(window.label()) {
        return Err("仅允许从 Mac 远程访问设置管理直连组件".into());
    }
    static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = if install {
        Some(INSTALL.try_lock().map_err(|_| "正在安装直连组件，请稍后重试")?)
    } else {
        None
    };
    let base = service_base(&app)?;
    let mut node = program(executable("node").map_err(|_| "请先安装 Node.js 22.13 或更高版本")?);
    node.current_dir(&base)
        .arg(base.join("server/acceleration.mjs"))
        .arg(if install { "install" } else { "status" })
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = tokio::time::timeout(
        Duration::from_secs(if install { 105 } else { 6 }),
        node.output(),
    )
    .await
    .map_err(|_| "直连组件操作超时")?
    .map_err(|_| "无法启动直连组件管理程序")?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        return Err(detail.lines().find(|line| line.contains("直连"))
            .unwrap_or("直连组件暂不可用，请检查 Node.js 版本").chars().take(120).collect());
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "未能读取直连组件状态".into())
}

#[tauri::command]
pub async fn codex_shared_request(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    path: String,
    body: Option<Value>,
) -> Result<Value, String> {
    if window.label() != crate::builtins::codexremote::SHARED_LABEL {
        return Err("仅允许本机共享会话窗口操作".into());
    }
    #[cfg(target_os = "macos")]
    {
        let home = app.path().home_dir().map_err(|err| err.to_string())?;
        background::workspace(&home, path, body).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, path, body);
        Err("共享会话需要 macOS 后台服务".into())
    }
}

#[tauri::command]
pub async fn codex_remote_control(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    remote: tauri::State<'_, Remote>,
    request: Request,
) -> Result<Value, String> {
    if !can_manage_remote(window.label()) {
        return Err("仅允许从设置或 Codex 远程访问窗口管理服务".into());
    }
    let storage = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("codex-remote");
    match request {
        #[cfg(target_os = "macos")]
        Request::WorkbuddyLogin {} => {
            // The trusted desktop window may only open this bundled script.
            // Login never traverses the phone API or background control socket.
            let script = workbuddy_login_script(&service_base(&app)?)?;
            open::with(script, "/System/Applications/Utilities/Terminal.app")
                .map_err(|e| format!("无法打开 WorkBuddy 登录终端，{e}"))?;
            return Ok(Value::Null);
        }
        Request::Certificate { ip } => {
            return tauri::async_runtime::spawn_blocking(move || lan::generate(&storage, &ip))
                .await
                .map_err(|e| e.to_string())?;
        }
        Request::ShowCertificates => {
            open::that(storage.join("public")).map_err(|e| e.to_string())?;
            return Ok(Value::Null);
        }
        _ => {}
    }
    let _operation = remote.1.lock().await;
    #[cfg(target_os = "macos")]
    {
        let manual = remote.0.lock().unwrap().done.is_some();
        if !manual {
            let home = app.path().home_dir().map_err(|err| err.to_string())?;
            if let Some(result) =
                background::dispatch(&home, &service_base(&app)?, &request).await?
            {
                return Ok(result);
            }
        } else if matches!(
            request,
            Request::EnableBackground | Request::DisableBackground
        ) {
            return Err("请先关闭手动启动的服务".into());
        }
    }
    let mut runtime = remote.0.lock().unwrap();
    match request {
        Request::Status => {}
        #[cfg(target_os = "macos")]
        Request::EnableBackground | Request::DisableBackground => runtime.error = None,
        Request::Start { options } => {
            if runtime.done.is_some() {
                return Err("服务正在运行或关闭中".into());
            }
            let base = service_base(&app)?;
            let (mut node, frpc) = commands(&base, &options)?;
            let service = node
                .spawn()
                .map_err(|err| format!("无法启动 Node.js：{err}"))?;
            let (tx, control) = channel::channel(16);
            let (signal, done) = mpsc::channel();
            runtime.tx = Some(tx);
            runtime.done = Some(done);
            runtime.error = None;
            runtime.options = Some(options);
            tauri::async_runtime::spawn(manage(
                remote.inner().clone(),
                service,
                frpc,
                control,
                signal,
            ));
        }
        Request::Stop => {
            runtime.tx = None;
        }
        Request::Pair { .. }
        | Request::CancelPair
        | Request::GuestPair {}
        | Request::CancelGuestPair {}
        | Request::Workbuddy { .. }
        | Request::Files { .. }
        | Request::Revoke { .. }
        | Request::Refresh => {
            let message = if matches!(request, Request::Refresh) {
                json!({"action":"status"})
            } else {
                request.message().ok_or("无法识别控制请求")?
            };
            if runtime.snapshot.is_none() {
                return Err("请先开启服务".into());
            }
            runtime
                .tx
                .as_ref()
                .ok_or("服务正在关闭")?
                .try_send(message)
                .map_err(|_| "服务忙，请重试")?;
        }
        _ => unreachable!(),
    }
    Ok(json!({
        "running": runtime.done.is_some(),
        "stopping": runtime.done.is_some() && runtime.tx.is_none(),
        "error": runtime.error,
        "state": runtime.snapshot,
        "options": runtime.options,
        "background": if cfg!(target_os = "macos") && runtime.done.is_none() {
            Some(json!({"installed":false}))
        } else { None },
        "suggestedIp": if runtime.done.is_none() { suggested_ip() } else { None },
        "suggestedFrpc": if runtime.done.is_none() { app.path().data_dir().ok().and_then(|dir| suggested_frpc(&dir)) } else { None },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_settings_and_the_builtin_can_manage_remote_access() {
        assert!(can_manage_remote("main"));
        assert!(can_manage_remote("codexremote"));
        for label in [
            "search",
            "plugin-host",
            "operations",
            "codexremote-preview",
            "codexshared",
        ] {
            assert!(!can_manage_remote(label), "{label}");
        }
    }

    #[test]
    fn cancel_pair_is_distinct_from_stopping_the_service() {
        let request = serde_json::from_value::<Request>(json!({"action":"cancelPair"})).unwrap();
        assert!(matches!(request, Request::CancelPair));
    }

    #[test]
    fn guest_pairing_actions_are_separate_and_have_no_project_scope() {
        for action in ["guestPair", "cancelGuestPair"] {
            let packet = json!({ "action": action });
            let request = serde_json::from_value::<Request>(packet.clone()).unwrap();
            assert_eq!(request.message(), Some(packet));
            for field in ["projects", "readOnly", "guest", "autoRenew"] {
                let mut invalid = json!({ "action": action });
                invalid[field] = json!(true);
                assert!(serde_json::from_value::<Request>(invalid).is_err());
            }
        }
    }

    #[test]
    fn file_access_requires_one_device_and_an_explicit_scope() {
        for packet in [
            json!({"action":"files","id":"phone","library":true,"folders":["/项目"],"upload":false}),
            json!({"action":"files","id":"phone","library":false,"folders":[],"upload":true}),
            json!({"action":"files","id":"phone","library":false,"folders":[],"upload":false}),
        ] {
            let request = serde_json::from_value::<Request>(packet.clone()).unwrap();
            assert_eq!(request.message(), Some(packet));
        }
        let packet =
            json!({"action":"files","id":"phone","library":true,"folders":[],"upload":true});
        for field in ["id", "library", "folders", "upload"] {
            let mut invalid = packet.clone();
            invalid.as_object_mut().unwrap().remove(field);
            assert!(serde_json::from_value::<Request>(invalid).is_err());
        }
        for (key, value) in [
            ("folders", json!([false])),
            ("upload", json!("true")),
            ("readOnly", json!(false)),
            ("inbox", json!("/tmp")),
        ] {
            let mut invalid = packet.clone();
            invalid[key] = value;
            assert!(serde_json::from_value::<Request>(invalid).is_err());
        }
    }

    #[test]
    fn workbuddy_permission_only_targets_one_paired_device() {
        for enabled in [false, true] {
            let packet = json!({"action":"workbuddy","id":"phone","enabled":enabled});
            let request = serde_json::from_value::<Request>(packet.clone()).unwrap();
            assert_eq!(request.message(), Some(packet));
        }
        for packet in [
            json!({"action":"workbuddy","enabled":true}),
            json!({"action":"workbuddy","id":"phone","enabled":"true"}),
            json!({"action":"workbuddy","id":"phone","enabled":true,"readOnly":false}),
        ] {
            assert!(serde_json::from_value::<Request>(packet).is_err());
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn workbuddy_login_is_local_and_only_accepts_the_fixed_executable() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let packet = json!({"action":"workbuddyLogin"});
        let request = serde_json::from_value::<Request>(packet).unwrap();
        assert!(request.message().is_none());
        assert!(serde_json::from_value::<Request>(
            json!({"action":"workbuddyLogin","path":"/tmp/other.command"})
        )
        .is_err());
        let base = tempfile::tempdir().unwrap();
        let path = base.path().join("登录 WorkBuddy.command");
        assert!(workbuddy_login_script(base.path()).is_err());
        symlink("/bin/sh", &path).unwrap();
        assert!(workbuddy_login_script(base.path()).is_err());
        std::fs::remove_file(&path).unwrap();
        std::fs::write(&path, "").unwrap();
        assert!(workbuddy_login_script(base.path()).is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(workbuddy_login_script(base.path()).unwrap(), path);
    }

    #[test]
    fn public_endpoint_is_an_https_origin() {
        assert_eq!(
            origin("https://Example.org:8443/").unwrap(),
            "https://example.org:8443"
        );
        for bad in [
            "http://example.org",
            "https://user@host",
            "https://example.org/a",
            "https://example.org/?secret",
            "https://example.org#pair",
        ] {
            assert!(origin(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn frpc_preset_requires_both_files_in_the_dedicated_folder() {
        let base = tempfile::tempdir().unwrap();
        let dir = base.path().join("DevLauncher/codex-remote/frp");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("frpc.ini"), "").unwrap();
        assert!(suggested_frpc(base.path()).is_none());
        std::fs::write(
            dir.join(if cfg!(windows) { "frpc.exe" } else { "frpc" }),
            "",
        )
        .unwrap();
        assert_eq!(
            suggested_frpc(base.path()).unwrap()["frpcConfig"],
            json!(dir.join("frpc.ini"))
        );
    }

    #[tokio::test]
    async fn managed_service_receives_pair_over_stdin_and_exits_on_eof() {
        let remote = Remote::default();
        let mut node = program(executable("node").unwrap());
        node.args(["-e", r#"
          require('node:readline').createInterface({input: process.stdin})
            .on('line', request => console.log(JSON.stringify({ type: 'state', received: JSON.parse(request) })))
        "#]).stdin(Stdio::piped()).stdout(Stdio::piped());
        let (tx, rx) = channel::channel(2);
        let (signal, done) = mpsc::channel();
        let task = tokio::spawn(manage(
            remote.clone(),
            node.spawn().unwrap(),
            None,
            rx,
            signal,
        ));
        let pair = json!({"action":"pair","readOnly":true,"projects":["demo"]});
        tx.send(pair.clone()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let state = remote.0.lock().unwrap().snapshot.clone();
                if let Some(state) = state {
                    assert_eq!(state["received"], pair);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        drop(tx);
        tokio::time::timeout(Duration::from_secs(3), task)
            .await
            .unwrap()
            .unwrap();
        done.try_recv().unwrap();
        assert!(remote.0.lock().unwrap().snapshot.is_none());
    }
}
