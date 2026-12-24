//! Native remote-office service. Both the user login agent and the child
//! managed by the Windows app use the same authorization and control plane.
use super::{
    cloud::{self, Cloud},
    office_store::OfficeStore,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock, Weak},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::time::timeout;
#[cfg(target_os = "macos")]
mod apps;
#[cfg(target_os = "macos")]
mod channel;
mod desktop;
mod http;
mod pairing;
#[cfg(target_os = "macos")]
mod rtc;
mod runtime;
#[cfg(test)]
mod tests;
pub(crate) use runtime::run;
use super::portal;
const WEEK: u64 = 604800000;
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn full(d: &Value) -> bool {
    d["guest"] != true && d["readOnly"] == false && d["projects"] == json!([])
}
fn valid(d: &Value) -> bool {
    d["createdAt"]
        .as_u64()
        .is_some_and(|t| t <= now() && now() - t < WEEK)
}
fn safe(t: &str, len: usize) -> bool {
    t.len() == len
        && t.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}
#[derive(Clone)]
struct Grant {
    port: u16,
    token: String,
    instance: String,
    until: u64,
    session: u64,
}
#[derive(Default)]
struct Data {
    rows: Vec<Value>,
    grants: HashMap<String, Grant>,
    codes: HashMap<String, Value>,
    ticket: String,
    claim: Option<(u64, Value)>,
    attempts: Vec<u64>,
    seen: HashMap<String, u64>,
    files: super::office_files::OfficeFiles,
}
impl Data {
    fn grant(&self, id: &str) -> Option<&Grant> {
        self.grants.get(id).filter(|g| g.until > now())
    }
    fn public(&self, d: &Value) -> Value {
        let mut out = d.clone();
        out.as_object_mut().unwrap().remove("hash");
        let id = s(&d["id"]);
        let grant = self.grant(id);
        out["desktop"] = json!(grant.is_some());
        out["desktopConnected"] = json!(grant.is_some_and(|g| g.session != 0));
        if let Some(g) = grant {
            out["desktopUntil"] = json!(g.until)
        }
        if let Some(t) = self.seen.get(id) {
            out["lastSeen"] = json!(t)
        }
        #[cfg(target_os = "macos")]
        {
            let delivery = self.files.delivery(id);
            if !delivery.is_null() {
                out["delivery"] = delivery;
            }
        }
        out
    }
}
struct Office {
    #[cfg(target_os = "macos")]
    rtc: rtc::Peers,
    data: Mutex<Data>,
    store: Option<OfficeStore>,
    cloud: OnceLock<Cloud>,
    url: String,
    computer: bool,
    ai: super::office_ai::OfficeAi,
}
struct Hooks(Weak<Office>);
impl cloud::Hooks for Hooks {
    #[cfg(target_os = "macos")]
    fn drop_device(&self, id: &str) {
        if let Some(o) = self.0.upgrade() {
            o.rtc.revoke(id, true)
        }
    }
    fn prepare(&self) -> Result<(), String> {
        self.0
            .upgrade()
            .ok_or("服务已关闭")?
            .store
            .as_ref()
            .ok_or("未启用后台")?
            .prepare_connect()
    }
    fn save(&self, state: &Value) -> Result<(), String> {
        self.0
            .upgrade()
            .ok_or("服务已关闭")?
            .store
            .as_ref()
            .ok_or("未启用后台")?
            .save_connect(state)
    }
    fn devices(&self) -> Vec<Value> {
        self.0.upgrade().map(|o| o.devices()).unwrap_or_default()
    }
    fn serve(
        &self,
        stream: tokio::io::DuplexStream,
        scoped: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + '_>> {
        Box::pin(async move {
            if let Some(o) = self.0.upgrade() {
                o.serve(stream, scoped).await;
            }
        })
    }
}
impl Office {
    fn devices(&self) -> Vec<Value> {
        let a = self.data.lock().unwrap();
        a.rows
            .iter()
            .filter(|d| valid(d))
            .map(|d| a.public(d))
            .collect()
    }
    fn persist(&self, rows: &[Value]) -> Result<(), String> {
        if let Some(store) = &self.store {
            let (guests, devices): (Vec<_>, Vec<_>) = rows
                .iter()
                .filter(|d| valid(d))
                .partition(|d| d["guest"] == true);
            store.save_devices(
                &json!({"version":1,"origin":store.origin(),"devices":devices,"guests":guests}),
            )?;
        }
        Ok(())
    }
    fn projects(&self) -> Value {
        #[cfg(target_os = "macos")]
        {
            if !self.computer {
                return self.ai.projects();
            }
        }
        json!([])
    }
    fn active(&self) -> usize {
        self.ai.active_tasks()
    }
    fn online(&self) -> bool {
        !self.computer && self.cloud.get().is_some_and(Cloud::portal_online)
    }
    fn state(&self) -> Value {
        let bg = self.store.is_some();
        let mac = cfg!(target_os = "macos") && !self.computer;
        let mut v = json!({"native":true,"type":"state","url":self.url,"mode":"local","background":bg,"desktopOnly":self.computer,"projects":self.projects(),"devices":self.devices(),"activeTasks":self.active(),"desktopSupported":true,"desktopDurations":true,"desktopPairingLifetime":true,"desktopMultiGrant":true,"trackpadSupported":true,"dropReceipts":mac,"fileDropSupported":mac,"filesSupported":mac||cfg!(windows),"groupOffice":mac||cfg!(windows),"guestSupported":mac,"workspaceSupported":mac,"anytimePairSupported":bg&&mac});
        if let Some(c) = self.cloud.get() {
            v["connect"] = c.status(None);
        }
        if let Some(store) = &self.store {
            v["serverProfile"] = json!(super::server::current().map(|s| &s.profile));
            v["storeOrigin"] = json!(store.origin())
        }
        if self.online() {
            v["portalOrigin"] = json!(portal())
        }
        let mut a = self.data.lock().unwrap();
        for (k, p) in a.codes.iter_mut() {
            if k == "groupPair" {
                if !v["connect"]["routes"].is_object() {
                    continue;
                }
            } else if bg && v["portalOrigin"].is_null() {
                continue;
            }
            if p["expiresAt"].as_u64().unwrap_or(0) <= now() {
                if p["autoRenew"] != true {
                    continue;
                }
                pairing::refresh(p, &self.url, WEEK);
            }
            v[k] = p.clone();
        }
        if let Some((end, claim)) = &a.claim {
            if *end > now() {
                v["anytimeClaim"] = claim.clone()
            }
        }
        v
    }
    fn revoke(&self, id: &str, cancel: bool) -> Result<(), String> {
        let mut a = self.data.lock().unwrap();
        let mut rows = a.rows.clone();
        rows.retain(|d| d["id"] != id);
        self.persist(&rows)?;
        if cancel {
            if let Some(d) = a.rows.iter().find(|d| d["id"] == id) {
                let kind = if d["guest"] == true {
                    "guestPair"
                } else if d["desktopOnly"] == true {
                    "groupPair"
                } else {
                    a.ticket.clear();
                    a.claim = None;
                    "pair"
                };
                a.codes.remove(kind);
            }
        }
        a.rows = rows;
        a.grants.remove(id);
        a.seen.remove(id);
        a.files.revoke(id);
        drop(a);
        self.ai.revoke(id);
        #[cfg(target_os = "macos")]
        self.rtc.revoke(id, false);
        if let Some(c) = self.cloud.get() {
            c.cancel_desktop_claims(Some(id));
            c.forget(id)
        }
        Ok(())
    }
    fn update(&self, cmd: &Value) -> Result<(), String> {
        let mut a = self.data.lock().unwrap();
        let id = s(&cmd["id"]);
        let mut rows = a.rows.clone();
        let d = rows
            .iter_mut()
            .find(|d| d["id"] == id && valid(d))
            .ok_or("设备已失效")?;
        match s(&cmd["action"]) {
            "desktop" => {
                if !full(d) {
                    return Err("该设备无桌面权限".into());
                }
                let enabled = cmd["enabled"].as_bool().ok_or("无效的授权")?;
                let mins = cmd["minutes"].as_u64().unwrap_or(15);
                if let Some(request) = cmd.get("phoneApproval") {
                    if !enabled
                        || mins != 15
                        || a.grant(id).is_some()
                        || self
                            .cloud
                            .get()
                            .and_then(|c| c.desktop_claim(&a.rows, Some((s(request), id))))
                            .is_none()
                    {
                        return Err("远控审批已失效".into());
                    }
                } else if let Some(c) = self.cloud.get() {
                    c.cancel_desktop_claims(Some(id));
                }
                let grant = if enabled {
                    let (token, instance) = (s(&cmd["token"]), s(&cmd["instance"]));
                    let port = cmd["port"].as_u64().unwrap_or(0);
                    if !matches!(mins, 15 | 60 | 240 | 10080)
                        || !(1024..=65535).contains(&port)
                        || !safe(token, 32)
                        || !safe(instance, 32)
                        || token == instance
                        || a.grants
                            .iter()
                            .any(|(key, g)| key != id && g.token == token)
                    {
                        return Err("无效的远程桌面授权".into());
                    }
                    Some(Grant {
                        token: token.into(),
                        instance: instance.into(),
                        port: port as u16,
                        until: (now() + mins * 60000).min(d["createdAt"].as_u64().unwrap() + WEEK),
                        session: 0,
                    })
                } else {
                    None
                };
                if enabled && mins == 10080 && d["groupBinding"].is_string() {
                    d["desktopTrusted"] = json!(true)
                } else {
                    d.as_object_mut().unwrap().remove("desktopTrusted");
                }
                self.persist(&rows)?;
                a.grants.remove(id);
                if let Some(g) = grant {
                    a.grants.insert(id.into(), g);
                }
            }
            "codex"
                if (!self.computer || cfg!(windows))
                    && full(d)
                    && d["desktopOnly"] == true
                    && d["groupBinding"].is_string() =>
            {
                let enabled = cmd["enabled"].as_bool().ok_or("无效的授权")?;
                d["groupCodex"] = json!(enabled);
                self.persist(&rows)?;
                if !enabled {
                    self.ai.revoke(id);
                }
            }
            "files" if (!self.computer || cfg!(windows)) && d["guest"] != true => {
                if d["desktopOnly"] == true {
                    d["groupFiles"] = json!(true);
                }
                let f = a.files.grant(d, cmd)?;
                if f.is_null() {
                    d.as_object_mut().unwrap().remove("files");
                    d.as_object_mut().unwrap().remove("groupFiles");
                } else {
                    d["files"] = f
                }
                self.persist(&rows)?;
                a.files.revoke(id);
            }
            #[cfg(target_os = "macos")]
            "dropFile" | "cancelDrop" if !self.computer && d["guest"] != true => {
                return a.files.control(d, cmd)
            }
            _ => return Err("不支持该操作".into()),
        }
        a.rows = rows;
        Ok(())
    }
    async fn command(&self, cmd: Value) -> Result<Value, String> {
        let action = s(&cmd["action"]);
        match action {
            #[cfg(target_os = "macos")]
            "desktopApproval" if !self.computer => {
                let claim = self.cloud.get().and_then(|c| {
                    if cmd["cancel"] == true {
                        c.cancel_desktop_claims(None);
                        return None;
                    }
                    let a = self.data.lock().unwrap();
                    c.desktop_claim(&a.rows, None)
                });
                return Ok(json!({"type":"desktopApproval","claim":claim}));
            }
            "connect" => return self.cloud.get().ok_or("请先开启后台")?.run(cmd, None).await,
            "pair" | "pairAnytime" | "groupPair" | "guestPair" | "cancelPair"
            | "cancelGroupPair" | "cancelGuestPair" => self.issue(&cmd)?,
            "revoke" => self.revoke(s(&cmd["id"]), true)?,
            "desktop" | "codex" | "files" | "dropFile" | "cancelDrop" => self.update(&cmd)?,
            #[cfg(target_os = "macos")]
            "workspace" if !self.computer => {
                let ai = self.ai.clone();
                return tokio::task::spawn_blocking(move || {
                    let mut v = ai.workspace(
                        s(&cmd["path"]),
                        cmd.get("body").filter(|b| !b.is_null()).cloned(),
                    );
                    v["type"] = json!("workspace");
                    v["controlId"] = cmd["controlId"].clone();
                    v
                })
                .await
                .map_err(|_| "工作区不可用".into());
            }
            "status" | "refresh" => (),
            _ => return Err("不支持该操作".into()),
        }
        Ok(json!({}))
    }
}
