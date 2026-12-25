//! Local-only lifecycle and pairing control. No management API is exposed over HTTP.
#[cfg(target_os = "macos")]
mod background;
#[cfg(any(target_os = "macos", windows))]
mod computer;
#[cfg(target_os = "macos")]
pub(crate) mod quick;
#[cfg(windows)]
mod windows;
#[cfg(any(target_os = "macos", windows))]
const PAIRED_MINUTES: u64 = 7 * 24 * 60;
#[cfg(any(target_os = "macos", windows))]
mod cloud;
mod lan;
mod server;
use server::portal;
pub(crate) fn load_server() {
    let _ = server::current();
}
#[cfg(target_os = "macos")]
pub(crate) mod native;
#[cfg(any(target_os = "macos", windows))]
pub(crate) mod office;
#[cfg(any(target_os="macos",windows))]
mod office_ai;
#[cfg(any(target_os = "macos", windows))]
mod office_files;
#[cfg(any(target_os = "macos", windows))]
mod file_policy;
#[cfg(windows)]
pub(crate) mod windows_files;
#[cfg(any(target_os = "macos", windows))]
mod office_store;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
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
// Persisted login configurations can have obsolete optional fields.
#[serde(rename_all = "camelCase")]
pub struct Options {
    #[serde(default)]
    native: bool,
    #[serde(default)]
    login: bool,
    mode: Mode,
    port: u16,
    origin: String,
    ip: String,
    cert: String,
    key: String,
    codex: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopPurpose {
    Files,
    Chat,
    Desktop,
    Pair,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum ConnectCommand {
    Join {
        name: String,
        code: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        password: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        temporary: Option<bool>,
    },
    JoinSetup { password: String },
    JoinPassword { password: String },
    JoinShow,
    JoinDisable,
    SetDesktopApprover { id: String, on: bool },
    SetApprover { id: String, on: bool },
    Invite,
    Link { id: String },
    Approve { id: String },
    Revoke { id: String },
    Favorite { id: String, on: bool },
    RouteRequest { id: String, purpose: DesktopPurpose },
    RouteApprove { id: String },
    RouteOpen { id: String },
    RouteClose { id: String },
    Refresh,
    Leave,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    Connect {
        command: ConnectCommand,
    },
    Status,
    Refresh,
    #[cfg(target_os = "macos")]
    RepairBackground,
    #[cfg(target_os = "macos")]
    UpdateBackground,
    #[cfg(any(target_os = "macos", windows))]
    EnableBackground,
    #[cfg(any(target_os = "macos", windows))]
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
    GroupPair,
    CancelGroupPair,
    GuestPair {},
    CancelGuestPair {},
    Codex {
        id: String,
        enabled: bool,
    },
    DropTargets,
    CancelDrop {
        id: String,
        reference: String,
    },
    DropFile {
        id: String,
        #[serde(rename = "fileId")]
        file_id: i64,
        #[serde(skip)]
        path: Option<String>,
    },
    Desktop {
        id: String,
        enabled: bool,
        minutes: Option<u64>,
        #[serde(skip)]
        invitation: Option<Value>,
    },
    Files {
        id: String,
        library: bool,
        folders: Vec<String>,
        upload: bool,
    },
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
            Self::Connect { command } => {
                let mut message = json!(command);
                if message["temporary"] == true {
                    message["clientPid"] = json!(std::process::id());
                }
                message["action"] = json!("connect");
                Some(message)
            }
            Self::Codex { id, enabled } => Some(json!({"action":"codex","id":id,"enabled":enabled})),
            Self::DropTargets => None,
            Self::CancelDrop { id, reference } => {
                Some(json!({"action":"cancelDrop","id":id,"reference":reference}))
            }
            Self::DropFile { id, file_id, path } => {
                Some(json!({"action":"dropFile","id":id,"fileId":file_id,"path":path.as_ref()?}))
            }
            Self::Desktop {
                id,
                enabled,
                minutes,
                invitation,
            } => {
                let mut msg = json!({"action":"desktop","id":id,"enabled":enabled});
                if *enabled {
                    if let Some(minutes) = minutes {
                        msg["minutes"] = json!(minutes);
                    }
                    let grant = invitation.as_ref()?;
                    for key in ["port", "instance", "token"] {
                        msg[key] = grant[key].clone();
                    }
                }
                Some(msg)
            }
            Self::Status => Some(json!({"action":"status"})),
            Self::Refresh => Some(json!({"action":"refresh"})),
            Self::Pair {
                read_only,
                projects,
            } => Some(json!({"action":"pair", "readOnly":read_only, "projects":projects})),
            Self::GroupPair => Some(json!({"action":"groupPair"})),
            Self::CancelGroupPair => Some(json!({"action":"cancelGroupPair"})),
            Self::CancelPair => Some(json!({"action":"cancelPair"})),
            Self::GuestPair {} => Some(json!({"action":"guestPair"})),
            Self::CancelGuestPair {} => Some(json!({"action":"cancelGuestPair"})),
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
    #[cfg(windows)]
    cloud: bool,
    #[cfg(windows)]
    replies: windows::Replies,
    tx: Option<channel::Sender<Value>>,
    done: Option<mpsc::Receiver<()>>,
    snapshot: Option<Value>,
    drop_reply: Option<(String, tokio::sync::oneshot::Sender<bool>)>,
    options: Option<Options>,
    error: Option<String>,
}

#[derive(Default, Clone)]
pub struct Remote(
    Arc<Mutex<Runtime>>,
    // Serialize mode changes without holding the synchronous child lock over I/O.
    Arc<tokio::sync::Mutex<()>>,
    Arc<Mutex<HashMap<String, crate::builtins::remotedesk::Host>>>,
    #[cfg(target_os = "macos")] Arc<tokio::sync::Notify>,
);

#[cfg(target_os = "macos")]
pub(crate) fn restore(app: &tauri::AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let (Ok(home), Ok(base)) = (app.path().home_dir(), service_base(&app)) {
            let remote = app.state::<Remote>();
            let _lock = remote.1.lock().await;
            if let Err(e) = background::configure(&home, &base, "migrate").await {
                eprintln!("远程办公后台升级暂缓，{e}");
            }
        }
        quick::restore_at_launch(&app);
    });
}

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

