//! Local consent for paired devices. Never persist host invitations or pairing secrets.
#[path = "quick_targets.rs"]
mod targets;
use super::{
    can_share_desktop, desktop_duration, desktop_origin, dispatch_request, manage_locked, Remote,
    Request, PAIRED_MINUTES,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Preference {
    origin: String,
    id: String,
    created_at: u64,
    minutes: u64,
    auto_start: bool,
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    let file = if cfg!(debug_assertions) {
        "desktop-quick-dev.json"
    } else {
        "desktop-quick.json"
    };
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("codex-remote-public")
        .join(super::server::current().map_or("local", |s| &s.profile))
        .join(file))
}

// New grants are appended so the island can still resume a single explicit
// selection. Only one timed shortcut may coexist with the paired grants.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Preferences {
    grants: Vec<Preference>,
}

impl Preferences {
    fn find(&self, id: &str) -> Option<&Preference> {
        self.grants.iter().find(|p| p.id == id)
    }

    fn selected(&self, status: &Value) -> Option<&Preference> {
        self.grants.iter().rev().find(|p| p.valid(status))
    }

    fn with(&self, pref: Preference, status: &Value) -> Self {
        let mut updated = self.clone();
        updated.grants.retain(|p| {
            multi(status) && p.id != pref.id && (pref.trusted() || p.trusted()) && p.valid(status)
        });
        updated.grants.push(pref);
        updated
    }

    fn pause(&mut self, id: Option<&str>) {
        for pref in &mut self.grants {
            if id.is_none_or(|id| id == pref.id) {
                pref.auto_start = false;
            }
        }
    }
}

fn multi(status: &Value) -> bool {
    status["state"]["desktopMultiGrant"] == true
}

fn read(file: &Path) -> Result<Preferences, String> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Saved {
        Current(Preferences),
        Legacy(Preference),
    }
    let bytes = match fs::read(file) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Preferences::default()),
        Err(e) => return Err(e.to_string()),
    };
    const INVALID: &str = "远控快捷设置无效，请重新设置";
    let prefs = match serde_json::from_slice(&bytes).map_err(|_| INVALID)? {
        Saved::Current(prefs) => prefs,
        Saved::Legacy(pref) => Preferences { grants: vec![pref] },
    };
    let mut ids = BTreeSet::new();
    if prefs
        .grants
        .iter()
        .any(|p| p.id.is_empty() || !ids.insert(&p.id))
        || prefs.grants.iter().filter(|p| !p.trusted()).count() > 1
    {
        return Err(INVALID.into());
    }
    Ok(prefs)
}

fn save(file: &Path, prefs: &Preferences) -> Result<(), String> {
    if prefs.grants.is_empty() {
        match fs::remove_file(file) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    } else {
        crate::config::atomic_write(file, &serde_json::to_vec(prefs).map_err(|e| e.to_string())?)
    }
}

fn devices(status: &Value) -> impl Iterator<Item = &Value> {
    status["state"]["devices"].as_array().into_iter().flatten()
}

fn active(status: &Value) -> Option<&Value> {
    devices(status)
        .find(|d| d["desktop"] == true && d["desktopConnected"] == true)
        .or_else(|| devices(status).find(|d| d["desktop"] == true))
}

fn granted(status: &Value, id: &str) -> bool {
    devices(status).any(|d| d["desktop"] == true && d["id"] == id)
}

fn can_trust(status: &Value) -> bool {
    let state = &status["state"];
    desktop_origin(status).is_some()
        && state["background"] == true
        && state["desktopPairingLifetime"] == true
        && state["desktopDurations"] == true
}

const RESELECT: &str = "设备或网关已变化，请重新设置快捷远控";
const PAUSE_FIRST: &str = "请先停止当前的随时连接";

impl Preference {
    fn trusted(&self) -> bool {
        self.minutes == PAIRED_MINUTES
    }

    fn remaining(&self, now: SystemTime) -> Option<Duration> {
        let paired = UNIX_EPOCH.checked_add(Duration::from_millis(self.created_at))?;
        let lifetime = Duration::from_secs(PAIRED_MINUTES * 60);
        lifetime
            .checked_sub(now.duration_since(paired).ok()?)
            .filter(|d| !d.is_zero())
    }

    fn select(status: &Value, id: &str, minutes: u64, auto_start: bool) -> Result<Self, String> {
        let state = &status["state"];
        let mut origin = desktop_origin(status).ok_or("请先开启公网 HTTPS 服务")?;
        // Existing shortcuts are bound to the device store, independently of its public URL.
        if origin == super::portal() && state["background"] == true {
            if let Some(store) = state["storeOrigin"].as_str() {
                origin = super::origin(store)?;
            }
        }
        if !can_share_desktop(state, id) {
            return Err("请选择具有全部项目操作权限的个人设备".into());
        }
        if minutes == PAIRED_MINUTES {
            if !can_trust(status) {
                return Err(RESELECT.into());
            }
        } else if desktop_duration(minutes).is_none()
            || (minutes != 15 && state["desktopDurations"] != true)
        {
            return Err("无效的远控时长".into());
        }
        if auto_start && state["background"] != true {
            return Err("请先开启登录后台服务".into());
        }
        let created_at = devices(status)
            .find(|d| d["id"] == id)
            .and_then(|d| d["createdAt"].as_u64())
            .ok_or("请重新配对设备")?;
        Ok(Self {
            origin,
            id: id.to_owned(),
            created_at,
            minutes,
            auto_start,
        })
    }

    fn valid(&self, status: &Value) -> bool {
        (!self.trusted() || self.remaining(SystemTime::now()).is_some())
            && Self::select(status, &self.id, self.minutes, self.auto_start).as_ref() == Ok(self)
    }

    fn restore_request(&self, status: &Value, local_host: bool) -> Option<Request> {
        if !self.trusted() || !self.auto_start || (local_host && granted(status, &self.id)) {
            return None;
        }
        self.start(status).ok()
    }

