//! Independent phone gateway. Only the local application controls grants.
pub(crate) mod ai;
mod desktop;
mod files;
pub(crate) use files::needs_archive_copy;
mod http;
mod login;
mod tunnel;
use super::{executable, file, lan, origin, Mode, Options};
pub(crate) use login::agent;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    net::TcpListener,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
type Result<T> = std::result::Result<T, String>;
const PERSONAL_PAIRING_MS: u64 = 7 * 24 * 60 * 60 * 1000;
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn random() -> String {
    data_encoding::BASE32_NOPAD.encode(&rand::random::<[u8; 32]>())
}
fn digest(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}
#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: String,
    hash: String,
    created_at: u64,
    read_only: bool,
    files: Value,
    codex: bool,
    workbuddy: bool,
}
impl Device {
    fn expires_at(&self) -> u64 {
        self.created_at.saturating_add(PERSONAL_PAIRING_MS)
    }
    fn valid(&self) -> bool {
        now() < self.expires_at()
    }
    fn summary(&self) -> Value {
        let mut files = self.files.clone();
        if let Some(obj) = files.as_object_mut() {
            obj.remove("version");
        }
        json!({"id":self.id,"name":format!("📱 · {}", self.id.chars().take(5).collect::<String>()),"createdAt":self.created_at,"readOnly":self.read_only,"projects":[],"files":files,"codex":self.codex,"workbuddy":self.workbuddy})
    }
}
#[derive(Default)]
struct State {
    devices: Vec<Device>,
    desktop: Option<Arc<desktop::Grant>>,
    drops: std::collections::HashMap<String, files::Offer>,
    last_seen: std::collections::HashMap<String, u64>,
    pair: Option<Value>,
    attempts: u8,
    store: Option<PathBuf>,
}
fn save(path: &Path, data: &impl Serialize) -> Result<()> {
    let mut f = tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(err)?;
    serde_json::to_writer(&mut f, data).map_err(err)?;
    f.flush().map_err(err)?;
    f.persist(path).map_err(err)?;
    Ok(())
}
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
impl State {
    fn update(&mut self, change: impl FnOnce(&mut Vec<Device>) -> Result<()>) -> Result<()> {
        let mut next = self.devices.clone();
        next.retain(Device::valid);
        change(&mut next)?;
        if let Some(p) = &self.store {
            save(p, &next)?;
        }
        self.drops
            .retain(|hash, _| next.iter().any(|d| d.hash == *hash));
        self.last_seen
            .retain(|hash, _| next.iter().any(|d| d.hash == *hash));
        self.devices = next;
        Ok(())
    }
    fn pair(&mut self, code: &str) -> Result<Value> {
        let pair = self.pair.as_ref().ok_or("配对码已失效")?;
        if now() >= pair["expiresAt"].as_u64().unwrap_or(0) || pair["code"] != code {
            self.attempts += 1;
            if self.attempts >= 8 {
                self.pair = None;
            }
            return Err("配对码错误或已过期".into());
        }
        let token = random();
        let device = Device {
            id: random(),
            hash: digest(&token),
            created_at: now(),
            read_only: pair["readOnly"] != false,
            codex: false,
            workbuddy: false,
            files: json!({"library":false,"folders":[],"upload":false,"version":random()}),
        };
        self.update(|list| {
            if list.len() >= 32 {
                return Err("设备数量已达上限".into());
            }
            list.push(device);
            Ok(())
        })?;
        self.pair = None;
        Ok(json!({"token":token}))
    }
}
struct Shared {
    state: Mutex<State>,
    url: String,
    codex: String,
    stop: AtomicBool,
}
impl Shared {
    // Keep the grant locked through the final no-replace publish. Avoid
    // cloning the entire folder list for each 8 KiB transfer chunk.
    fn file_guard(&self, device: &Device) -> Result<std::sync::MutexGuard<'_, State>> {
        let state = self.state.lock().unwrap();
        if self.stop.load(Ordering::Acquire)
            || !state.devices.iter().any(|d| {
                d.hash == device.hash
                    && d.valid()
                    && d.files == device.files
                    && d.read_only == device.read_only
            })
        {
            return Err("文件授权已变更".into());
        }
        Ok(state)
    }
    fn device(&self, hash: &str) -> Result<Device> {
        if self.stop.load(Ordering::Acquire) {
            return Err("服务已停止".into());
        }
        let mut state = self.state.lock().unwrap();
        let device = state
            .devices
            .iter()
            .find(|d| d.hash == hash && d.valid())
            .cloned()
            .ok_or("请重新配对")?;
        state.last_seen.insert(hash.to_owned(), now());
        Ok(device)
    }
}
struct Server {
    shared: Arc<Shared>,
    options: Options,
    listener: Option<http::Listener>,
    proxy: Option<tunnel::Tunnel>,
}
impl Drop for Server {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Release);
        if let Some(t) = self.listener.take() {
            t.stop();
        }
        self.proxy.take();
        ai::shutdown();
    }
}
fn grant(msg: &Value, read_only: bool) -> Result<Value> {
    let folders = msg["folders"].as_array().ok_or("请选择文件夹")?;
    if folders.len() > 8
        || !msg["library"].is_boolean()
        || !msg["upload"].is_boolean()
        || (read_only && msg["upload"] == true)
    {
        return Err("文件权限无效".into());
    }
    for f in folders {
        let path = Path::new(f.as_str().ok_or("无效目录")?);
        let meta = path.symlink_metadata().map_err(err)?;
        if !meta.is_dir()
            || !path.is_absolute()
            || path.parent().is_none()
            || Some(path) == std::env::home_dir().as_deref()
            || path.canonicalize().map_err(err)? != path
            || meta.uid() != unsafe { libc::getuid() }
            || path.iter().any(|c| {
                let c = c.to_string_lossy();
                c.starts_with('.')
                    || c.eq_ignore_ascii_case("Library")
                    || c.contains(char::is_control)
            })
        {
            return Err("请选择自己拥有的普通文件夹".into());
        }
    }
    Ok(
        json!({"library":msg["library"],"folders":folders,"upload":msg["upload"],"version":random()}),
    )
}
impl Server {
    fn launch(o: Options, store: Option<PathBuf>) -> Result<Self> {
        if o.port == 0 {
            return Err("无效端口".into());
        }
        let (ip, url, tls) = match o.mode {
            Mode::Preview => (
                "127.0.0.1".to_string(),
                if o.port == 80 {
                    "http://127.0.0.1".into()
                } else {
                    format!("http://127.0.0.1:{}", o.port)
                },
                None,
            ),
            Mode::Lan => {
                let ip = lan::address(&o.ip)?.to_string();
                (
                    ip.clone(),
                    origin(&format!("https://{ip}:{}", o.port))?,
                    Some(http::tls(&o.cert, &o.key)?),
                )
            }
            Mode::Public => ("127.0.0.1".to_string(), origin(&o.origin)?, None),
        };
        let socket = TcpListener::bind((ip.as_str(), o.port))
            .map_err(|e| format!("无法监听端口 {}：{e}", o.port))?;
        socket.set_nonblocking(true).map_err(err)?;
        let mut state = State {
            store,
            ..Default::default()
        };
        if let Some(p) = state.store.as_ref().filter(|p| p.exists()) {
            state.devices = serde_json::from_slice(&fs::read(p).map_err(err)?).map_err(err)?;
        }
        let shared = Arc::new(Shared {
            state: Mutex::new(state),
            url,
            codex: o.codex.clone(),
            stop: AtomicBool::new(false),
        });
        let proxy = if o.mode == Mode::Public && !o.frpc_config.is_empty() {
            Some(tunnel::Tunnel::start(&o)?)
        } else {
            None
        };
        let listener = http::listen(socket, tls, shared.clone())?;
        ai::recover_attachments();
        Ok(Self {
            shared,
            options: o,
            listener: Some(listener),
            proxy,
        })
    }
    fn control(&mut self, msg: Value) -> Result<Value> {
        let action = msg["action"].as_str().unwrap_or("");
        let mut s = self.shared.state.lock().unwrap();
        let url = &self.shared.url;
        match action {
            "status" | "refresh" => {}
            "pair" => {
                if msg["projects"] != json!([]) {
                    return Err("限定项目请使用兼容服务".into());
                }
                let code = &random()[..16];
                s.attempts = 0;
                s.pair = Some(
                    json!({"code":code,"url":format!("{url}/#pair={code}"),"projects":[],"expiresAt":now()+PERSONAL_PAIRING_MS,"readOnly":msg["readOnly"]!=false}),
                );
            }
            "dropFile" | "cancelDrop" => {
                let id = msg["id"].as_str().ok_or("设备不存在")?;
                let hash = s
                    .devices
                    .iter()
                    .find(|d| d.id == id && d.valid())
                    .ok_or("设备不可用")?
                    .hash
                    .clone();
                if action == "cancelDrop" {
                    s.drops
                        .get_mut(&hash)
                        .ok_or("投递已失效")?
                        .finish(msg["reference"].as_str().unwrap_or(""), false)?;
                } else {
                    let offer = files::offer(&msg)?;
                    s.drops.insert(hash, offer);
                }
            }
            "desktop" => s.set_desktop(&msg, self.options.port)?,
            "cancelPair" => s.pair = None,
            "revoke" | "files" | "workbuddy" | "codex" => {
                let id = msg["id"].as_str().ok_or("设备不存在")?;
                let hash = s
                    .devices
                    .iter()
                    .find(|d| d.id == id)
                    .map(|d| d.hash.clone());
                s.update(|list| {
                    let index = list
                        .iter()
                        .position(|d| d.id == id)
                        .ok_or("设备授权已失效")?;
                    let d = &mut list[index];
                    match action {
                        "files" => d.files = grant(&msg, d.read_only)?,
                        "codex" => d.codex = msg["enabled"] == true,
                        "workbuddy" => d.workbuddy = msg["enabled"] == true,
                        _ => {
                            list.remove(index);
                        }
                    }
                    Ok(())
                })?;
                if matches!(action, "revoke" | "files") {
                    if let Some(hash) = hash {
                        s.drops.remove(&hash);
                    }
                }
                if action == "revoke" {
                    s.clear_desktop(id);
                    s.pair = None;
                }
                if action == "revoke" || (action == "codex" && msg["enabled"] != true) {
                    ai::revoke(id);
                }
            }
            _ => return Err("请先关闭当前原生服务".into()),
        }
        Ok(json!({
            "running":true, "stopping":false, "options":self.options,
            "state":{
                "url":url, "mode":"local", "projects":[],
                "devices":s.devices.iter().filter(|d| d.valid()).map(|d| {
                    let mut summary = d.summary();
                    summary["desktop"] = json!(s.desktop_for(d));
                    summary["desktopConnected"] = json!(s.desktop_connected(d));
                    summary["desktopUntil"] = json!(s.desktop_until(d));
                    summary["lastSeen"] = json!(s.last_seen.get(&d.hash));
                    summary["delivery"] = json!(s.drops.get(&d.hash).map(files::Offer::summary));
                    summary
                }).collect::<Vec<_>>(),
                "pair":s.pair, "dropReceipts":true,"fileDropSupported":true,"desktopSupported":true,"desktopDurations":true,
                "desktopPairingLifetime":true, "filesSupported":true, "workbuddySupported":true,
                "background":self.options.login,
                "frp":self.proxy.as_ref().map(tunnel::Tunnel::status)
            }
        }))
    }
}
static MANUAL: Mutex<Option<Server>> = Mutex::new(None);
pub(super) fn shutdown() {
    MANUAL.lock().unwrap().take();
}
pub(super) fn dispatch(home: &Path, msg: Value) -> Result<Option<Value>> {
    let mut manual = MANUAL.lock().unwrap();
    if let Some(server) = manual.as_mut() {
        if msg["action"] == "stop" {
            manual.take();
            return Ok(Some(json!({"running":false,"stopping":false})));
        }
        return server.control(msg).map(Some);
    }
    login::control(home, msg)
}
pub(super) fn start(home: &Path, o: Options) -> Result<Value> {
    if o.login {
        return login::enable(home, o);
    }
    let mut server = Server::launch(o, None)?;
    let value = server.control(json!({"action":"status"}))?;
    *MANUAL.lock().unwrap() = Some(server);
    Ok(value)
}

#[cfg(test)]
mod tests;
