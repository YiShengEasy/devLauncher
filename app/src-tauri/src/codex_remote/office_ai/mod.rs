//! Mobile and local workspace API backed by Codex's native app-server.
//! Connections are lazy: desktop sharing and pairing work without Codex installed.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::{
    collections::HashMap,
    env,
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
mod catalog;
#[cfg(unix)]
mod guest;
mod images;
#[path = "../native/ai/inputs.rs"]
mod inputs;
mod messages;
mod rpc;
#[cfg(all(test, unix))]
mod tests;
#[path = "../native/ai/transport.rs"]
mod transport;
use rpc::Rpc;
type Result<T> = std::result::Result<T, String>;
type Api<T> = std::result::Result<T, (u16, String)>;
const RPC_ERROR: &str = "Codex 请求失败，请检查登录、版本和连接状态";
fn error(code: u16, msg: &str) -> (u16, String) {
    (code, msg.into())
}
fn conflict() -> (u16, String) {
    error(409, "任务状态已变化，请刷新后重试")
}
fn denied() -> (u16, String) {
    error(403, "此设备无权执行该操作")
}
fn missing() -> (u16, String) {
    error(404, "会话不存在或未授权")
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn arr(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn uid() -> String {
    let n = rand::random::<u128>();
    let h = format!(
        "{:032x}",
        (n & !(0xf000u128 << 64 | 3u128 << 62)) | (4u128 << 76) | (2u128 << 62)
    );
    format!(
        "{}-{}-{}-{}-{}",
        &h[..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..]
    )
}
fn busy(t: &Value) -> bool {
    matches!(s(&t["status"]), "active" | "waiting")
}
fn full(d: &Value) -> bool {
    d["guest"] != true
        && d["readOnly"] != true
        && (d["desktopOnly"] != true || d["groupCodex"] == true && d["groupBinding"].is_string())
        && d["revoked"] != true
        && arr(&d["projects"]).is_empty()
}
fn upsert(items: &mut Vec<Value>, item: Value) {
    if let Some(old) = items.iter_mut().find(|v| v["id"] == item["id"]) {
        *old = item;
    } else {
        items.push(item);
    }
}
fn user_home() -> PathBuf {
    std::env::home_dir()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/var/empty"))
}
fn cli(explicit: &str) -> Result<PathBuf> {
    if !explicit.is_empty() {
        return Ok(explicit.into());
    }
    let home = user_home();
    let mut paths = vec![];
    if let Some(p) = env::var_os("CODEX_APP_RUNTIME_CLI_PATH") {
        paths.push(PathBuf::from(p));
    }
    #[cfg(windows)]
    {
        paths.push(home.join(".local/bin/codex.exe"));
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            paths.push(PathBuf::from(local).join("Microsoft/WindowsApps/codex.exe"));
        }
        if let Some(path) = env::var_os("PATH") {
            paths.extend(
                env::split_paths(&path)
                    .filter(|p| p.is_absolute())
                    .map(|p| p.join("codex.exe")),
            );
        }
        return paths
            .into_iter()
            .find(|p| p.is_absolute() && p.is_file())
            .ok_or_else(|| "请安装并登录 Codex，确保可找到 codex.exe".into());
    }
    #[cfg(unix)]
    {
        for root in [PathBuf::from("/Applications"), home.join("Applications")] {
            for app in ["Codex.app", "ChatGPT.app"] {
                for file in ["codex-cli/bin/codex", "codex"] {
                    paths.push(root.join(app).join("Contents/Resources").join(file));
                }
            }
        }
        paths.extend([
            home.join(".local/bin/codex"),
            PathBuf::from("/opt/homebrew/bin/codex"),
            PathBuf::from("/usr/local/bin/codex"),
        ]);
        Ok(paths
            .into_iter()
            .find(|p| p.is_file())
            .unwrap_or_else(|| "codex".into()))
    }
}

#[derive(Clone)]
pub(super) struct OfficeAi {
    home: PathBuf,
    exe: String,
    inner: Arc<Mutex<Inner>>,
    revision: Arc<AtomicU64>,
    #[cfg(unix)]
    guests: Arc<Mutex<guest::Guests>>,
    images: Arc<Mutex<images::Images>>,
}
#[derive(Default)]
struct Inner {
    rpc: Vec<Rpc>,
    models: Vec<Value>,
    recent: HashMap<String, (Instant, rpc::Session)>,
    closed: bool,
    worker: bool,
}
impl Inner {
    fn tick(&mut self) {
        let mut released = vec![];
        for r in &mut self.rpc {
            r.drain();
            let due: Vec<_> = r
                .sessions
                .iter()
                .filter(|(id, session)| {
                    session.release.is_some_and(|at| at <= Instant::now())
                        && !r.pending.iter().any(|(p, _)| p["threadId"] == **id)
                })
                .map(|(id, _)| id.clone())
                .collect();
            for id in due {
                if let Some(session) = r.sessions.remove(&id) {
                    released.push((id.clone(), session));
                    if r.shared {
                        let _ = r.call("thread/unsubscribe", json!({"threadId":id}));
                    }
                }
            }
        }
        for (id, mut session) in released {
            session.items.clear();
            self.recent.insert(id, (Instant::now(), session));
        }
        self.recent
            .retain(|_, (at, _)| at.elapsed() < Duration::from_secs(60));
        let mut index = 0;
        self.rpc.retain_mut(|r| {
            index += 1;
            r.alive() && (index == 1 || !r.sessions.is_empty() || !r.pending.is_empty())
        });
    }
    fn owner(&self, id: &str) -> Option<usize> {
        self.rpc.iter().position(|r| r.sessions.contains_key(id))
    }
    fn session(&self, id: &str) -> Option<&rpc::Session> {
        self.rpc.iter().find_map(|r| r.sessions.get(id))
    }
    fn snapshot(&mut self, ai: &OfficeAi, d: &Value, focus: Option<&str>) -> Value {
        let (projects, mut threads) = catalog::read(&ai.home, d, focus);
        let shared = self.rpc.first().is_some_and(|r| r.shared);
        let ro = d["readOnly"] == true;
        if shared && !ro && focus.is_none() {
            let candidates: Vec<_> = threads
                .iter()
                .filter(|t| busy(t) && self.owner(s(&t["id"])).is_none())
                .collect();
            if !candidates.is_empty() {
                if let Ok(loaded) = self.rpc[0].call("thread/loaded/list", json!({})) {
                    for row in candidates {
                        if arr(&loaded["data"]).contains(&row["id"]) {
                            let _ = self.rpc[0].join(row);
                        }
                    }
                }
            }
        }
        for (id, sess) in self
            .rpc
            .iter()
            .flat_map(|r| r.sessions.iter())
            .chain(self.recent.iter().map(|(k, (_, v))| (k, v)))
        {
            if focus.is_some_and(|f| f != id) || threads.iter().any(|t| t["id"] == *id) {
                continue;
            }
            if sess.meta["fresh"] == true
                && projects.iter().any(|p| p["cwd"] == sess.meta["projectCwd"])
            {
                threads.push(sess.meta.clone());
            }
        }
        let requests: Vec<_> = self
            .rpc
            .iter()
            .flat_map(|r| r.pending.iter())
            .map(|(p, _)| p)
            .filter(|p| threads.iter().any(|t| t["id"] == p["threadId"]))
            .collect();
        for t in &mut threads {
            let id = s(&t["id"]).to_string();
            let session = self.session(&id);
            if let Some(sess) = session.or_else(|| {
                self.recent
                    .get(&id)
                    .filter(|(_, v)| {
                        !busy(t) && v.meta["updatedAt"].as_i64() >= t["updatedAt"].as_i64()
                    })
                    .map(|(_, v)| v)
            }) {
                for key in ["turnId", "status", "progress", "updatedAt"] {
                    t[key] = sess.meta[key].clone();
                }
            }
            if requests.iter().any(|p| p["threadId"] == id) {
                t["status"] = json!("waiting");
            }
            let queue = (!shared && session.is_none() && t["locked"] == true)
                || (busy(t) && !session.is_some_and(|v| v.meta["turnId"].is_string()))
                || session.is_some_and(|v| !v.direct);
            t["control"] = json!(if ro {
                "view"
            } else if queue {
                "queue"
            } else {
                "direct"
            });
            t.as_object_mut().unwrap().remove("locked");
            t.as_object_mut().unwrap().remove("fresh");
        }
        threads.sort_by_key(|t| std::cmp::Reverse(t["updatedAt"].as_i64()));
        json!({"identity":d["id"],"host":env::var("HOSTNAME").unwrap_or_else(|_|"Mac".into()),"mode":if shared{"shared"}else{"local"},"readOnly":ro,"projects":projects,"threads":threads,"requests":requests,"models":self.models,"canReadQuota":full(d)})
    }

    fn history(&mut self, ai: &OfficeAi, d: &Value, id: &str, cursor: Option<&str>) -> Api<Value> {
        let state = self.snapshot(ai, d, Some(id));
        let row = arr(&state["threads"])
            .iter()
            .find(|v| v["id"] == id)
            .ok_or_else(missing)?;
        let index = self.owner(id).unwrap_or(0);
        if self.rpc.is_empty() {
            return Err(error(503, RPC_ERROR));
        }
        let r = &mut self.rpc[index];
        let result = r.call(
            "thread/items/list",
            json!({"threadId":id,"sortDirection":"desc","limit":50,"cursor":cursor}),
        )?;
        let mut items = vec![];
        for entry in arr(&result["data"]).iter().rev() {
            if let Some(item) = messages::present(&entry["item"]) {
                upsert(&mut items, item);
            }
        }
        let mut page = json!({"thread":row,"nextCursor":result["nextCursor"]});
        if cursor.is_none() {
            let queue = r
                .call("thread/queue/list", json!({"threadId":id,"limit":20}))
                .unwrap_or_default();
            if let Some(sess) = r.sessions.get(id) {
                page["model"] = sess.model.clone();
                page["effort"] = sess.effort.clone();
                for item in sess.items.iter().filter_map(messages::present) {
                    upsert(&mut items, item);
                }
            } else if let Ok(meta) = r.call("thread/read", json!({"threadId":id})) {
                page["model"] = meta["thread"]["model"].clone();
                page["effort"] = meta["thread"]["reasoningEffort"].clone();
            }
            if let Some(sess) = r
                .sessions
                .get(id)
                .or_else(|| self.recent.get(id).filter(|_| !busy(row)).map(|(_, v)| v))
            {
                for item in [&sess.diff, &sess.failure] {
                    if !item.is_null() {
                        upsert(&mut items, item.clone());
                    }
                }
            }
            for q in arr(&queue["data"]) {
                upsert(&mut items, messages::queued(q));
            }
        }
        page["items"] = Value::Array(items);
        Ok(page)
    }

    fn action(&mut self, ai: &OfficeAi, d: &Value, action: &str, b: &Value) -> Api<Value> {
        if d["readOnly"] == true {
            return Err(denied());
        }
        if !b.is_object() {
            return Err(error(400, "无效的请求"));
        }
        if action == "respond" {
            let (index, pos) = self
                .rpc
                .iter()
                .enumerate()
                .find_map(|(i, r)| {
                    r.pending
                        .iter()
                        .position(|(p, _)| p["id"] == b["id"])
                        .map(|j| (i, j))
                })
                .ok_or_else(conflict)?;
            let target = self.rpc[index].pending[pos].0["threadId"].clone();
            let state = self.snapshot(ai, d, Some(s(&target)));
            if !arr(&state["requests"]).iter().any(|p| p["id"] == b["id"]) {
                return Err(conflict());
            }
            let r = &mut self.rpc[index];
            let (prompt, msg) = &r.pending[pos];
            let result = messages::answer(prompt, msg, b)?;
            r.write(json!({"id":msg["id"],"result":result}))?;
            r.pending.remove(pos);
            return Ok(json!({"ok":true}));
        }
        let id = s(&b["threadId"]);
        if !b["threadId"].is_null() && id.is_empty() {
            return Err(missing());
        }
        let state = self.snapshot(ai, d, Some(id));
        let t = arr(&state["threads"])
            .iter()
            .find(|t| t["id"] == id)
            .unwrap_or(&Value::Null);
        if (!id.is_empty() || action == "interrupt") && t.is_null() {
            return Err(missing());
        }
        if action == "interrupt" {
            let index = self.owner(id).ok_or_else(conflict)?;
            if t["control"] != "direct" || !b["turnId"].is_string() || t["turnId"] != b["turnId"] {
                return Err(conflict());
            }
            self.rpc[index].call(
                "turn/interrupt",
                json!({"threadId":id,"turnId":t["turnId"]}),
            )?;
            return Ok(json!({"ok":true}));
        }
        if action != "send" {
            return Err(missing());
        }
        if t["status"] == "waiting" {
            return Err(error(409, "请先处理当前会话的待确认请求。"));
        }
        let (model, effort, turn) = (&b["model"], &b["effort"], &b["turnId"]);
        if !(model.is_null() && effort.is_null())
            && !self.models.iter().any(|m| {
                (model.is_null() || m["id"] == *model)
                    && (effort.is_null() || arr(&m["efforts"]).contains(effort))
            })
        {
            return Err(error(400, "模型或推理强度不可用"));
        }
        let files = b.get("files").cloned().unwrap_or(json!([]));
        let text = b.get("text").cloned().unwrap_or(json!(""));
        if !text.is_string() || s(&text).encode_utf16().count() > 64000 {
            return Err(error(400, "消息过长"));
        }
        // The shared attachment parser has a smaller text budget. Stage just the first
        // character, then restore the full text ahead of generated attachment paths.
        let text = s(&text).trim();
        let first = text.chars().take(1).collect::<String>();
        let mut input = inputs::Input::parse(&json!({"text":first,"attachments":files}))
            .map_err(|e| (400, e))?;
        if !text.is_empty() {
            let tail = s(&input.items[0]["text"])
                .strip_prefix(&first)
                .unwrap_or_default();
            input.items[0]["text"] = json!(format!("{}{tail}", text));
        }
        let client = uid();
        let queue = |rpc: &mut Rpc| -> Api<Value> {
            if !turn.is_null()
                || !model.is_null()
                || !effort.is_null()
                || !(b["queue"] == true || b["queueIfLocked"] == true)
            {
                return Err(conflict());
            }
            if input.items.iter().filter(|i| i["type"] == "image").count() != arr(&files).len() {
                return Err(error(409, "排队时仅支持图片和文字。"));
            }
            let result = rpc.call(
                "thread/queue/add",
                json!({"threadId":id,"input":input.items,"clientUserMessageId":client}),
            )?;
            let q = result["queuedSubmission"]["id"]
                .as_str()
                .ok_or_else(|| error(502, "未收到队列确认，请刷新会话。"))?;
            Ok(json!({"threadId":id,"userMessageId":client,"queueId":q,"queued":true}))
        };
        if t["control"] == "queue" {
            return queue(&mut self.rpc[0]);
        }
        if b["queue"] == true {
            return Err(conflict());
        }
        if !turn.is_null() || busy(t) {
            let index = self.owner(id).ok_or_else(conflict)?;
            if !turn.is_string() || *turn != t["turnId"] || !model.is_null() || !effort.is_null() {
                return Err(conflict());
            }
            self.rpc[index].call("turn/steer",json!({"threadId":id,"expectedTurnId":turn,"input":input.items,"clientUserMessageId":client}))?;
            input.retain();
            return Ok(json!({"threadId":id,"userMessageId":client}));
        }
        let mut index = self.owner(id);
        let mut key = id.to_string();
        if index.is_none() {
            let mut local = if self.rpc[0].shared {
                None
            } else {
                Some(Rpc::open(ai, true)?)
            };
            let r = local.as_mut().unwrap_or(&mut self.rpc[0]);
            if id.is_empty() {
                let project = arr(&state["projects"])
                    .iter()
                    .find(|p| p["cwd"] == b["cwd"] && Path::new(s(&p["cwd"])).is_dir())
                    .ok_or_else(denied)?;
                let opened=r.call("thread/start",json!({"cwd":project["cwd"],"projectId":project["projectId"],"model":model,"sandbox":"workspace-write","approvalPolicy":"on-request","ephemeral":false}))?;
                if opened["thread"]["cwd"] != project["cwd"] {
                    return Err(conflict());
                }
                key = opened["thread"]["id"].as_str().ok_or_else(conflict)?.into();
                let title = if text.is_empty() {
                    input.title.clone()
                } else {
                    text.chars().take(80).collect()
                };
                let meta = json!({"fresh":true,"id":key,"title":title,"projectCwd":project["cwd"],"cwd":project["cwd"],"updatedAt":now()});
                r.sessions.insert(key.clone(), Rpc::session(meta, &opened));
            } else if let Err(e) = r.join(t) {
                if e.0 == 409 && e.1.starts_with("电脑正在使用") && b["queueIfLocked"] == true
                {
                    return queue(&mut self.rpc[0]);
                }
                return Err(e);
            }
            if let Some(r) = local {
                index = Some(self.rpc.len());
                self.rpc.push(r);
            }
        }
        let r = &mut self.rpc[index.unwrap_or(0)];
        let sess = r.sessions.get(&key).ok_or_else(conflict)?;
        if !sess.direct && b["queueIfLocked"] == true && !id.is_empty() {
            return queue(&mut self.rpc[0]);
        }
        if !sess.direct || busy(&sess.meta) {
            return Err(conflict());
        }
        let started=r.call("turn/start",json!({"threadId":key,"input":input.items,"clientUserMessageId":client,"model":model,"effort":effort}))?;
        input.retain();
        let sess = r.sessions.get_mut(&key).ok_or_else(conflict)?;
        if !started["turn"]["id"].is_string() {
            return Err(conflict());
        }
        sess.started(&started["turn"]["id"]);
        if !model.is_null() {
            sess.model = model.clone();
        }
        if !effort.is_null() {
            sess.effort = effort.clone();
        }
        Ok(json!({"threadId":key,"userMessageId":client}))
    }
}

impl OfficeAi {
    pub(super) fn new(dir: &Path) -> Self {
        #[cfg(unix)]
        inputs::recover(&inputs::root());
        let home = env::var_os("CODEX_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| user_home().join(".codex"));
        let cli = dir.join("codex-cli");
        let exe = if cli.is_file() {
            cli.to_string_lossy().into_owned()
        } else {
            String::new()
        };
        Self {
            exe,
            home,
            inner: Default::default(),
            revision: Default::default(),
            images: Default::default(),
            #[cfg(unix)]
            guests: Arc::new(Mutex::new(guest::Guests::new(dir))),
        }
    }
    pub(super) fn with_codex(mut self, path: &str) -> Self {
        if !path.is_empty() {
            self.exe = path.into();
        }
        self
    }
    pub(super) fn revision(&self) -> u64 {
        self.revision.load(Ordering::Relaxed)
    }
    pub(super) fn revision_for(&self, d: &Value) -> u64 {
        #[cfg(unix)]
        if d["guest"] == true {
            return self
                .guests
                .lock()
                .ok()
                .and_then(|g| g.revisions.get(s(&d["id"])).copied())
                .unwrap_or_default();
        }
        self.revision()
    }
    pub(super) fn projects(&self) -> Value {
        Value::Array(catalog::read(&self.home, &json!({"projects":[]}), Some("")).0)
    }
    pub(super) fn active_tasks(&self) -> usize {
        let active = self
            .inner
            .try_lock()
            .map(|m| {
                m.rpc
                    .iter()
                    .map(|r| r.sessions.values().filter(|v| busy(&v.meta)).count())
                    .sum::<usize>()
            })
            .unwrap_or(1);
        #[cfg(unix)]
        let active = active + self.guests.try_lock().map(|g| g.active.len()).unwrap_or(1);
        active
    }
    pub(super) fn shutdown(&self) {
        #[cfg(unix)]
        if let Ok(mut g) = self.guests.lock() {
            g.close();
        }
        if let Ok(mut m) = self.inner.lock() {
            m.closed = true;
            m.rpc.clear();
            m.recent.clear();
        }
        inputs::shutdown();
    }
    pub(super) fn revoke(&self, id: &str) {
        #[cfg(unix)]
        if let Ok(mut g) = self.guests.lock() {
            g.revoke(id);
        }
        if let Ok(mut images) = self.images.lock() {
            images.remove(id);
        }
    }
    fn connect(&self, m: &mut Inner) -> Api<()> {
        if m.closed {
            return Err(error(503, "服务已停止"));
        }
        if !m.rpc.is_empty() {
            return Ok(());
        }
        let mut r = Rpc::open(self, false)?;
        let models = r
            .call("model/list", json!({"limit":100}))
            .unwrap_or_default();
        m.models=arr(&models["data"]).iter().filter(|v|v["hidden"]!=true).map(|v|json!({"id":v["model"].as_str().unwrap_or(s(&v["id"])),"name":v["displayName"].as_str().unwrap_or(s(&v["id"])),"efforts":arr(&v["supportedReasoningEfforts"]).iter().filter_map(|v|v["reasoningEffort"].as_str()).collect::<Vec<_>>()})).collect();
        m.rpc.push(r);
        if !m.worker {
            m.worker = true;
            let weak = Arc::downgrade(&self.inner);
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_millis(100));
                let Some(inner) = weak.upgrade() else { break };
                let Ok(mut m) = inner.lock() else { break };
                if m.closed {
                    break;
                }
                m.tick();
            });
        }
        Ok(())
    }
    pub(super) fn workspace(&self, path: &str, body: Option<Value>) -> Value {
        if !matches!(path, "state" | "send" | "respond" | "interrupt")
            && !path.starts_with("thread?id=")
        {
            return json!({"status":404,"error":"未知会话操作"});
        }
        match self.request(
            &json!({"id":"local-desktop","projects":[],"readOnly":false}),
            path,
            body,
        ) {
            Ok(mut data) => {
                if path == "state" {
                    data["revision"] = json!(self.revision());
                }
                json!({"status":200,"data":data})
            }
            Err((status, msg)) => json!({"status":status,"error":msg}),
        }
    }
    pub(super) fn request(&self, d: &Value, path: &str, body: Option<Value>) -> Api<Value> {
        if d["desktopOnly"] == true && !full(d) || d["revoked"] == true || s(&d["id"]).is_empty() {
            return Err(denied());
        }
        let url = tauri::Url::parse(&format!("http://localhost/{path}")).map_err(|_| missing())?;
        let q: HashMap<_, _> = url.query_pairs().into_owned().collect();
        let op = url.path().trim_start_matches('/');
        let id = q.get("id").map_or("", String::as_str);
        let cursor = q
            .get("cursor")
            .filter(|s| !s.is_empty())
            .map(String::as_str);
        let mut result = if d["guest"] == true {
            #[cfg(windows)]
            return Err(denied());
            #[cfg(unix)]
            self.guest_request(d, op, id, body)?
        } else {
            let mut m = self.inner.lock().map_err(|_| error(503, RPC_ERROR))?;
            m.tick();
            let connected = self.connect(&mut m);
            if op != "state" || d["id"] == "local-desktop" {
                connected?;
            }
            match (op, body) {
                ("state", None) => m.snapshot(self, d, None),
                ("quota", None) if full(d) => messages::quota(
                    &m.rpc[0]
                        .call("account/rateLimits/read", json!({}))
                        .unwrap_or_default(),
                ),
                ("thread", None) => m.history(self, d, id, cursor)?,
                ("send" | "respond" | "interrupt", Some(b)) => {
                    let v = m.action(self, d, op, &b)?;
                    self.revision.fetch_add(1, Ordering::Relaxed);
                    v
                }
                _ => return Err(denied()),
            }
        };
        if op == "state" {
            return catalog::paginate(result, &q);
        }
        if op == "thread" {
            if cursor.is_none() {
                let rev = format!("{:x}", Sha256::digest(result.to_string()));
                if q.get("after") == Some(&rev) {
                    std::thread::sleep(Duration::from_millis(900));
                    return Ok(json!({"unchanged":true,"revision":rev}));
                }
                result["revision"] = json!(rev);
            }
            if full(d) {
                self.attach(d, &mut result, cursor);
            }
        }
        Ok(result)
    }
}