    fn start(&self, status: &Value) -> Result<Request, String> {
        if !self.valid(status) || (self.trusted() && !self.auto_start) {
            return Err(RESELECT.into());
        }
        if !multi(status) && active(status).is_some_and(|d| d["id"] != self.id) {
            return Err("其他设备正在远控，请先停止远控".into());
        }
        Ok(Request::Desktop {
            id: self.id.clone(),
            enabled: true,
            minutes: Some(self.minutes),
            invitation: None,
        })
    }
}

pub(super) fn pairing_ttl(app: &AppHandle, status: &Value, id: &str) -> Result<Duration, String> {
    let prefs = read(&path(app)?)?;
    let pref = prefs.find(id).filter(|p| p.trusted()).ok_or(RESELECT)?;
    pref.start(status)?;
    pref.remaining(SystemTime::now())
        .ok_or_else(|| RESELECT.into())
}

pub(super) fn check_temporary(app: &AppHandle, status: &Value, id: &str) -> Result<(), String> {
    if read(&path(app)?)?
        .grants
        .iter()
        .any(|p| (!multi(status) || p.id == id) && p.trusted() && p.auto_start && p.valid(status))
    {
        return Err(PAUSE_FIRST.into());
    }
    Ok(())
}

// A per-process UI generation marker, never an authorization credential.
// Recheck it under the grant lock before acting on a previously rendered row.
fn resume_marker(status: &Value, selected: Option<&Preference>, d: &Value) -> Option<String> {
    use std::hash::{BuildHasher, RandomState};
    static HASHER: std::sync::OnceLock<RandomState> = std::sync::OnceLock::new();
    let pref = selected?;
    let group = &status["state"]["connect"];
    if group["enabled"] != true
        || group["online"] != true
        || group["pending"] == true
        || d["pending"] == true
        || d["online"] != true
        || d["localId"] != pref.id
        || active(status).is_some()
    {
        return None;
    }
    let marker = HASHER.get_or_init(RandomState::new).hash_one((
        d["id"].as_str()?,
        &pref.origin,
        &pref.id,
        pref.created_at,
        pref.minutes,
    ));
    Some(format!("{marker:016x}"))
}

fn summary(status: &Value, prefs: &Preferences, settings: bool) -> Value {
    let current = active(status);
    let selected = prefs.selected(status);
    let target = selected.and_then(|p| devices(status).find(|d| d["id"] == p.id));
    let mut result = json!({
        "running": desktop_origin(status).is_some(),
        "portalOnline": status["state"]["portalOrigin"] == super::portal(),
        "active": current.is_some(),
        "until": current.map(|d|&d["desktopUntil"]),
        "configured": selected.is_some(),
        "autoStart": selected.is_some_and(|p|p.auto_start),
        "canAutoStart": status["state"]["background"]==true,
        "minutes": selected.filter(|p|!p.trusted()).map(|p|p.minutes),
        "trusted": selected.is_some_and(Preference::trusted),
        "canTrust": can_trust(status),
        "name": current.or(target).map(|d|&d["name"])
    });
    if !settings {
        let group = &status["state"]["connect"];
        if group["enabled"] == true {
            let members: Vec<_> = group["devices"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|d| d["id"].is_string() && d["id"] != group["id"])
                .map(|d| {
                    let local_index = d["localId"].as_str().and_then(|id| {
                        devices(status)
                            .filter(|local| local["guest"] != true)
                            .position(|local| local["id"] == id)
                    });
                    json!({
                        "name": d["name"].as_str().unwrap_or("Device"),
                        "pending": d["pending"] == true,
                        "online": group["online"] == true && d["online"] == true,
                        "favorite": d["favorite"] == true,
                        "resumeMarker": resume_marker(status,selected,d), "localIndex": local_index,
                    })
                })
                .collect();
            result["group"] = json!({"online":group["online"]==true,
                "pending":group["pending"]==true,"members":members});
        }
        // Only expose presentation fields to the island. Selection stays in settings.
        result["devices"] = Value::Array(
            devices(status)
                .filter(|d| d["guest"] != true)
                .map(|d| {
                    json!({
                        "name": d["name"].as_str().unwrap_or("Browser"),
                        "desktop": d["desktop"] == true,
                        "desktopConnected": d["desktop"] == true && d["desktopConnected"] == true,
                        "desktopUntil": d["desktopUntil"].as_u64(),
                        "readOnly": d["readOnly"] != false,
                        "lastSeenAt": d["lastSeen"].as_u64(),
                    })
                })
                .collect(),
        );
    }
    if settings {
        result["multiGrant"] = json!(multi(status));
        result["grants"] = Value::Array(prefs.grants.iter().filter(|p| p.valid(status)).filter_map(|p| {
            let d = devices(status).find(|d| d["id"] == p.id)?;
            Some(json!({
                "id":p.id, "name":d["name"], "trusted":p.trusted(), "autoStart":p.auto_start,
                "minutes":(!p.trusted()).then_some(p.minutes),
                "active":d["desktop"]==true,
                "connected":d["desktop"]==true && d["desktopConnected"]==true,
                "until":d["desktopUntil"].as_u64(),
            }))
        }).collect());
        result["id"] = json!(selected.map(|p| &p.id));
        result["name"] = json!(target.map(|d| &d["name"]));
    }
    result
}

pub(super) fn summary_for_settings(app: &AppHandle, status: &Value) -> Value {
    let pref = path(app).and_then(|file| read(&file)).unwrap_or_default();
    summary(status, &pref, true)
}

pub(super) fn notify(app: &AppHandle) {
    let _ = app.emit_to("island", "desktop-quick-changed", ());
}

// Invalidate in-flight QR confirmations even if a stop leaves an empty or
// already-paused preference file unchanged.
static STOP_GENERATION: AtomicU64 = AtomicU64::new(0);
static RESTORE_BLOCKED: AtomicBool = AtomicBool::new(false);

