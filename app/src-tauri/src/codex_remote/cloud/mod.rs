//! Native client for the configured device directory and outbound portal.
//! Credentials stay in the encrypted office store. Only public projections
//! leave this module, except explicit invitations, single-use handoffs and ICE credentials.
mod approval;
mod portal;
mod relay;
mod routes;
#[cfg(test)]
mod tests;
#[cfg(all(test, target_os = "macos"))]
pub(super) use tests::approved_pair;
mod transport;

use portal::Pool;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::DuplexStream,
    time::{interval, Duration, MissedTickBehavior},
};
use transport::{call, Failure};

pub trait Hooks: Send + Sync + 'static {
    fn save(&self, state: &Value) -> Result<(), String>;
    fn prepare(&self) -> Result<(), String> {
        Ok(())
    }
    fn devices(&self) -> Vec<Value>;
    fn changed(&self) {}
    fn drop_device(&self, _id: &str) {}
    fn serve(
        &self,
        stream: DuplexStream,
        scoped: bool,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + '_>>;
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn group_code(s: &str) -> bool {
    let part = |p: &str| {
        p.bytes()
            .all(|b| b.is_ascii_alphabetic() || matches!(b, b'2'..=b'7'))
    };
    (s.len() == 12 && part(s)) || (s.len() == 14 && s.split('-').all(|p| p.len() == 4 && part(p)))
}

fn valid(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn field<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}

const INVALID: &str = "设备组响应无效";
const DENIED: &str = "设备未获批准或已过期";
const LOCKED: &str = "设备组已锁定，请解锁登录钥匙串后重启后台";

#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Identity {
    id: String,
    name: String,
    owner: bool,
    pending: bool,
    expires_at: u64,
}
impl Identity {
    fn active(&self) -> bool {
        !self.pending && self.expires_at > now()
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
struct Record {
    #[serde(flatten)]
    identity: Identity,
    token: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    favorites: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    approver: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    desktop_approver: bool,
}
impl std::ops::Deref for Record {
    type Target = Identity;
    fn deref(&self) -> &Identity {
        &self.identity
    }
}
impl Record {
    fn valid(&self) -> bool {
        valid(&self.id, 22) && valid(&self.token, 43)
    }
    fn parse(response: Value) -> Result<Self, String> {
        let identity = serde_json::from_value(response["device"].clone()).map_err(|_| INVALID)?;
        let record = Self {
            identity,
            token: field(&response, "token").into(),
            favorites: Vec::new(),
            approver: false,
            desktop_approver: false,
        };
        if !record.valid() || record.expires_at <= now() {
            return Err(INVALID.into());
        }
        Ok(record)
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Device {
    #[serde(flatten)]
    identity: Identity,
    online: bool,
    last_seen: u64,
    favorite: bool,
}

#[derive(Default, Clone, PartialEq)]
struct Saved {
    // A borrowed machine holds this identity only for the desktop process lifetime.
    temporary_pid: Option<u32>,
    join_code: Option<String>,
    renewal: Option<String>,
    host: Option<Record>,
    phones: BTreeMap<String, Record>,
}
impl Saved {
    fn load(raw: Value) -> Option<Self> {
        if raw.is_null() {
            return Some(Self::default());
        }
        let host: Record = serde_json::from_value(raw["host"].clone()).ok()?;
        let phones: Vec<(String, Record)> = serde_json::from_value(raw["phones"].clone()).ok()?;
        if !host.valid()
            || phones
                .iter()
                .any(|(id, p)| id.is_empty() || !p.valid() || p.id == host.id || p.owner)
        {
            return None;
        }
        Some(Self {
            temporary_pid: None,
            join_code: raw["joinCode"].as_str().map(String::from),
            renewal: raw["renewalToken"].as_str().map(String::from),
            host: Some(host),
            phones: phones.into_iter().collect(),
        })
    }

    fn encode(&self) -> Value {
        if self.temporary_pid.is_some() {
            return Value::Null;
        }
        match &self.host {
            None => Value::Null,
            Some(h) => {
                let mut data = json!({"host":h,"phones":self.phones.iter().collect::<Vec<_>>()});
                if let Some(code) = &self.join_code {
                    data["joinCode"] = json!(code);
                }
                if let Some(key) = &self.renewal {
                    data["renewalToken"] = json!(key);
                }
                data
            }
        }
    }
    fn current(&self, device: Option<&str>) -> Option<&Record> {
        match device {
            Some(d) => self.phones.get(d),
            None => self.host.as_ref(),
        }
    }
}

#[derive(Default)]
struct State {
    saved: Saved,
    closed: bool,
    locked: bool,
    seen: u64,
    list: Vec<Device>,
    turn: bool,
    portal: Option<Pool>,
    group: Option<Pool>,
    routes: Option<routes::Snapshot>,
    approvals: Vec<approval::Approval>,
    blocked: bool,
    touched: HashMap<String, u64>,
    leases: HashMap<(String, String), relay::Lease>,
}

impl State {
    fn active(&self) -> bool {
        !self.closed
            && !self.locked
            && self.seen + 45000 > now()
            && self.saved.host.as_ref().is_some_and(|h| h.active())
    }
    fn allowed(&self, id: &str) -> bool {
        self.active() && self.saved.phones.get(id).is_some_and(|p| p.active())
    }
    fn clear_phone(&mut self, id: &str) {
        self.touched.remove(id);
        self.approvals.retain(|a| a.local != id);
        self.leases.retain(|(k, _), _| k != id);
    }
}

struct Inner {
    hooks: Arc<dyn Hooks>,
    state: Mutex<State>,
    // A poll must never overwrite a newer decision or a changed identity.
    serial: tokio::sync::Mutex<()>,
    route_refresh: Arc<tokio::sync::Notify>,
    worker: Mutex<Option<tokio::task::AbortHandle>>,
}

impl Drop for Inner {
    fn drop(&mut self) {
        if let Some(task) = self.worker.get_mut().unwrap().take() {
            task.abort()
        }
    }
}

#[derive(Clone)]
pub struct Cloud(Arc<Inner>);

fn personal(d: &Value) -> bool {
    !["desktopOnly", "guest", "revoked"]
        .iter()
        .any(|key| d[*key] == true)
        && d["projects"].as_array().is_some_and(Vec::is_empty)
        && d["createdAt"]
            .as_u64()
            .is_some_and(|t| t.saturating_add(604_800_000) > now())
}

impl Cloud {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap()
    }

    pub fn start(saved: Value, hooks: Arc<dyn Hooks>) -> Self {
        let saved = Saved::load(saved);
        let state = State {
            locked: saved.is_none(),
            saved: saved.unwrap_or_default(),
            ..State::default()
        };
        let cloud = Self(Arc::new(Inner {
            hooks,
            state: Mutex::new(state),
            serial: Default::default(),
            route_refresh: Default::default(),
            worker: Default::default(),
        }));
        let weak = Arc::downgrade(&cloud.0);
        let refresh = cloud.0.route_refresh.clone();
        let task = tokio::spawn(async move {
            let mut next = 0;
            let mut ticks = interval(Duration::from_secs(3));
            ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
            loop {
                let requested = tokio::select! {
                    _=ticks.tick()=>false,
                    _=refresh.notified()=>true,
                };
                let Some(inner) = weak.upgrade() else { break };
                let client = Self(inner);
                let _serial = client.0.serial.lock().await;
                if client.state().closed {
                    break;
                }
                if {
                    let state = client.state();
                    state.saved.host.is_none() || state.locked
                } {
                    continue;
                }
                #[cfg(target_os = "macos")]
                {
                    let temporary_pid = client.state().saved.temporary_pid;
                    if let Some(pid) = temporary_pid {
                        // The login agent can outlive the foreground application.
                        // Signal zero checks liveness without sending a signal.
                        if unsafe { libc::kill(pid as i32, 0) } != 0 {
                            client.end_temporary().await;
                            continue;
                        }
                    }
                }
                let mut renew = requested;
                if next <= now() && !requested {
                    next = now() + 15_000;
                    renew = client.sync().await.is_ok();
                    let ids: Vec<_> = client.state().saved.phones.keys().cloned().collect();
                    for id in ids {
                        if !client.allowed(&id) {
                            client.0.hooks.drop_device(&id)
                        }
                    }
                    client.0.hooks.changed();
                }
                // Registration may involve several HTTPS round trips. It must
                // not stall the main directory or block new relay requests.
                drop(_serial);
                if renew {
                    let h = client.state().saved.host.clone();
                    if let Some(host) = h {
                        client.renew_group(&host).await;
                    }
                }
                let _serial = client.0.serial.lock().await;
                if client.poll_routes().await {
                    client.0.hooks.changed()
                }
            }
        });
        *cloud.0.worker.lock().unwrap() = Some(task.abort_handle());
        cloud
    }
    pub async fn end_temporary(&self) {
        let token = {
            let mut s = self.state();
            if s.saved.temporary_pid.is_none() {
                return;
            }
            let token = s.saved.host.take().map(|h| h.token);
            *s = State::default();
            token
        };
        self.0.hooks.changed();
        if let Some(token) = token {
            let _ =
                tokio::time::timeout(Duration::from_secs(2), call("v1/leave", &token, json!({})))
                    .await;
        }
    }

    pub fn shutdown(&self) {
        if let Some(task) = self.0.worker.lock().unwrap().take() {
            task.abort()
        }
        *self.state() = State {
            closed: true,
            ..State::default()
        };
    }

    pub fn portal_online(&self) -> bool {
        let state = self.state();
        state.active() && state.portal.as_ref().is_some_and(Pool::online)
    }

    fn phone(&self, id: &str) -> Option<Value> {
        self.0
            .hooks
            .devices()
            .into_iter()
            .find(|d| d["id"] == id && personal(d))
    }
    pub fn allowed(&self, id: &str) -> bool {
        self.phone(id).is_some() && self.state().allowed(id)
    }

    pub fn status(&self, device: Option<&str>) -> Value {
        let phone = device.and_then(|id| self.phone(id));
        let eligible = device.is_none() || phone.is_some();
        let s = self.state();
        let Some(h) = &s.saved.host else {
            return json!({"enabled":false,"online":false,"locked":s.locked});
        };
        if device.is_some() && s.saved.temporary_pid.is_some() {
            return json!({"enabled":false,"online":false});
        }
        let current = s.saved.current(device);
        let online = eligible && s.active() && current.is_some_and(|p| p.active());
        let mut result = json!({"enabled":device.is_none() || s.active(),"online":online,
            "hostId":h.id,"turnAvailable":online && s.turn,"devices":[],
            "canLink":eligible && h.owner && s.active() && (device.is_none() || current.is_none())});
        if device.is_none() && s.saved.temporary_pid.is_some() {
            result["temporary"] = json!(true);
        }
        if device.is_none() && h.owner {
            result["joinEnabled"] = json!(s.saved.join_code.is_some());
            result["renewable"] = json!(s.saved.renewal.is_some());
        }
        if let Some(p) = current {
            result
                .as_object_mut()
                .unwrap()
                .extend(json!(p.identity).as_object().unwrap().clone());
            if online {
                if h.owner && p.approver && phone.as_ref().is_some_and(|d| d["readOnly"] == false) {
                    result["requests"] = Value::Array(
                        s.list
                            .iter()
                            .filter(|d| d.identity.pending && d.identity.expires_at > now())
                            .map(|d| json!({"id":d.identity.id, "name":d.identity.name}))
                            .collect(),
                    );
                }
                if let Some(local) = device.filter(|_| {
                    h.owner
                        && p.desktop_approver
                        && phone.as_ref().is_some_and(|d| d["readOnly"] == false)
                }) {
                    result["desktopRequests"] = s.desktop_requests(local);
                }
                result["devices"] = Value::Array(
                    s.list
                        .iter()
                        .filter(|d| device.is_none() || !d.identity.pending)
                        .map(|d| {
                            let mut row = json!(d);
                            if device.is_some() {
                                row["favorite"] = json!(p.favorites.contains(&d.identity.id))
                            } else if let Some((id, phone)) =
                                s.saved.phones.iter().find(|(_, p)| p.id == d.identity.id)
                            {
                                row["localId"] = json!(id);
                                row["approver"] = json!(phone.approver);
                                row["desktopApprover"] = json!(phone.desktop_approver)
                            }
                            row
                        })
                        .collect(),
                );
                if device.is_none() {
                    if let Some(routes) = s.snapshot() {
                        result["routes"] = json!(routes)
                    }
                }
            }
        }
        result
    }

    async fn persist(&self, next: Saved) -> Result<(), String> {
        let hooks = self.0.hooks.clone();
        if next.temporary_pid.is_some() {
            let mut state = self.state();
            if state.closed {
                return Err(DENIED.into());
            }
            state.saved = next;
            return Ok(());
        }
        let raw = next.encode();
        tokio::task::spawn_blocking(move || hooks.save(&raw))
            .await
            .map_err(|_| LOCKED)??;
        let mut s = self.state();
        if s.closed {
            return Err(DENIED.into());
        }
        s.saved = next;
        Ok(())
    }

    // Revocations take effect immediately, even if persistence fails.
    async fn remove(&self, device: Option<&str>) -> Result<(), String> {
        let (saved, ids) = {
            let mut s = self.state();
            if s.closed {
                return Err(DENIED.into());
            }
            if let Some(id) = device {
                s.saved.phones.remove(id);
                s.clear_phone(id);
                (s.saved.clone(), vec![id.to_owned()])
            } else {
                let ids = s.saved.phones.keys().cloned().collect();
                *s = State::default();
                (Saved::default(), ids)
            }
        };
        for id in ids {
            self.0.hooks.drop_device(&id)
        }
        self.persist(saved)
            .await
            .inspect_err(|_| self.state().locked = true)
    }

    pub fn forget(&self, id: &str) {
        let id = id.to_owned();
        let client = self.clone();
        tokio::spawn(async move {
            let _serial = client.0.serial.lock().await;
            let phone = client.state().saved.phones.get(&id).cloned();
            if let Some(phone) = phone {
                let _ = client.remove(Some(&id)).await;
                client.0.hooks.changed();
                let _ = call("v1/leave", &phone.token, json!({})).await;
            }
        });
    }
    pub fn touch(&self, id: &str) {
        if !self.allowed(id) {
            return;
        }
        let p = {
            let mut s = self.state();
            if s.touched.get(id).is_some_and(|t| *t + 14000 > now()) {
                return;
            }
            s.touched.insert(id.into(), now());
            s.saved.phones.get(id).cloned()
        };
        if let Some(phone) = p {
            let client = self.clone();
            let id = id.to_owned();
            tokio::spawn(async move {
                if matches!(
                    call("v1/heartbeat", &phone.token, json!({})).await,
                    Err(Failure(401))
                ) {
                    let _serial = client.0.serial.lock().await;
                    if client.state().saved.phones.get(&id) == Some(&phone) {
                        let _ = client.remove(Some(&id)).await;
                        client.0.hooks.changed();
                    }
                }
            });
        }
    }

    async fn sync(&self) -> Result<(), String> {
        let mut saved = self.state().saved.clone();
        let h = saved.host.as_mut().ok_or(DENIED)?;
        // Only groups explicitly upgraded by their owner can renew.
        if h.owner && h.expires_at <= now() + 2 * 86_400_000 {
            if let Some(key) = &saved.renewal {
                match call("v1/renew", &h.token, json!({"renewalToken":key})).await {
                    Ok(_) => (),
                    Err(e) if h.expires_at <= now() => return Err(e.into()),
                    Err(_) => (), // still allow the existing lease to sync
                }
            }
        }
        let directory = async {
            let info = call("v1/heartbeat", &h.token, json!({})).await?;
            let list = call("v1/devices", &h.token, json!({})).await?;
            let list: Vec<Device> = serde_json::from_value(list).map_err(|_| Failure(502))?;
            if list.len() > 64 || !list.iter().all(|d| valid(&d.identity.id, 22)) {
                return Err(Failure(502));
            }
            Ok((info["turnAvailable"] == true, list))
        }
        .await;
        let (turn, list) = match directory {
            Ok(v) => v,
            Err(e) => {
                self.state().turn = false;
                if e.0 == 401 && (!h.pending || h.expires_at <= now()) {
                    self.remove(None).await?
                }
                return Err(e.into());
            }
        };
        let me = list
            .iter()
            .find(|d| d.identity.id == h.id && d.identity.active())
            .ok_or(INVALID)?;
        h.identity = me.identity.clone();
        let devices = self.0.hooks.devices();
        let mut dropped = Vec::new();
        saved.phones.retain(|id, p| {
            if devices.iter().any(|d| d["id"] == *id && personal(d)) {
                if let Some(d) = list
                    .iter()
                    .find(|d| d.identity.id == p.id && !d.identity.owner)
                {
                    p.identity = d.identity.clone();
                    return true;
                } else if p.pending && p.expires_at > now() {
                    return true;
                }
            }
            dropped.push(id.clone());
            false
        });
        let dirty = {
            let mut s = self.state();
            if s.closed || s.locked {
                return Err(DENIED.into());
            }
            let dirty = s.saved != saved;
            s.saved = saved.clone();
            for id in &dropped {
                s.clear_phone(id)
            }
            s.list = list;
            s.seen = now();
            s.turn = turn && super::server::current().is_some_and(|cfg| cfg.turn_enabled);
            dirty
        };
        for id in dropped {
            self.0.hooks.drop_device(&id)
        }
        if dirty {
            self.persist(saved.clone())
                .await
                .inspect_err(|_| self.state().locked = true)?;
        }
        let host = saved.host.unwrap();
        {
            let mut s = self.state();
            if s.closed {
                return Err(DENIED.into());
            }
            if host.owner {
                Pool::renew(
                    &mut s.portal,
                    self.0.hooks.clone(),
                    host.token.clone(),
                    None,
                    host.expires_at,
                )
            } else {
                s.portal = None
            }
        }

        Ok(())
    }

    pub async fn run(&self, cmd: Value, device: Option<&str>) -> Result<Value, String> {
        let _serial = self.0.serial.lock().await;
        let result = self.command(cmd, device).await;
        self.0.hooks.changed();
        result
    }
    async fn command(&self, q: Value, device: Option<&str>) -> Result<Value, String> {
        let mut saved = {
            let s = self.state();
            if s.closed || s.locked {
                return Err(LOCKED.into());
            }
            s.saved.clone()
        };
        let op = field(&q, "operation");
        let id = field(&q, "id");
        if let Some(local) = device {
            if saved.temporary_pid.is_some()
                || self.phone(local).is_none()
                || !matches!(
                    op,
                    "join"
                        | "leave"
                        | "favorite"
                        | "approveMember"
                        | "approveDesktop"
                        | "declineDesktop"
                )
            {
                return Err(DENIED.into());
            }
        }
        if op == "join" {
            let code = field(&q, "code");
            let name = field(&q, "name");
            let long = group_code(code);
            let password = field(&q, "password");
            if saved.current(device).is_some()
                || !(valid(code, 22) || long && (8..=128).contains(&password.chars().count()))
                || name.trim().is_empty()
                || name.encode_utf16().count() > 64
            {
                return Err("请检查设备名称和邀请码".into());
            }
            let mut payload = json!({"name":name,"code":code});
            if q["temporary"] == true {
                if !long || device.is_some() {
                    return Err(DENIED.into());
                }
                let pid = q["clientPid"]
                    .as_u64()
                    .filter(|p| *p > 1 && *p <= i32::MAX as u64)
                    .ok_or(DENIED)?;
                saved.temporary_pid = Some(pid as u32);
                payload["temporary"] = json!(true);
            }
            if device.is_some() {
                if !self.state().active() {
                    return Err(DENIED.into());
                }
                payload["id"] = json!(saved.host.as_ref().ok_or(DENIED)?.id);
            }
            if saved.temporary_pid.is_none() {
                let hooks = self.0.hooks.clone();
                tokio::task::spawn_blocking(move || hooks.prepare())
                    .await
                    .map_err(|_| LOCKED)??;
            }
            let endpoint = if long {
                payload["password"] = json!(password);
                "v1/join-code/enroll"
            } else {
                "v1/enroll"
            };
            let record = Record::parse(call(endpoint, "", payload).await?)?;
            if long && (record.owner || !record.pending) {
                return Err(INVALID.into());
            }
            if let Some(local) = device {
                if record.owner || !record.pending || self.phone(local).is_none() {
                    if !record.owner {
                        let _ = call("v1/leave", &record.token, json!({})).await;
                    }
                    return Err(DENIED.into());
                }
                saved.phones.insert(local.into(), record.clone());
            } else {
                saved.host = Some(record.clone())
            }
            if let Err(e) = self.persist(saved).await {
                let _ = call("v1/leave", &record.token, json!({})).await;
                return Err(e);
            }
            if !record.pending || device.is_some() {
                if self.sync().await.is_ok() {
                    self.0.route_refresh.notify_one();
                }
            }
            return Ok(json!({}));
        }
        let current = saved.current(device).cloned().ok_or("请先加入设备组")?;
        match op {
            "link" if current.owner && self.state().active() => {
                let phone = self.phone(id).ok_or(DENIED)?;
                if self.allowed(id) {
                    return Ok(json!({}));
                }
                if saved.phones.contains_key(id) {
                    return Err("请在设备组处理已有申请".into());
                }
                let name = format!(
                    "{} · {}",
                    field(&phone, "name"),
                    id.chars().take(6).collect::<String>()
                );
                let p =
                    Record::parse(call("v1/link", &current.token, json!({"name":name})).await?)?;
                if p.owner || p.pending || p.id == current.id || p.expires_at > current.expires_at {
                    return Err(INVALID.into());
                }
                saved.phones.insert(id.into(), p.clone());
                let result = if self.phone(id).is_some() && self.state().active() {
                    self.persist(saved).await
                } else {
                    Err(DENIED.into())
                };
                if let Err(e) = result {
                    let _ = call("v1/revoke", &current.token, json!({"id":p.id})).await;
                    return Err(e);
                }
                self.state().list.push(Device {
                    identity: p.identity,
                    online: false,
                    last_seen: 0,
                    favorite: false,
                });
            }
            "leave" if device.is_none() && saved.temporary_pid.is_some() => {
                self.end_temporary().await;
                return Ok(json!({}));
            }
            "leave" => match call("v1/leave", &current.token, json!({})).await {
                Ok(_) | Err(Failure(401)) => self.remove(device).await?,
                Err(e) => return Err(e.into()),
            },
            "setApprover" | "setDesktopApprover"
                if device.is_none() && current.owner && q["on"].is_boolean() =>
            {
                let (local, phone) = saved
                    .phones
                    .iter_mut()
                    .find(|(_, p)| p.id == id)
                    .ok_or(DENIED)?;
                let on = q["on"] == true;
                if on
                    && (!phone.active()
                        || !self.state().active()
                        || self.phone(local).is_none_or(|d| d["readOnly"] != false))
                {
                    return Err("仅支持已授权的非只读个人设备".into());
                }
                if op == "setDesktopApprover" {
                    phone.desktop_approver = on;
                    let local = local.clone();
                    self.persist(saved).await?;
                    if !on {
                        self.state().approvals.retain(|a| a.local != local);
                    }
                } else {
                    phone.approver = on;
                    self.persist(saved).await?;
                }
            }
            "approveDesktop" | "declineDesktop" if device.is_some() && current.desktop_approver => {
                return self.review_desktop(device.ok_or(DENIED)?, &q).await;
            }
            "approveMember" if device.is_some() && current.approver && valid(id, 22) => {
                let host = saved.host.as_ref().filter(|h| h.owner).ok_or(DENIED)?;
                let local = device.ok_or(DENIED)?;
                if !self.allowed(local)
                    || self.phone(local).is_none_or(|d| d["readOnly"] != false)
                    || !self.state().list.iter().any(|d| {
                        d.identity.id == id && d.identity.pending && d.identity.expires_at > now()
                    })
                {
                    return Err(DENIED.into());
                }
                call("v1/approve", &host.token, json!({"id":id})).await?;
                self.sync().await?;
            }
            "joinSetup" | "joinPassword" if current.owner => {
                let password = field(&q, "password");
                if !(8..=128).contains(&password.chars().count()) {
                    return Err("入组密码长度应为 8 至 128 个字符".into());
                }
                let body = json!({"password":password});
                if op == "joinPassword" {
                    call("v1/join-code/password", &current.token, body).await?;
                    return Ok(json!({}));
                }
                // Preflight the same protected storage before rotating either secret.
                let hooks = self.0.hooks.clone();
                tokio::task::spawn_blocking(move || hooks.prepare())
                    .await
                    .map_err(|_| LOCKED)??;
                let reply = call("v1/join-code/set", &current.token, body)
                    .await
                    .map_err(|e| match e {
                        Failure(404) => "请先升级设备协调服务，再开启长期加入码".to_string(),
                        _ => String::from(e),
                    })?;
                let code = field(&reply, "code");
                let renewal = field(&reply, "renewalToken");
                if !group_code(code) || !valid(renewal, 43) {
                    return Err(INVALID.into());
                }
                if let Some(end) = reply["expiresAt"].as_u64().filter(|end| *end > now()) {
                    saved.host.as_mut().ok_or(DENIED)?.identity.expires_at = end;
                }
                saved.join_code = Some(code.into());
                saved.renewal = Some(renewal.into());
                self.persist(saved)
                    .await
                    .map_err(|_| "云端已重置加入码，本机保存失败，请检查安全存储后重新设置")?;
                return Ok(json!({"connectInvite":code}));
            }
            "joinShow" if current.owner => {
                let code = saved.join_code.ok_or("请先设置长期加入码")?;
                return Ok(json!({"connectInvite":code}));
            }
            "joinDisable" if current.owner => {
                call("v1/join-code/disable", &current.token, json!({})).await?;
                saved.join_code = None;
                self.persist(saved).await?;
                return Ok(json!({}));
            }
            "invite" if current.owner => {
                let invite = call("v1/invite", &current.token, json!({})).await?;
                if !valid(field(&invite, "code"), 22) {
                    return Err("无效邀请".into());
                }
                return Ok(json!({"connectInvite":invite["code"]}));
            }
            "favorite" if valid(id, 22) && q["on"].is_boolean() => {
                call("v1/favorite", &current.token, json!({"id":id,"on":q["on"]})).await?;
                if let Some(local) = device {
                    let favorites = &mut saved.phones.get_mut(local).unwrap().favorites;
                    favorites.retain(|k| k != id);
                    if q["on"] == true {
                        favorites.push(id.into())
                    }
                    self.persist(saved).await?;
                } else {
                    self.sync().await?
                }
            }
            "approve" | "revoke" if current.owner && valid(id, 22) => {
                call(&format!("v1/{op}"), &current.token, json!({"id":id})).await?;
                if op == "revoke" {
                    if let Some((local, _)) = saved.phones.iter().find(|(_, p)| p.id == id) {
                        self.remove(Some(local)).await?;
                    }
                }
                self.sync().await?;
            }
            "refresh" => {
                {
                    let mut s = self.state();
                    s.blocked = false;
                    if s.group.as_ref().is_some_and(Pool::rejected) {
                        s.group = None
                    }
                }
                self.sync().await?;
                self.0.route_refresh.notify_one();
            }
            "routeRequest" | "routeApprove" | "routeOpen" | "routeClose" => {
                return self.route(&current, op, id, field(&q, "purpose")).await
            }
            _ => return Err("无效的设备操作".into()),
        }
        Ok(json!({}))
    }
}