fn office_command() -> Result<Command, String> {
    let mut cmd = program(std::env::current_exe().map_err(|e| e.to_string())?);
    cmd.arg("--office-pipe")
        .env("DEVLAUNCHER_SERVER_PROFILE",server::current().map_or("", |cfg| &cfg.profile));
    Ok(cmd)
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

fn forwarded_origin(input: &str) -> Result<String, String> {
    let url = origin(input)?;
    if url == portal() {
        return Err("请通过远程办公后台连接云端入口".into());
    }
    Ok(url)
}

fn service_command(base: &Path, options: &Options) -> Result<Command, String> {
    if options.port == 0 {
        return Err("端口范围是 1 到 65535".into());
    }
    if !base.join("dist/index.html").is_file() {
        return Err("找不到远程办公资源。开发环境请在 app 目录运行 npm run build:remote".into());
    }
    let mut worker = office_command()?;
    worker
        .current_dir(base)
        .args(["--managed", "--port", &options.port.to_string()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    if !options.codex.is_empty() {
        worker.args(["--codex", file(&options.codex, "Codex")?]);
    }
    match options.mode {
        Mode::Preview => {}
        Mode::Lan => {
            lan::address(&options.ip)?;
            worker.args([
                "--listen",
                &options.ip,
                "--cert",
                file(&options.cert, "证书")?,
                "--key",
                file(&options.key, "私钥")?,
            ]);
        }
        Mode::Public => {
            worker.args(["--origin", &forwarded_origin(&options.origin)?]);
        }
    }
    Ok(worker)
}

async fn manage(
    #[cfg(windows)] app: Option<tauri::AppHandle>,
    remote: Remote,
    mut service: Child,
    mut control: channel::Receiver<Value>,
    done: mpsc::Sender<()>,
) {
    let mut output = BufReader::new(service.stdout.take().unwrap()).lines();
    let mut input = service.stdin.take().unwrap();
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
            _ = &mut deadline, if !ready => break Some("远程办公服务启动超时".into()),
            line = output.next_line() => {
                let Ok(Some(line)) = line else {
                    break Some("远程办公服务已退出，请检查本机配置".into());
                };
                let Ok(state) = serde_json::from_str::<Value>(&line) else { continue };
                if state["type"] == "error" {
                    break Some(state["message"].as_str().unwrap_or("服务异常").to_owned());
                }
                if state["type"] == "ack" || state["type"] == "rejected" {
                    let mut runtime=remote.0.lock().unwrap();
                    #[cfg(windows)]
                    windows::resolve(&mut runtime, &state);
                    if runtime.drop_reply.as_ref().is_some_and(|(id,_)|state["controlId"]==id.as_str()) {
                        if let Some((_,tx))=runtime.drop_reply.take() {
                            let _=tx.send(state["type"]=="ack");
                        }
                    }
                    continue;
                }
                if state["type"] != "state" { continue }
                let mut runtime = remote.0.lock().unwrap();
                #[cfg(windows)]
                if runtime.cloud && !ready {
                    if let Some(app) = &app { windows::restore(app.clone(), remote.clone(), &state); }
                }
                ready = true;
                runtime.snapshot = Some(state);
            }
        }
    };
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
    #[cfg(windows)]
    {
        runtime.cloud = false;
        runtime.replies.clear();
    }
    runtime.done = None;
    runtime.tx = None;
    runtime.snapshot = None;
    runtime.drop_reply = None;
    let _ = done.send(());
}

pub fn shutdown(remote: &Remote) {
    remote.2.lock().unwrap().clear();
    #[cfg(target_os = "macos")]
    native::shutdown();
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

pub(crate) fn can_manage_remote(label: &str) -> bool {
    matches!(label, "main" | crate::builtins::remotedesk::LABEL)
}

// The webview selects a session, never a URL. The short-lived code travels
// only from the private broker to the dedicated session window's fragment.
#[cfg(any(target_os = "macos", windows, test))]
fn take_route_url(state: &mut Value, expected: &str) -> Option<String> {
    let handoff = state.as_object_mut()?.remove("routeHandoff")?;
    let field = |name: &str, size: usize| {
        handoff[name].as_str().filter(|s| {
            s.len() == size
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
    };
    let id = field("id", 22)?;
    let code = field("code", 43)?;
    let target = field("target", 22)?;
    let purpose = handoff["purpose"].as_str()?;
    if id != expected || !matches!(purpose, "pair" | "desktop" | "files" | "chat") {
        return None;
    }
    let group = &state["connect"];
    let row = group["routes"]["outgoing"]
        .as_array()?
        .iter()
        .find(|r| r["id"] == id)?;
    if group["online"] != true
        || group["pending"] == true
        || !group["id"].is_string()
        || row["source"] != group["id"]
        || row["target"] != target
        || row["purpose"] != purpose
        || row["approved"] != true
        || row["redeemed"] != false
    {
        return None;
    }
    let path = if matches!(purpose, "files" | "chat") { "/" } else { "/desktop/" };
    Some(format!(
        "{}{path}#route={id}.{code}.{target}.{purpose}", server::current()?.remote
    ))
}

#[tauri::command]
pub async fn codex_shared_request(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    path: String,
    body: Option<Value>,
) -> Result<Value, String> {
    if window.label() != crate::builtins::remotedesk::SHARED_LABEL {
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
pub async fn configure_remote_server(
    window: tauri::WebviewWindow,
    address: String,
    save: bool,
) -> Result<Value, String> {
    if !can_manage_remote(window.label()) {
        return Err("unsupported window".into());
    }
    let origin = server::origin(&address).ok_or("address")?;
    tauri::async_runtime::spawn_blocking(move || -> Result<Value, String> {
        use std::io::Read;
        let response = ureq::AgentBuilder::new()
            .try_proxy_from_env(false)
            .https_only(true)
            .redirects(0)
            .timeout(Duration::from_secs(10))
            .build()
            .get(&format!("{origin}/.well-known/devlauncher.json"))
            .call()
            .map_err(|_| "connection")?;
        if response.status() != 200 {
            return Err("response".into());
        }
        let mut bytes = Vec::new();
        response.into_reader().take(8193).read_to_end(&mut bytes).map_err(|_| "connection")?;
        if bytes.len() > 8192 {
            return Err("response".into());
        }
        let cfg = server::discovered(&origin, &bytes).ok_or("response")?;
        if save {
            let path = std::env::home_dir().ok_or("write")?.join(".devlauncher/server.json");
            crate::config::atomic_write(&path, &bytes).map_err(|_| "write")?;
        }
        Ok(json!({"origin":origin, "turn":cfg.turn_enabled}))
    }).await.map_err(|_| "connection".to_string())?
}

#[tauri::command]
pub async fn codex_remote_control(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    remote: tauri::State<'_, Remote>,
    request: Request,
) -> Result<Value, String> {
    // Launcher windows may address a single indexed file, never inspect service
    // options, pairing tokens, folder grants or arbitrary paths.
    #[cfg(target_os = "macos")]
    if matches!(
        request,
        Request::DropTargets | Request::DropFile { .. } | Request::CancelDrop { .. }
    ) {
        if !matches!(window.label(), "filehub" | "search" | "island") {
            return Err("此窗口不支持发送文件".into());
        }
        let _operation = remote.1.lock().await;
        let status = dispatch_request(&app, remote.inner(), Request::Status).await?;
        let state = &status["state"];
        let supported = state["fileDropSupported"] == true;
        let receipts = state["dropReceipts"] == true;
        let devices: Vec<_> = state["devices"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|d| d["guest"] != true && (d["desktopOnly"] != true || d["groupFiles"] == true) && d["projects"].as_array().is_some_and(Vec::is_empty))
            .map(|d| json!({"id":d["id"],"name":d["name"],"lastSeen":d["lastSeen"],"delivery":d["delivery"]}))
            .collect();
        if let Request::DropFile { ref id, .. } | Request::CancelDrop { ref id, .. } = request {
            if !supported || !devices.iter().any(|d| d["id"] == id.as_str()) {
                return Err("请更新远程服务并重新选择个人设备".into());
            }
            let request = match request {
                Request::DropFile { id, file_id, .. } => {
                    let file = crate::filehub::phone_file(&window, file_id).await?;
                    let path = Some(file.to_str().ok_or("文件名无效")?.to_owned());
                    Request::DropFile { id, file_id, path }
                }
                Request::CancelDrop { .. } if receipts => request,
                _ => return Err("请先更新后台服务".into()),
            };
            // Manual compatibility mode uses a pipe. Wait for this exact
            // offer to be accepted, without stopping the service on rejection.
            let pending = {
                let mut runtime = remote.0.lock().unwrap();
                if let Some(queue) = runtime.tx.as_ref() {
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    let key = format!("{:032x}", rand::random::<u128>());
                    let mut msg = request.message().ok_or("文件不可用")?;
                    msg["controlId"] = json!(key);
                    queue.try_send(msg).map_err(|_| "服务忙，请重试")?;
                    runtime.drop_reply = Some((key, tx));
                    Some(rx)
                } else {
                    None
                }
            };
            if let Some(rx) = pending {
                if !matches!(
                    tokio::time::timeout(Duration::from_secs(5), rx).await,
                    Ok(Ok(true))
                ) {
                    return Err("未能确认发送，请刷新手机页面".into());
                }
            } else {
                dispatch_request(&app, remote.inner(), request).await?;
            }
            return Ok(Value::Null);
        }
        return Ok(
            json!({"running":status["running"],"supported":supported,"receipts":receipts,"devices":devices}),
        );
    }
    if !can_manage_remote(window.label()) {
        return Err("仅允许从设置或远程办公窗口管理服务".into());
    }
    // Directory requests are isolated from the desktop grant lock. A slow
    // cloud request must never block the local emergency stop.
    if matches!(request, Request::Connect { .. }) {
        #[cfg(any(target_os = "macos", windows))]
        {
            let mut result = computer::directory(&app, remote.inner(), &request).await?;
            if let Request::Connect {
                command: ConnectCommand::RouteOpen { id },
            } = &request
            {
                computer::open(&app, &mut result["state"], id)?;
            }
            #[cfg(target_os = "macos")]
            quick::notify(&app);
            return Ok(renderer_status(result));
        }
        #[cfg(not(any(target_os = "macos", windows)))]
        return Err("设备组需要 macOS 或 Windows".into());
    }
    let storage = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("codex-remote");
    match request {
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
    let changed = matches!(request, Request::Desktop { .. } | Request::Revoke { .. });
    // The ordinary IPC endpoint only issues temporary grants. Pairing-bound
    // access requires a separately confirmed shortcut on this Mac.
    if let Request::Desktop {
        enabled: true,
        minutes,
        ..
    } = &request
    {
        if !cfg!(windows) || *minutes != Some(10080) {
            desktop_duration(minutes.unwrap_or(15)).ok_or("无效的远控时长")?;
        }
    }
    let require_https =
        cfg!(target_os = "macos") && window.label() == crate::builtins::remotedesk::LABEL;
    let result = manage_locked(&app, remote.inner(), request, require_https).await?;
    #[cfg(target_os = "macos")]
    if changed {
        quick::notify(&app);
    }
    #[cfg(target_os = "macos")]
    {
        let mut output = result;
        output["quick"] = quick::summary_for_settings(&app, &output);
        Ok(renderer_status(output))
    }
    #[cfg(not(target_os = "macos"))]
    Ok(renderer_status(result))
}

fn renderer_status(mut result: Value) -> Value {
    if result.is_object() {
        result["remoteOrigin"] = json!(server::current().map(|cfg| &cfg.remote));
    }
    if let Some(state) = result.get_mut("state").and_then(Value::as_object_mut) {
        state.remove("storeOrigin");
        state.remove("serverProfile");
    }
    result
}

// All callers hold Remote.1 through eligibility checks, host setup and grant publication.
async fn manage_locked(
    app: &tauri::AppHandle,
    remote: &Remote,
    mut request: Request,
    require_https: bool,
) -> Result<Value, String> {
    let mut staged = None;
    if let Request::Desktop {
        id,
        enabled: true,
        minutes,
        invitation,
    } = &mut request
    {
        let status = dispatch_request(app, remote, Request::Status).await?;
        if require_https && desktop_origin(&status).is_none() {
            return Err("请先开启公网 HTTPS 服务".into());
        }
        if !can_share_desktop(&status["state"], id) {
            return Err("请更新后台服务，并选择拥有全部项目操作权限的个人设备".into());
        }
        if status["state"]["desktopMultiGrant"] != true
            && status["state"]["devices"]
                .as_array()
                .is_some_and(|devices| {
                    devices
                        .iter()
                        .any(|d| d["desktop"] == true && d["id"] != id.as_str())
                })
        {
            return Err("请更新后台服务后再授权多台设备".into());
        }
        let ttl = match minutes.unwrap_or(15) {
            #[cfg(target_os = "macos")]
            PAIRED_MINUTES => quick::pairing_ttl(app, &status, id)?,
            #[cfg(windows)]
            PAIRED_MINUTES => windows::trust_duration(&status["state"], id)?,
            m => {
                #[cfg(target_os = "macos")]
                quick::check_temporary(app, &status, id)?;
                desktop_duration(m).ok_or("无效的远控时长")?
            }
        };
        if status["state"]["desktopDurations"] != true {
            if ttl != Duration::from_secs(900) {
                return Err("请更新后台服务后再选择远控时长".into());
            }
            *minutes = None;
        }
        let host = crate::builtins::remotedesk::Host::phone(app.clone(), ttl).await?;
        *invitation = Some(host.invitation());
        staged = Some((id.clone(), host));
    }
    // Stopping must work even when the gateway has become unresponsive.
    let old = {
        let mut current = remote.2.lock().unwrap();
        current.retain(|_, host| host.running());
        match &request {
            #[cfg(windows)]
            Request::DisableBackground => current.drain().map(|(_, host)| host).collect(),
            Request::Stop => current.drain().map(|(_, host)| host).collect::<Vec<_>>(),
            #[cfg(target_os = "macos")]
            Request::RepairBackground | Request::DisableBackground | Request::UpdateBackground => {
                current.drain().map(|(_, host)| host).collect()
            }
            Request::Desktop {
                id, enabled: false, ..
            }
            | Request::Revoke { id } => current.remove(id).into_iter().collect(),
            _ => vec![],
        }
    };
    for host in old {
        host.stop().await;
    }
    #[cfg(target_os = "macos")]
    let saved = quick::on_stop(app, &request);
    let result = dispatch_request(app, remote, request).await?;
    #[cfg(target_os = "macos")]
    saved?;
    if let Some((id, next)) = staged {
        let previous = remote.2.lock().unwrap().insert(id, next);
        if let Some(host) = previous {
            host.stop().await;
        }
    }
    Ok(result)
}

fn desktop_origin(status: &Value) -> Option<String> {
    if status["running"] != true || status["stopping"] == true {
        return None;
    }
    origin(status["state"]["url"].as_str()?).ok()
}

fn desktop_duration(minutes: u64) -> Option<Duration> {
    matches!(minutes, 15 | 60 | 240).then(|| Duration::from_secs(minutes * 60))
}

fn can_share_desktop(state: &Value, id: &str) -> bool {
    state["desktopSupported"] == true
        && !id.is_empty()
        && state["devices"].as_array().is_some_and(|devices| {
            devices.iter().any(|d| {
                d["id"] == id
                    && d["readOnly"] == false
                    && d["guest"] != true
                    && (d["projects"].is_null()
                        || d["projects"].as_array().is_some_and(Vec::is_empty))
            })
        })
}

fn launch_managed(
    _app: &tauri::AppHandle,
    remote: &Remote,
    runtime: &mut Runtime,
    worker: &mut Command,
    options: Option<Options>,
) -> Result<(), String> {
    let service = worker
        .spawn()
        .map_err(|err| format!("无法启动远程办公服务：{err}"))?;
    let (tx, control) = channel::channel(16);
    let (signal, done) = mpsc::channel();
    runtime.tx = Some(tx);
    runtime.done = Some(done);
    runtime.error = None;
    #[cfg(windows)]
    {
        runtime.cloud = options.is_none();
    }
    runtime.options = options;
    tauri::async_runtime::spawn(manage(
        #[cfg(windows)]
        Some(_app.clone()),
        remote.clone(),
        service,
        control,
        signal,
    ));
    Ok(())
}

async fn dispatch_request(
    app: &tauri::AppHandle,
    remote: &Remote,
    request: Request,
) -> Result<Value, String> {
    #[cfg(target_os = "macos")]
    {
        let manual = remote.0.lock().unwrap().done.is_some();
        if !manual {
            let home = app.path().home_dir().map_err(|err| err.to_string())?;
            let request = &request;
            let message = match request {
                Request::Codex { id, enabled } => {
                    json!({"action":"codex","id":id,"enabled":enabled})
                }
                Request::RepairBackground => json!({"action":"repair"}),
                Request::Stop => json!({"action":"stop"}),
                _ => request.message().unwrap_or(json!({"action":"busy"})),
            };
            let root = home.clone();
            if let Some(value) =
                tauri::async_runtime::spawn_blocking(move || native::dispatch(&root, message))
                    .await
                    .map_err(|e| e.to_string())??
            {
                return Ok(value);
            }
            if matches!(request, Request::RepairBackground) {
                return Err("未启用原生后台服务".into());
            }
            if let Some(result) = background::dispatch(&home, &service_base(app)?, request).await? {
                return Ok(result);
            }
            if let Request::Start { options } = request {
                if options.native {
                    let options = options.clone();
                    return tauri::async_runtime::spawn_blocking(move || {
                        native::start(&home, options)
                    })
                    .await
                    .map_err(|e| e.to_string())?;
                }
            }
        } else if matches!(
            request,
            Request::UpdateBackground
                | Request::EnableBackground
                | Request::DisableBackground
                | Request::RepairBackground
        ) {
            return Err("请先关闭手动启动的服务".into());
        }
    }
    #[cfg(windows)]
    if !matches!(request, Request::Status)
        && request.message().is_some()
        && remote.0.lock().unwrap().cloud
    {
        return windows::send(remote, &request).await;
    }
    let mut runtime = remote.0.lock().unwrap();
    match request {
        Request::Status => {}
        #[cfg(windows)]
        Request::EnableBackground => {
            if runtime.done.is_some() {
                return Err("服务正在运行或关闭中".into());
            }
            let mut worker = windows::command(&service_base(app)?)?;
            launch_managed(app, remote, &mut runtime, &mut worker, None)?;
        }
        #[cfg(windows)]
        Request::DisableBackground => {
            if !runtime.cloud {
                return Err("电脑互控服务未运行".into());
            }
            runtime.tx = None;
        }
        #[cfg(target_os = "macos")]
        Request::EnableBackground | Request::DisableBackground => runtime.error = None,
        #[cfg(target_os = "macos")]
        Request::UpdateBackground => return Err("未启用兼容后台服务".into()),
        Request::Start { options } => {
            if runtime.done.is_some() {
                return Err("服务正在运行或关闭中".into());
            }
            let base = service_base(app)?;
            let mut worker = service_command(&base, &options)?;
            launch_managed(app, remote, &mut runtime, &mut worker, Some(options))?;
        }
        Request::Stop => {
            runtime.tx = None;
        }
        Request::Pair { .. }
        | Request::CancelPair
        | Request::GroupPair
        | Request::CancelGroupPair
        | Request::GuestPair {}
        | Request::CancelGuestPair {}
        | Request::Desktop { .. }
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
        Request::DropFile { .. } | Request::DropTargets | Request::CancelDrop { .. } => {
            return Err("请先开启服务".into())
        }
        Request::Codex { .. } => return Err("仅原生服务支持此授权".into()),
        _ => unreachable!(),
    }
    #[cfg(windows)]
    let background =
        (runtime.cloud || runtime.done.is_none()).then(|| json!({"installed":runtime.cloud}));
    #[cfg(not(windows))]
    let background =
        (cfg!(target_os = "macos") && runtime.done.is_none()).then(|| json!({"installed":false}));
    Ok(json!({
        "running": runtime.done.is_some(),
        "stopping": runtime.done.is_some() && runtime.tx.is_none(),
        "error": runtime.error,
        "state": runtime.snapshot,
        "options": runtime.options,
        "background": background,
        "suggestedIp": if runtime.done.is_none() { suggested_ip() } else { None },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drop_commands_never_accept_renderer_paths() {
        let msg = json!({"action":"dropFile","id":"phone","fileId":1});
        let r = serde_json::from_value::<Request>(msg.clone()).unwrap();
        assert!(r.message().is_none());
        let mut injected = msg;
        injected["path"] = json!("/tmp/other.txt");
        assert!(serde_json::from_value::<Request>(injected).is_err());
    }

    #[test]
    fn desktop_duration_is_bounded() {
        for m in [0, 1, 16, 239, 241, u64::MAX] {
            assert_eq!(desktop_duration(m), None);
        }
        for m in [15, 60, 240] {
            assert_eq!(desktop_duration(m), Some(Duration::from_secs(m * 60)));
        }
    }

    #[test]
    fn desktop_grant_is_local_and_limited_to_full_control() {
        let valid = json!({"id":"d","readOnly":false,"projects":[]});
        let check =
            |device| can_share_desktop(&json!({"desktopSupported":true,"devices":[device]}), "d");
        assert!(check(valid.clone()));
        for (key, value) in [
            ("guest", json!(true)),
            ("readOnly", json!(true)),
            ("projects", json!(["a"])),
            ("id", json!("x")),
        ] {
            let mut device = valid.clone();
            device[key] = value;
            assert!(!check(device));
        }
        let mut msg = json!({"action":"desktop","id":"d","enabled":true});
        assert!(serde_json::from_value::<Request>(msg.clone())
            .unwrap()
            .message()
            .is_none());
        for key in ["port", "token", "instance", "invitation"] {
            msg[key] = json!("untrusted");
            assert!(serde_json::from_value::<Request>(msg.clone()).is_err());
            msg.as_object_mut().unwrap().remove(key);
        }
    }

    #[test]
    fn directory_control_only_serializes_known_commands() {
        let request = |command| {
            serde_json::from_value::<Request>(json!({"action":"connect","command":command}))
        };
        assert_eq!(
            request(json!({"operation":"favorite","id":"device","on":true}))
                .unwrap()
                .message(),
            Some(json!({"action":"connect","operation":"favorite","id":"device","on":true}))
        );
        assert_eq!(
            request(json!({"operation":"link","id":"phone"}))
                .unwrap()
                .message(),
            Some(json!({"action":"connect","operation":"link","id":"phone"}))
        );
        assert!(request(json!({"operation":"link","id":"phone","owner":true})).is_err());
        assert!(request(json!({"operation":"approve","id":"device","token":"secret"})).is_err());
        assert!(request(json!({"operation":"desktop","id":"device"})).is_err());
        assert!(
            request(json!({"operation":"routeRequest","id":"device","purpose":"admin"})).is_err()
        );
        assert!(request(
            json!({"operation":"routeOpen","id":"session","url":"https://example.org"})
        )
        .is_err());
        assert_eq!(
            request(json!({"operation":"routeRequest","id":"device","purpose":"desktop"}))
                .unwrap()
                .message(),
            Some(
                json!({"action":"connect","operation":"routeRequest","id":"device","purpose":"desktop"})
            )
        );
    }

    #[test]
    fn desktop_session_handoff_only_opens_an_approved_outgoing_target() {
        let id = "a".repeat(22);
        let target = "b".repeat(22);
        let code = "_".repeat(43);
        let state = json!({
            "connect":{"online":true,"id":"me","routes":{"outgoing":[{
                "source":"me","id":id,"target":target,"approved":true,"redeemed":false,"purpose":"desktop"
            }]}},
            "routeHandoff":{"id":id,"target":target,"code":code,"purpose":"desktop"}
        });
        let mut accepted = state.clone();
        assert_eq!(
            take_route_url(&mut accepted, &id),
            Some(format!(
                "https://remote.example.org/desktop/#route={id}.{code}.{target}.desktop"
            ))
        );
        assert!(accepted.get("routeHandoff").is_none());
        for (key, value) in [
            ("target", json!("c".repeat(22))),
            ("code", json!("/".repeat(43))),
            ("purpose", json!("chat")),
            ("id", json!("z".repeat(22))),
        ] {
            let mut changed = state.clone();
            changed["routeHandoff"][key] = value;
            assert!(take_route_url(&mut changed, &id).is_none());
            assert!(changed.get("routeHandoff").is_none());
        }
        for (key, value) in [
            ("redeemed", json!(true)),
            ("approved", json!(false)),
            ("source", json!("other")),
        ] {
            let mut changed = state.clone();
            changed["connect"]["routes"]["outgoing"][0][key] = value;
            assert!(take_route_url(&mut changed, &id).is_none());
        }
    }

    #[test]
    fn only_settings_and_the_builtin_can_manage_remote_access() {
        assert!(can_manage_remote("main"));
        assert!(can_manage_remote("remotedesk"));
        for label in [
            "search",
            "plugin-host",
            "operations",
            "codexremote",
            "island",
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
    fn cloud_entry_requires_background_connection() {
        assert!(forwarded_origin("https://remote.example.org/").is_err());
        assert!(forwarded_origin("https://example.org").is_ok());
    }

    #[tokio::test]
    async fn managed_service_receives_pair_over_stdin_and_exits_on_eof() {
        let remote = Remote::default();
        #[cfg(unix)]
        let mut worker = {
            let mut cmd = program("/bin/sh");
            cmd.args(["-c",r#"while IFS= read -r req; do printf '{"type":"state","received":%s}\n' "$req"; done"#]);
            cmd
        };
        #[cfg(windows)]
        let mut worker = {
            let mut cmd = program("powershell.exe");
            cmd.args(["-NoProfile","-Command",r#"while ($null -ne ($line=[Console]::ReadLine())) { [Console]::WriteLine('{"type":"state","received":'+$line+'}') }"#]);
            cmd
        };
        worker.stdin(Stdio::piped()).stdout(Stdio::piped());
        let (tx, rx) = channel::channel(2);
        let (signal, done) = mpsc::channel();
        let task = tokio::spawn(manage(
            #[cfg(windows)]
            None,
            remote.clone(),
            worker.spawn().unwrap(),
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