fn stop_preference(file: &Path, request: &Request) -> Result<(), String> {
    STOP_GENERATION.fetch_add(1, Ordering::Relaxed);
    match request {
        Request::DisableBackground | Request::Stop => save(file, &Preferences::default()),
        Request::Revoke { id } => {
            let mut prefs = read(file)?;
            prefs.grants.retain(|p| p.id != *id);
            save(file, &prefs)
        }
        Request::Desktop {
            enabled: false, id, ..
        } => {
            let mut prefs = read(file)?;
            prefs.pause(Some(id));
            save(file, &prefs)
        }
        _ => Ok(()),
    }
}

pub(super) fn on_stop(app: &AppHandle, request: &Request) -> Result<(), String> {
    if matches!(
        request,
        Request::Stop
            | Request::DisableBackground
            | Request::Revoke { .. }
            | Request::Desktop { enabled: false, .. }
    ) {
        if let Err(error) = path(app).and_then(|file| stop_preference(&file, request)) {
            // Never start a stopped grant from stale disk state.
            RESTORE_BLOCKED.store(true, Ordering::Relaxed);
            return Err(error);
        }
    }
    Ok(())
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Status,
    Targets,
    SetTarget,
    OpenTarget,
    Settings,
    PairAnytime,
    Trust,
    Clear,
    Start,
    Stop,
}

fn allowed(label: &str, action: Action) -> bool {
    match label {
        "island" => matches!(
            action,
            Action::Status | Action::Settings | Action::Start | Action::Stop | Action::OpenTarget
        ),
        label if super::can_manage_remote(label) => matches!(
            action,
            Action::Trust
                | Action::Clear
                | Action::Targets
                | Action::SetTarget
                | Action::PairAnytime
                | Action::Stop
        ),
        _ => false,
    }
}

#[tauri::command]
pub async fn desktop_quick_control(
    app: AppHandle,
    window: tauri::WebviewWindow,
    remote: tauri::State<'_, Remote>,
    action: Action,
    target: Option<String>,
    id: Option<String>,
) -> Result<Value, String> {
    if !allowed(window.label(), action) {
        return Err("此窗口不能管理快捷远控".into());
    }
    if action == Action::Settings {
        crate::builtins::remotedesk::show_remotedesk_window(app)?;
        return Ok(Value::Null);
    }
    let _lock = remote.1.lock().await;
    if action == Action::Stop {
        return stop_all(&app, &remote, window.label() != "island").await;
    }
    let file = path(&app)?;
    let previous = read(&file)?;
    let mut status = match dispatch_request(&app, &remote, Request::Status).await {
        Ok(status) => status,
        Err(_) if action == Action::Clear && !remote.2.lock().unwrap().is_empty() => Value::Null,
        Err(e) => return Err(e),
    };
    if matches!(
        action,
        Action::Targets | Action::SetTarget | Action::OpenTarget
    ) {
        return targets::apply(
            &app,
            &status,
            action,
            id.as_deref(),
            target.as_deref(),
            Value::Null,
        );
    }
    if !multi(&status)
        && previous.grants.len() > 1
        && !matches!(action, Action::Clear | Action::Status)
    {
        return Err("请先更新兼容后台服务".into());
    }
    let selected = previous.selected(&status);
    let trusted = selected.filter(|p| p.trusted());
    match action {
        Action::PairAnytime => {
            if !can_trust(&status) || status["state"]["anytimePairSupported"] != true {
                return Err("请更新并开启兼容后台服务".into());
            }
            if selected.map(|p| p.id.as_str()) != id.as_deref() {
                return Err(RESELECT.into());
            }
            let owner = active(&status);
            if !multi(&status)
                && owner.is_some_and(|d| {
                    d["desktopConnected"] == true
                        || d["id"].as_str() != trusted.map(|p| p.id.as_str())
                })
            {
                return Err("请先结束当前远控".into());
            }
            let origin = desktop_origin(&status).ok_or(RESELECT)?;
            let generation = STOP_GENERATION.load(Ordering::Relaxed);
            let home = app.path().home_dir().map_err(|e| e.to_string())?;
            let ticket = format!("{:032x}", rand::random::<u128>());
            let issued = super::background::anytime_snapshot(&home, Some(&ticket)).await?;
            if issued["state"]["pair"]["anytime"] != true
                || desktop_origin(&issued).as_ref() != Some(&origin)
            {
                return Err(RESELECT.into());
            }
            let code = issued["state"]["pair"]["code"]
                .as_str()
                .ok_or(RESELECT)?
                .to_owned();
            // Do not hold the grant lock while waiting for a phone to scan.
            drop(_lock);
            let deadline = tokio::time::Instant::now() + Duration::from_secs(125);
            while tokio::time::Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(600)).await;
                if generation != STOP_GENERATION.load(Ordering::Relaxed) {
                    return Ok(Value::Null);
                }
                let Ok(snapshot) = super::background::anytime_snapshot(&home, None).await else {
                    continue;
                };
                if snapshot["state"]["pair"]["code"] == code {
                    continue;
                }
                if snapshot["state"]["anytimeClaim"]["ticket"] != ticket {
                    return Ok(Value::Null);
                }
                let _guard = remote.1.lock().await;
                let mut current = super::background::anytime_snapshot(&home, None).await?;
                if generation != STOP_GENERATION.load(Ordering::Relaxed)
                    || read(&file)? != previous
                    || desktop_origin(&current).as_ref() != Some(&origin)
                    || multi(&status) != multi(&current)
                {
                    return Err(RESELECT.into());
                }
                let pref = claimed_preference(&current, &ticket)?;
                let already_active =
                    granted(&current, &pref.id) && previous.find(&pref.id) == Some(&pref);
                if !already_active {
                    if let Some(old) = active(&current).filter(|_| !multi(&current)) {
                        let old_id = old["id"].as_str().ok_or(RESELECT)?;
                        if old["desktopConnected"] == true
                            || trusted.map(|p| p.id.as_str()) != Some(old_id)
                        {
                            return Err("请先结束当前远控".into());
                        }
                        current =
                            manage_locked(&app, &remote, stop_request(old_id.to_owned()), true)
                                .await?;
                    }
                    enable_trust(&app, &remote, &file, &previous, pref.clone(), &current).await?;
                }
                // Directory I/O must never delay a local stop. Only a redeemed
                // one-use code can reach this path, including a trusted rescan.
                drop(_guard);
                let linked = link_scanned(&app, &home, &issued, &pref)
                    .await
                    .unwrap_or(false);
                notify(&app);
                return Ok(json!({"groupLinked":linked}));
            }
            return Ok(Value::Null);
        }
        Action::Trust => {
            let id = id.as_deref().ok_or("请选择个人设备")?;
            if !multi(&status) && trusted.is_some_and(|p| p.id != id) {
                return Err("请先取消原设备的信任".into());
            }
            let pref = Preference::select(&status, id, PAIRED_MINUTES, true)?;
            status = enable_trust(&app, &remote, &file, &previous, pref, &status).await?;
        }
        Action::Clear => {
            let mut next = previous.clone();
            if let Some(pref) = id
                .as_deref()
                .and_then(|id| previous.find(id))
                .filter(|p| p.trusted())
            {
                next.grants.retain(|p| p.id != pref.id);
                let saved = save(&file, &next);
                if granted(&status, &pref.id) || remote.2.lock().unwrap().contains_key(&pref.id) {
                    status =
                        manage_locked(&app, &remote, stop_request(pref.id.clone()), true).await?;
                }
                saved?;
            } else if id.is_none() && window.label() == crate::builtins::remotedesk::LABEL {
                next.grants.retain(Preference::trusted);
                save(&file, &next)?;
            } else {
                return Err(RESELECT.into());
            }
            notify(&app);
        }
        Action::Start if active(&status).is_none() => {
            if let Some(expected) = id.as_deref() {
                let matches = status["state"]["connect"]["devices"]
                    .as_array()
                    .is_some_and(|rows| {
                        rows.iter().any(|d| {
                            resume_marker(&status, selected, d).as_deref() == Some(expected)
                        })
                    });
                if !matches {
                    return Err(RESELECT.into());
                }
            }
            let mut pref = selected.cloned().ok_or("请先设置快捷远控设备")?;
            if pref.trusted() {
                pref.auto_start = true;
                status = enable_trust(&app, &remote, &file, &previous, pref, &status).await?;
            } else {
                status = manage_locked(&app, &remote, pref.start(&status)?, true).await?;
                notify(&app);
            }
        }
        _ => {}
    }
    let result = summary(&status, &read(&file)?, window.label() != "island");
    if window.label() == "island" && result.get("group").is_some() {
        return targets::apply(&app, &status, action, None, None, result);
    }
    Ok(result)
}

// Restrict enrollment to the owner group in which the code was issued.
// A previous invitation can only be approved for this exact local pairing.
fn scan_command(
    issued: &Value,
    current: &Value,
    pref: &Preference,
) -> Result<Option<Request>, String> {
    let before = &issued["state"]["connect"];
    let group = &current["state"]["connect"];
    if !pref.valid(current)
        || !granted(current, &pref.id)
        || before["owner"] != true
        || before["hostId"].as_str().is_none()
        || group["hostId"] != before["hostId"]
        || group["canLink"] != true
    {
        return Err(RESELECT.into());
    }
    let member = group["devices"]
        .as_array()
        .ok_or(RESELECT)?
        .iter()
        .find(|d| d["localId"] == pref.id);
    let command = match member {
        Some(d) if d["pending"] == true => super::ConnectCommand::Approve {
            id: d["id"].as_str().ok_or(RESELECT)?.to_owned(),
        },
        Some(_) => return Ok(None),
        None => super::ConnectCommand::Link {
            id: pref.id.clone(),
        },
    };
    Ok(Some(Request::Connect { command }))
}

async fn link_scanned(
    app: &AppHandle,
    home: &Path,
    issued: &Value,
    pref: &Preference,
) -> Result<bool, String> {
    let current = super::background::anytime_snapshot(home, None).await?;
    let Some(request) = scan_command(issued, &current, pref)? else {
        return Ok(true);
    };
    let status = super::background::dispatch(home, &super::service_base(app)?, &request)
        .await?
        .ok_or(RESELECT)?;
    Ok(status["state"]["connect"]["devices"]
        .as_array()
        .is_some_and(|list| {
            list.iter()
                .any(|d| d["localId"] == pref.id && d["pending"] == false)
        }))
}

fn claimed_preference(status: &Value, ticket: &str) -> Result<Preference, String> {
    let claim = &status["state"]["anytimeClaim"];
    if claim["ticket"] != ticket || ticket.is_empty() {
        return Err(RESELECT.into());
    }
    let id = claim["id"].as_str().ok_or(RESELECT)?;
    let pref = Preference::select(status, id, PAIRED_MINUTES, true)?;
    if claim["createdAt"].as_u64() != Some(pref.created_at) || !pref.valid(status) {
        return Err(RESELECT.into());
    }
    Ok(pref)
}

fn stop_request(id: String) -> Request {
    Request::Desktop {
        id,
        enabled: false,
        minutes: None,
        invitation: None,
    }
}

// Stop native input and capture together, before any IPC call that could
// time out. Pause dormant grants too, including login shortcuts.
async fn stop_all(app: &AppHandle, remote: &Remote, settings: bool) -> Result<Value, String> {
    STOP_GENERATION.fetch_add(1, Ordering::Relaxed);
    let hosts = std::mem::take(&mut *remote.2.lock().unwrap());
    futures_util::future::join_all(hosts.into_values().map(|host| host.stop())).await;
    let mut prefs = Preferences::default();
    let mut failure = path(app)
        .and_then(|file| {
            prefs = read(&file)?;
            prefs.pause(None);
            save(&file, &prefs)
        })
        .err();
    if failure.is_some() {
        RESTORE_BLOCKED.store(true, Ordering::Relaxed);
    }
    notify(app);
    if let Ok(home) = app.path().home_dir() {
        let _ = super::background::approved_desktop(
            &home,
            json!({"action":"desktopApproval","cancel":true}),
        )
        .await;
    }
    let mut status = dispatch_request(app, remote, Request::Status).await?;
    let ids: Vec<_> = devices(&status)
        .filter(|d| d["desktop"] == true)
        .filter_map(|d| d["id"].as_str().map(str::to_owned))
        .collect();
    for id in ids {
        match dispatch_request(app, remote, stop_request(id)).await {
            Ok(next) => status = next,
            Err(e) => {
                failure.get_or_insert(e);
            }
        }
    }
    notify(app);
    if let Some(e) = failure {
        return Err(e);
    }
    let result = summary(&status, &prefs, settings);
    if !settings && result.get("group").is_some() {
        return targets::apply(app, &status, Action::Stop, None, None, result);
    }
    Ok(result)
}

async fn enable_trust(
    app: &AppHandle,
    remote: &Remote,
    file: &Path,
    previous: &Preferences,
    pref: Preference,
    status: &Value,
) -> Result<Value, String> {
    let request = pref.start(status)?;
    save(file, &previous.with(pref, status))?;
    let result = manage_locked(app, remote, request, true).await;
    if result.is_err() {
        if let Err(error) = save(file, previous) {
            RESTORE_BLOCKED.store(true, Ordering::Relaxed);
            return Err(error);
        }
    } else {
        notify(app);
    }
    remote.3.notify_one();
    result
}

// At login launchd and DevLauncher can start in either order. Retry only while
// waiting for the gateway, never renew timed access in the background.
pub(crate) fn restore_at_launch(app: &AppHandle) {
    let Ok(file) = path(app) else { return };
    watch_approved_desktops(app.clone());
    watch_trusted(app.clone(), file.clone());
    let Some(initial) = read(&file)
        .ok()
        .and_then(|p| p.grants.into_iter().find(|p| p.auto_start && !p.trusted()))
    else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let remote = app.state::<Remote>();
        for delay in [0, 1, 2, 4, 8, 15, 30] {
            tokio::time::sleep(Duration::from_secs(delay)).await;
            let _lock = remote.1.lock().await;
            let Ok(prefs) = read(&file) else { return };
            if RESTORE_BLOCKED.load(Ordering::Relaxed)
                || prefs.find(&initial.id) != Some(&initial)
                || remote.2.lock().unwrap().contains_key(&initial.id)
            {
                return;
            }
            let Ok(status) = dispatch_request(&app, &remote, Request::Status).await else {
                continue;
            };
            if status["state"].is_null() {
                continue;
            }
            if !multi(&status) && prefs.grants.len() > 1 {
                return;
            }
            let Ok(request) = initial.start(&status) else {
                return;
            };
            if let Err(e) = manage_locked(&app, &remote, request, true).await {
                eprintln!("Could not restore desktop access: {e}");
            }
            notify(&app);
            return;
        }
    });
}

// Mobile approvals never enter saved shortcuts. The login agent supplies
// only a one-use request ID; capture and input stay in the signed desktop app.
fn watch_approved_desktops(app: AppHandle) {
    let Ok(home) = app.path().home_dir() else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        let remote = app.state::<Remote>();
        loop {
            tokio::time::sleep(Duration::from_secs(3)).await;
            let generation = STOP_GENERATION.load(Ordering::Relaxed);
            let Ok(snapshot) =
                super::background::approved_desktop(&home, json!({"action":"desktopApproval"}))
                    .await
            else {
                tokio::time::sleep(Duration::from_secs(12)).await;
                continue;
            };
            let claim = &snapshot["claim"];
            let (Some(id), Some(ticket)) = (claim["id"].as_str(), claim["request"].as_str()) else {
                continue;
            };
            if id.is_empty() || ticket.len() != 22 {
                continue;
            }
            let _lock = remote.1.lock().await;
            if RESTORE_BLOCKED.load(Ordering::Relaxed)
                || STOP_GENERATION.load(Ordering::Relaxed) != generation
            {
                continue;
            }
            let Ok(current) = dispatch_request(&app, &remote, Request::Status).await else {
                continue;
            };
            if desktop_origin(&current).is_none()
                || !can_share_desktop(&current["state"], id)
                || granted(&current, id)
                || check_temporary(&app, &current, id).is_err()
            {
                continue;
            }
            let Ok(host) =
                crate::builtins::remotedesk::Host::phone(app.clone(), Duration::from_secs(900))
                    .await
            else {
                continue;
            };
            let mut cmd = host.invitation();
            cmd["action"] = json!("desktop");
            cmd["id"] = json!(id);
            cmd["minutes"] = json!(15);
            cmd["enabled"] = json!(true);
            cmd["phoneApproval"] = json!(ticket);
            match super::background::approved_desktop(&home, cmd).await {
                Ok(state) if granted(&json!({"state":state}), id) => {
                    let previous = remote.2.lock().unwrap().insert(id.to_owned(), host);
                    if let Some(old) = previous {
                        old.stop().await;
                    }
                    notify(&app);
                }
                _ => host.stop().await,
            }
        }
    });
}

// The login service can restart independently. Only a saved, enabled pairing
// may be restored. An ordinary temporary grant must never be refreshed here.
fn watch_trusted(app: AppHandle, file: PathBuf) {
    tauri::async_runtime::spawn(async move {
        let remote = app.state::<Remote>();
        let mut wait = Some(Duration::ZERO);
        loop {
            match wait {
                Some(delay) => tokio::select! {
                    _ = remote.3.notified() => {},
                    _ = tokio::time::sleep(delay) => {},
                },
                None => remote.3.notified().await,
            }
            wait = None;
            let Ok(prefs) = read(&file) else {
                continue;
            };
            let mut snapshot = None;
            let generation = STOP_GENERATION.load(Ordering::Relaxed);
            for pref in prefs
                .grants
                .iter()
                .filter(|p| p.trusted() && p.auto_start && p.remaining(SystemTime::now()).is_some())
            {
                // Reacquire between grants so an emergency stop never waits
                // behind a full batch of native hosts.
                let _lock = remote.1.lock().await;
                wait.get_or_insert(Duration::from_secs(10));
                if RESTORE_BLOCKED.load(Ordering::Relaxed)
                    || STOP_GENERATION.load(Ordering::Relaxed) != generation
                    || read(&file).as_ref() != Ok(&prefs)
                {
                    break;
                }
                if snapshot.is_none() {
                    let Ok(status) = dispatch_request(&app, &remote, Request::Status).await else {
                        break;
                    };
                    if status["state"].is_null() || (!multi(&status) && prefs.grants.len() > 1) {
                        break;
                    }
                    snapshot = Some(status);
                }
                let status = snapshot.as_ref().unwrap();
                let local_host = remote
                    .2
                    .lock()
                    .unwrap()
                    .get(&pref.id)
                    .is_some_and(|host| host.running());
                let Some(request) = pref.restore_request(status, local_host) else {
                    continue;
                };
                match manage_locked(&app, &remote, request, true).await {
                    Ok(status) => snapshot = Some(status),
                    Err(e) => {
                        eprintln!("Could not restore paired desktop: {e}");
                        wait = Some(Duration::from_secs(60));
                    }
                }
                notify(&app);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one(pref: &Preference) -> Preferences {
        Preferences {
            grants: vec![pref.clone()],
        }
    }

    fn gateway() -> Value {
        json!({"running":true,"state":{
        "url":"https://phone.example", "background":true,
        "desktopSupported":true,"desktopDurations":true,
        "pair":{"code":"hidden"},"devices":[
            {"id":"one","createdAt":21,"name":"My phone","readOnly":false,"projects":[]},
            {"id":"two","createdAt":22,"name":"Tablet","readOnly":false,"projects":[]}
        ]}})
    }

    fn paired() -> (Value, Preference, Preference) {
        let mut s = gateway();
        s["state"]["desktopMultiGrant"] = json!(true);
        s["state"]["desktopPairingLifetime"] = json!(true);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        s["state"]["devices"][0]["createdAt"] = json!(now - 3000);
        s["state"]["devices"][1]["createdAt"] = json!(now - 2000);
        let a = Preference::select(&s, "one", PAIRED_MINUTES, true).unwrap();
        let b = Preference::select(&s, "two", PAIRED_MINUTES, true).unwrap();
        (s, a, b)
    }

    #[test]
    fn paired_legacy_migration_and_device_local_revocation() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("quick.json");
        let (status, a, b) = paired();
        fs::write(&file, serde_json::to_vec(&a).unwrap()).unwrap();
        let original = read(&file).unwrap();
        assert_eq!(original, one(&a));
        let both = original.with(b.clone(), &status);
        save(&file, &both).unwrap();
        assert_eq!(read(&file).unwrap(), both);
        stop_preference(&file, &stop_request(a.id.clone())).unwrap();
        let paused = read(&file).unwrap();
        assert!(!paused.find("one").unwrap().auto_start);
        assert_eq!(paused.find("two"), Some(&b));
        stop_preference(&file, &Request::Revoke { id: a.id.clone() }).unwrap();
        assert_eq!(read(&file).unwrap(), one(&b));
        stop_preference(&file, &Request::Stop).unwrap();
        assert!(!file.exists());
        fs::write(&file, serde_json::to_vec(&json!({"grants":[a,a]})).unwrap()).unwrap();
        assert!(read(&file).is_err());
    }

    #[test]
    fn grants_restore_independently_and_never_resume_after_global_stop() {
        let (mut status, a, b) = paired();
        let mut both = one(&a).with(b.clone(), &status);
        status["state"]["devices"][1]["desktop"] = json!(true);
        status["state"]["devices"][1]["desktopConnected"] = json!(true);
        assert!(a.restore_request(&status, true).is_some());
        assert!(b.restore_request(&status, true).is_none());
        status["state"]["devices"][0]["desktop"] = json!(true);
        let details = summary(&status, &both, true);
        assert_eq!(details["multiGrant"], true);
        assert_eq!(details["grants"][0]["id"], "one");
        assert_eq!(details["grants"][1]["id"], "two");
        assert_eq!(details["grants"][0]["connected"], false);
        assert_eq!(details["grants"][1]["connected"], true);
        let island = summary(&status, &both, false);
        assert_eq!(island["name"], "Tablet");
        assert!(island.get("grants").is_none());
        both.pause(None);
        assert!(both
            .grants
            .iter()
            .all(|p| !p.auto_start && p.restore_request(&status, false).is_none()));
        let resumed = both.with(a.clone(), &status);
        assert!(resumed.find("one").unwrap().auto_start);
        assert!(!resumed.find("two").unwrap().auto_start);
        assert!(allowed("remotedesk", Action::Stop));
        assert!(!allowed("search", Action::Stop));
    }

    #[test]
    fn re_pairing_and_gateway_changes_invalidate_only_matching_authority() {
        let (mut status, a, b) = paired();
        let both = one(&a).with(b.clone(), &status);
        status["state"]["devices"][0]["createdAt"] = json!(a.created_at + 1);
        assert!(a.restore_request(&status, false).is_none());
        assert!(b.restore_request(&status, false).is_some());
        assert_eq!(
            summary(&status, &both, true)["grants"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        status["state"]["url"] = json!("https://other.example");
        assert!(both.selected(&status).is_none());
        assert!(b.restore_request(&status, false).is_none());
    }

    #[test]
    fn cloud_entry_preserves_only_the_original_device_store_grant() {
        let (mut status, pref, _) = paired();
        status["state"]["storeOrigin"] = status["state"]["url"].clone();
        status["state"]["url"] = json!(super::super::portal());
        assert!(pref.valid(&status));
        assert_eq!(summary(&status, &one(&pref), false)["portalOnline"], false);
        status["state"]["portalOrigin"] = json!(super::super::portal());
        assert_eq!(summary(&status, &one(&pref), false)["portalOnline"], true);
        status["state"]["storeOrigin"] = json!("https://other.example");
        assert!(!pref.valid(&status));
    }

    #[test]
    fn single_timed_shortcut_does_not_refresh_paired_permissions() {
        let (status, a, _) = paired();
        let temp = Preference::select(&status, "two", 60, true).unwrap();
        let prefs = one(&a).with(temp.clone(), &status);
        assert_eq!(prefs.grants.len(), 2);
        assert_eq!(prefs.selected(&status), Some(&temp));
        assert!(temp.restore_request(&status, false).is_none());
        let changed = Preference::select(&status, "two", 15, false).unwrap();
        let replaced = prefs.with(changed.clone(), &status);
        assert_eq!(replaced.grants.len(), 2);
        assert_eq!(replaced.find("one"), Some(&a));
        assert_eq!(replaced.find("two"), Some(&changed));
    }

    #[test]
    fn scan_links_only_redeemed_phone_in_the_original_owner_group() {
        let mut status = gateway();
        status["state"]["desktopPairingLifetime"] = json!(true);
        status["state"]["devices"][0]["createdAt"] = json!(SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis());
        status["state"]["connect"] = json!({"hostId":"mac","owner":true,"canLink":true,"devices":[{"id":"unrelated","localId":"two","pending":true}]});
        let pref = Preference::select(&status, "one", PAIRED_MINUTES, true).unwrap();
        let issued = status.clone();
        assert!(scan_command(&issued, &status, &pref).is_err());
        status["state"]["devices"][0]["desktop"] = json!(true);
        let command = scan_command(&issued, &status, &pref).unwrap().unwrap();
        assert_eq!(
            command.message().unwrap(),
            json!({"action":"connect","operation":"link","id":"one"})
        );
        status["state"]["connect"]["devices"][0]["localId"] = json!("one");
        let command = scan_command(&issued, &status, &pref).unwrap().unwrap();
        assert_eq!(command.message().unwrap()["operation"], "approve");
        status["state"]["connect"]["devices"][0]["pending"] = json!(false);
        assert!(scan_command(&issued, &status, &pref).unwrap().is_none());
        status["state"]["connect"]["hostId"] = json!("other");
        assert!(scan_command(&issued, &status, &pref).is_err());
    }

    #[test]
    fn anytime_qr_requires_the_exact_redeemed_personal_pairing() {
        let mut status = gateway();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        status["state"]["desktopPairingLifetime"] = json!(true);
        status["state"]["devices"][0]["createdAt"] = json!(now);
        status["state"]["anytimeClaim"] = json!({"ticket":"once","id":"one","createdAt":now});
        assert!(claimed_preference(&status, "once").unwrap().auto_start);
        assert!(claimed_preference(&status, "other").is_err());
        for (key, value) in [
            ("guest", json!(true)),
            ("readOnly", json!(true)),
            ("projects", json!(["x"])),
            ("createdAt", json!(now - 1)),
        ] {
            let mut bad = status.clone();
            bad["state"]["devices"][0][key] = value;
            assert!(claimed_preference(&bad, "once").is_err());
        }
        assert!(!allowed("island", Action::PairAnytime));
        assert!(allowed("remotedesk", Action::PairAnytime));
        assert!(!allowed("codexremote", Action::PairAnytime));
    }

    #[test]
    fn island_lists_only_personal_devices_and_display_fields() {
        let mut status = gateway();
        let ds = status["state"]["devices"].as_array_mut().unwrap();
        ds[0]["desktopConnected"] = json!(true);
        ds[0]["lastSeen"] = json!(456);
        ds[0]["files"] = json!({"path":"hidden"});
        ds[1]["guest"] = json!(true);
        let island = summary(&status, &Preferences::default(), false);
        assert_eq!(
            island["devices"],
            json!([{
                "name":"My phone","readOnly":false,"desktop":false,
                "desktopConnected":false,"desktopUntil":null,"lastSeenAt":456
            }])
        );
    }

    #[test]
    fn directory_hides_identity_and_marks_stale_members_offline() {
        let mut status = gateway();
        status["state"]["connect"] = json!({"enabled":true,"online":false,"id":"self",
            "devices":[{"id":"self"},{"id":"sensitive","localId":"one","name":"Phone","online":true}]});
        let island = summary(&status, &Preferences::default(), false);
        assert_eq!(
            island["group"]["members"],
            json!([{
                "name":"Phone","pending":false,"online":false,"favorite":false,"resumeMarker":null,"localIndex":0
            }])
        );
    }

    #[test]
    fn stale_group_row_cannot_resume_another_device() {
        let mut status = gateway();
        status["state"]["connect"] = json!({"enabled":true,"online":true});
        let one = Preference::select(&status, "one", 60, false).unwrap();
        let two = Preference::select(&status, "two", 60, false).unwrap();
        let mut row = json!({"id":"member","localId":"one","online":true});
        let marker = resume_marker(&status, Some(&one), &row).unwrap();
        assert!(resume_marker(&status, Some(&two), &row).is_none());
        row["id"] = json!("new");
        assert_ne!(resume_marker(&status, Some(&one), &row).unwrap(), marker);
        row["pending"] = json!(true);
        assert!(resume_marker(&status, Some(&one), &row).is_none());
    }

    #[test]
    fn island_can_only_use_preselected_grants() {
        assert!(allowed("island", Action::Start) && allowed("island", Action::Stop));
        assert!(!allowed("island", Action::Trust));
        assert!(!allowed("island", Action::Clear));
        assert!(allowed("remotedesk", Action::Trust));
        assert!(!allowed("main", Action::Start));
        let status = gateway();
        let inactive = summary(&status, &Preferences::default(), false);
        assert_eq!(inactive["configured"], false);
        assert_eq!(inactive["autoStart"], false);
        let pref = Preference::select(&status, "one", 60, true).unwrap();
        let island = summary(&status, &one(&pref), false);
        assert_eq!(island["running"], true);
        assert_eq!(island["active"], false);
        assert_eq!(island["name"], "My phone");
        assert!(island.get("id").is_none() && island.get("pair").is_none());
        assert_eq!(summary(&status, &one(&pref), true)["id"], "one");
        assert!(
            matches!(pref.start(&status),Ok(Request::Desktop{id,minutes:Some(60),enabled:true,invitation:None}) if id=="one")
        );
    }

    #[test]
    fn shortcut_requires_same_https_gateway_pairing_and_permissions() {
        let status = gateway();
        assert!(Preference::select(&status, "one", 241, true).is_err());
        let pref = Preference::select(&status, "one", 240, true).unwrap();
        for (field, value) in [
            ("/state/url", json!("https://elsewhere.example")),
            ("/state/url", json!("http://phone.example")),
            ("/state/background", json!(false)),
            ("/state/desktopDurations", json!(false)),
            ("/state/devices/0/createdAt", json!(31)),
            ("/state/devices/0/readOnly", json!(true)),
            ("/state/devices/0/projects", json!(["project"])),
            ("/state/devices", json!([])),
        ] {
            let mut changed = status.clone();
            *changed.pointer_mut(field).unwrap() = value;
            assert!(pref.start(&changed).is_err(), "{field}");
        }
        let mut changed = status;
        changed["state"]["devices"][0]["guest"] = json!(true);
        assert!(pref.start(&changed).is_err());
    }

    #[test]
    fn never_replace_another_active_phone_on_launch() {
        let mut status = gateway();
        let pref = Preference::select(&status, "one", 15, true).unwrap();
        status["state"]["devices"][1]["desktop"] = json!(true);
        status["state"]["devices"][1]["desktopUntil"] = json!(123);
        let state = summary(&status, &one(&pref), false);
        assert_eq!(state["name"], "Tablet");
        assert_eq!(state["until"], 123);
        assert!(pref.start(&status).is_err());
    }

    #[test]
    fn trust_expires_with_pairing_and_never_resumes_after_pause() {
        let file_dir = tempfile::tempdir().unwrap();
        let file = file_dir.path().join("quick.json");
        let mut status = gateway();
        let now = SystemTime::now();
        let created = (now - Duration::from_secs(2 * 86400))
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        status["state"]["devices"][0]["createdAt"] = json!(created);
        assert!(Preference::select(&status, "one", PAIRED_MINUTES, true).is_err());
        status["state"]["desktopPairingLifetime"] = json!(true);
        let pref = Preference::select(&status, "one", PAIRED_MINUTES, true).unwrap();
        let pair_time = UNIX_EPOCH + Duration::from_millis(created);
        assert_eq!(
            pref.remaining(pair_time + Duration::from_secs(2 * 86400)),
            Some(Duration::from_secs(5 * 86400))
        );
        assert_eq!(
            pref.remaining(pair_time + Duration::from_secs(7 * 86400)),
            None
        );
        assert_eq!(pref.remaining(pair_time - Duration::from_secs(1)), None);
        assert!(allowed("remotedesk", Action::Trust));
        assert!(allowed("main", Action::Trust));
        assert!(!allowed("island", Action::Trust));
        assert!(!allowed("search", Action::Trust));
        assert!(pref.restore_request(&status, false).is_some());
        assert!(pref.restore_request(&status, true).is_some());
        status["state"]["devices"][0]["desktop"] = json!(true);
        assert!(pref.restore_request(&status, true).is_none());
        assert!(pref.restore_request(&status, false).is_some());
        let info = summary(&status, &one(&pref), false);
        assert_eq!(info["trusted"], true);
        assert!(info["minutes"].is_null());
        assert!(info.get("id").is_none());
        save(&file, &one(&pref)).unwrap();
        stop_preference(&file, &stop_request("one".into())).unwrap();
        let mut paused = read(&file).unwrap().grants.pop().unwrap();
        assert!(!paused.auto_start);
        assert!(paused.restore_request(&status, false).is_none());
        assert!(paused.start(&status).is_err());
        paused.auto_start = true;
        assert!(paused.start(&status).is_ok());
        status["state"]["devices"][0]["createdAt"] = json!(created + 1);
        assert!(paused.restore_request(&status, false).is_none());
        assert!(Preference::select(&status, "one", 15, true)
            .unwrap()
            .restore_request(&status, false)
            .is_none());
    }

    #[test]
    fn manual_stop_disables_startup_but_keeps_shortcut_until_revoked() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("preference.json");
        assert_eq!(read(&file).unwrap(), Preferences::default());
        let pref = Preference::select(&gateway(), "one", 60, true).unwrap();
        save(&file, &one(&pref)).unwrap();
        stop_preference(&file, &Request::Revoke { id: "two".into() }).unwrap();
        assert_eq!(read(&file).unwrap().find("one"), Some(&pref));
        stop_preference(
            &file,
            &Request::Desktop {
                id: "one".into(),
                enabled: false,
                minutes: None,
                invitation: None,
            },
        )
        .unwrap();
        let saved = read(&file).unwrap().grants.pop().unwrap();
        assert!(!saved.auto_start);
        assert!(saved.start(&gateway()).is_ok());
        stop_preference(&file, &Request::Revoke { id: "one".into() }).unwrap();
        assert_eq!(read(&file).unwrap(), Preferences::default());
    }
}
