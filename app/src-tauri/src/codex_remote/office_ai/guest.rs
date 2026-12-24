//! Guest identities are never routed to the owner's app-server.
//! Guest text is passed only to thread/sample, never to a turn with tools.
use super::*;
use rusqlite::{params, Connection};
use std::sync::atomic::AtomicBool;
const FAILED: &str = "暂时无法获取文字回复，请稍后再试或联系机主检查 Codex。";
fn unavailable() -> (u16, String) {
    error(503, FAILED)
}
pub(super) struct Guests {
    file: PathBuf,
    db: Option<Connection>,
    pub active: HashMap<String, Job>,
    pub revisions: HashMap<String, u64>,
    recent: Vec<i64>,
    closed: bool,
}
pub(super) struct Job {
    id: String,
    turn: String,
    preview: Value,
    items: Vec<Value>,
    cancel: Arc<AtomicBool>,
}
impl Drop for Job {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
    }
}
impl Guests {
    pub fn new(dir: &Path) -> Self {
        Self {
            file: dir.join("guest-chats.sqlite"),
            db: None,
            active: Default::default(),
            revisions: Default::default(),
            recent: vec![],
            closed: false,
        }
    }
    fn db(&mut self) -> Api<&Connection> {
        if self.closed {
            return Err(unavailable());
        }
        if self.db.is_none() {
            let f = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .mode(0o600)
                .open(&self.file)
                .map_err(|_| unavailable())?;
            let m = f.metadata().map_err(|_| unavailable())?;
            if !m.is_file()
                || m.nlink() != 1
                || m.mode() & 0o777 != 0o600
                || m.uid() != unsafe { libc::geteuid() }
            {
                return Err(unavailable());
            }
            let db = Connection::open(&self.file).map_err(|_| unavailable())?;
            db.execute_batch("PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS chats(owner TEXT NOT NULL,id TEXT NOT NULL,title TEXT NOT NULL,updatedAt INTEGER NOT NULL,status TEXT NOT NULL,items TEXT NOT NULL,expiresAt INTEGER NOT NULL,PRIMARY KEY(owner,id)); UPDATE chats SET status='interrupted' WHERE status='active';").map_err(|_|unavailable())?;
            db.execute("DELETE FROM chats WHERE expiresAt<=?", [now()])
                .map_err(|_| unavailable())?;
            self.db = Some(db);
        }
        Ok(self.db.as_ref().unwrap())
    }
    pub fn revoke(&mut self, owner: &str) {
        self.active.remove(owner);
        self.revisions.remove(owner);
        if self.file.exists() {
            if let Ok(db) = self.db() {
                let _ = db.execute("DELETE FROM chats WHERE owner=?", [owner]);
            }
        }
    }
    pub fn close(&mut self) {
        self.active.clear();
        if let Some(db) = self.db.take() {
            let _ = db.execute(
                "UPDATE chats SET status='interrupted' WHERE status='active'",
                [],
            );
        }
        self.closed = true;
    }
    fn finish(&mut self, owner: &str, status: &str, item: Option<Value>) -> Api<()> {
        self.revisions.insert(owner.into(), now() as u64);
        let mut job = self.active.remove(owner).ok_or_else(conflict)?;
        if let Some(item) = item {
            job.items.push(item);
        }
        self.db()?
            .execute(
                "UPDATE chats SET status=?,updatedAt=?,items=? WHERE owner=? AND id=?",
                params![status, now(), json!(job.items).to_string(), owner, job.id],
            )
            .map_err(|_| unavailable())?;
        Ok(())
    }
    fn rows(&mut self, owner: &str, id: Option<&str>) -> Api<Vec<Value>> {
        let active = self
            .active
            .get(owner)
            .map(|j| (j.id.clone(), j.turn.clone()));
        let mut stmt=self.db()?.prepare("SELECT id,title,updatedAt,status FROM chats WHERE owner=?1 AND (?2 IS NULL OR id=?2) AND expiresAt>?3 ORDER BY updatedAt DESC").map_err(|_|unavailable())?;
        let rows=stmt.query_map(params![owner,id,now()],|r|{
            let key:String=r.get(0)?;
            let turn=active.as_ref().filter(|(id,_)|id==&key).map(|(_,t)|t);
            Ok(json!({"id":key,"title":r.get::<_,String>(1)?,"updatedAt":r.get::<_,i64>(2)?,"cwd":"","projectCwd":"","status":r.get::<_,String>(3)?,"control":"direct","turnId":turn}))
        }).map_err(|_|unavailable())?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(|_| unavailable())
    }
    fn items(&mut self, owner: &str, id: &str) -> Api<Vec<Value>> {
        let text: String = self
            .db()?
            .query_row(
                "SELECT items FROM chats WHERE owner=? AND id=? AND expiresAt>?",
                params![owner, id, now()],
                |r| r.get(0),
            )
            .map_err(|_| missing())?;
        serde_json::from_str(&text).map_err(|_| unavailable())
    }
}
impl OfficeAi {
    pub(super) fn guest_request(
        &self,
        d: &Value,
        op: &str,
        id: &str,
        body: Option<Value>,
    ) -> Api<Value> {
        let mut g = self.guests.lock().map_err(|_| unavailable())?;
        let owner = s(&d["id"]).to_owned();
        match (op, body) {
            ("state", None) => Ok(
                json!({"host":"Codex","identity":owner,"mode":"local","guest":true,"readOnly":false,"projects":[],"requests":[],"models":[],"threads":g.rows(&owner,None)?}),
            ),
            ("thread", None) => {
                let row = g.rows(&owner, Some(id))?.pop().ok_or_else(missing)?;
                let mut items = g.items(&owner, id)?;
                if let Some(j) = g
                    .active
                    .get(&owner)
                    .filter(|j| j.id == id && j.preview["text"] != "")
                {
                    items.push(j.preview.clone());
                }
                Ok(json!({"thread":row,"items":items}))
            }
            ("interrupt", Some(b)) => {
                if !g
                    .active
                    .get(&owner)
                    .is_some_and(|j| b["threadId"] == j.id && b["turnId"] == j.turn)
                {
                    return Err(conflict());
                }
                g.finish(&owner, "interrupted", None)?;
                Ok(json!({"ok":true}))
            }
            ("send", Some(b)) => {
                if !b
                    .as_object()
                    .is_some_and(|m| m.keys().all(|k| matches!(k.as_str(), "threadId" | "text")))
                {
                    return Err(error(403, "游客仅可发送文字"));
                }
                let text = s(&b["text"]).trim();
                if text.is_empty() || text.encode_utf16().count() > 8000 {
                    return Err(error(400, "请输入 1 至 8000 个字符"));
                }
                if g.active.contains_key(&owner) {
                    return Err(conflict());
                }
                let time = now();
                g.recent.retain(|n| time - *n < 60000);
                if g.active.len() >= 4 || g.recent.len() >= 20 {
                    return Err(error(429, "游客请求较多，请稍后再试。"));
                }
                let id = if let Some(v) = b.get("threadId") {
                    v.as_str().ok_or_else(missing)?.into()
                } else {
                    uid()
                };
                let mut items = if b.get("threadId").is_some() {
                    g.items(&owner, &id)?
                } else {
                    vec![]
                };
                if items.len() >= 200 || json!(items).to_string().len() > 512000 {
                    return Err(error(400, "对话较长，请新建对话。"));
                }
                let user = uid();
                items.push(json!({"id":user,"kind":"user","text":text}));
                let title = text
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(80)
                    .collect::<String>();
                let expires = d["createdAt"]
                    .as_i64()
                    .unwrap_or(time)
                    .saturating_add(604800000);
                g.db()?.execute("INSERT INTO chats VALUES (?,?,?,?,'active',?,?) ON CONFLICT(owner,id) DO UPDATE SET updatedAt=excluded.updatedAt,status='active',items=excluded.items",params![owner,id,title,time,json!(items).to_string(),expires]).map_err(|_|unavailable())?;
                let mut prompt = vec![];
                let mut left = 48000;
                for v in items
                    .iter()
                    .rev()
                    .filter(|v| matches!(s(&v["kind"]), "assistant" | "user"))
                {
                    let size = s(&v["text"]).encode_utf16().count();
                    if size > left {
                        break;
                    }
                    left -= size;
                    prompt.push(json!({"role":v["kind"],"text":v["text"]}));
                }
                prompt.reverse();
                let cancel = Arc::new(AtomicBool::new(false));
                let preview = json!({"id":uid(),"kind":"assistant","text":""});
                g.revisions.insert(owner.clone(), time as u64);
                g.recent.push(time);
                g.active.insert(
                    owner.clone(),
                    Job {
                        id: id.clone(),
                        turn: uid(),
                        items,
                        preview: preview.clone(),
                        cancel: cancel.clone(),
                    },
                );
                let (exe, home, guests) =
                    (self.exe.clone(), self.home.clone(), self.guests.clone());
                std::thread::spawn(move || {
                    let result = sample(&exe, &home, json!(prompt).to_string(), &cancel, |delta| {
                        if let Ok(mut g) = guests.lock() {
                            g.revisions.insert(owner.clone(), now() as u64);
                            if let Some(j) = g
                                .active
                                .get_mut(&owner)
                                .filter(|j| Arc::ptr_eq(&j.cancel, &cancel))
                            {
                                if let Value::String(text) = &mut j.preview["text"] {
                                    if text.len() < 65536 {
                                        text.extend(delta.chars().take(65536 - text.len()));
                                    }
                                }
                            }
                        }
                    });
                    if let Ok(mut g) = guests.lock() {
                        if cancel.load(Ordering::Acquire) {
                            return;
                        }
                        let (kind, status, text) = match result {
                            Ok(v) => ("assistant", "completed", v),
                            Err(_) => ("error", "failed", FAILED.into()),
                        };
                        let _ = g.finish(
                            &owner,
                            status,
                            Some(json!({"id":preview["id"],"kind":kind,"text":text})),
                        );
                    }
                });
                Ok(json!({"threadId":id,"userMessageId":user}))
            }
            _ => Err(denied()),
        }
    }
}
struct GuestRpc<'a> {
    link: transport::Transport,
    stop: &'a AtomicBool,
    finished: Value,
}
impl GuestRpc<'_> {
    fn call(
        &mut self,
        id: u64,
        method: &str,
        params: Value,
        timeout: u64,
        delta: impl Fn(&Value),
    ) -> Result<Value> {
        self.link
            .send(json!({"id":id,"method":method,"params":params}))?;
        self.read(id, timeout, delta)
    }
    fn read(&mut self, id: u64, timeout: u64, delta: impl Fn(&Value)) -> Result<Value> {
        let end = Instant::now() + Duration::from_secs(timeout);
        while !self.stop.load(Ordering::Acquire) && Instant::now() < end {
            if id == 0 && !self.finished.is_null() {
                return Ok(self.finished.take());
            }
            let Some(v) = self.link.recv(Duration::from_millis(100))? else {
                continue;
            };
            let p = &v["params"];
            if v.get("method").is_some() && v.get("id").is_some() {
                return Err(FAILED.into());
            }
            if v["id"] == id {
                return v.get("result").cloned().ok_or_else(|| FAILED.into());
            }
            match s(&v["method"]) {
                "turn/completed" => self.finished = p["turn"].clone(),
                "item/started"
                    if !matches!(
                        s(&p["item"]["type"]),
                        "userMessage" | "agentMessage" | "reasoning"
                    ) =>
                {
                    return Err(FAILED.into())
                }
                "thread/sample/textDelta" if p["requestId"] == id => delta(p),
                _ => {}
            }
        }
        Err(FAILED.into())
    }
}
fn sample(
    exe: &str,
    home: &Path,
    prompt: String,
    stop: &AtomicBool,
    delta: impl Fn(&str),
) -> Result<String> {
    let cwd = tempfile::Builder::new()
        .prefix("codex-guest-")
        .tempdir()
        .map_err(|_| FAILED)?;
    let dir = cwd.path().canonicalize().map_err(|_| FAILED)?;
    let root = home.canonicalize().map_err(|_| FAILED)?;
    let mut cmd = Command::new("/usr/bin/sandbox-exec");
    let mut deny = String::new();
    for (n, name) in ["AGENTS.md", "AGENTS.override.md", "memories", "skills"]
        .into_iter()
        .enumerate()
    {
        cmd.arg(format!("-DPRIVATE{n}={}", root.join(name).display()));
        deny.push_str(&format!("(subpath (param \"PRIVATE{n}\"))"));
    }
    cmd.arg("-p")
        .arg(format!(
            "(version 1)(allow default)(deny file-read* {deny})"
        ))
        .arg(cli(exe)?)
        .current_dir(&dir);
    let mut features = json!({});
    for key in [
        "apps",
        "plugins",
        "hooks",
        "memories",
        "shell_tool",
        "unified_exec",
        "multi_agent",
        "computer_use",
        "in_app_browser",
        "image_generation",
        "skill_mcp_dependency_install",
        "goals",
        "command_sessions_world_state",
        "deferred_tool_world_state",
        "browser_use",
        "tool_suggest",
    ] {
        cmd.arg("-c").arg(format!("features.{key}=false"));
        features[key] = json!(false);
    }
    for opt in [
        "agents.enabled=false",
        "model_reasoning_effort=\"low\"",
        "mcp_servers={}",
        "project_doc_max_bytes=0",
        "web_search=\"disabled\"",
        "include_environment_context=false",
        "include_apps_instructions=false",
        "include_permissions_instructions=false",
        "skills.bundled.enabled=false",
        "skills.include_instructions=false",
        "memories.use_memories=false",
        "memories.generate_memories=false",
    ] {
        cmd.args(["-c", opt]);
    }
    let mut child = cmd
        .args(["app-server", "--listen", "stdio://"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| FAILED)?;
    let mut out = BufReader::new(child.stdout.take().unwrap());
    let (tx, rx) = mpsc::sync_channel(64);
    std::thread::spawn(move || loop {
        let mut buf = Vec::new();
        if (&mut out)
            .take(16 << 20)
            .read_until(b'\n', &mut buf)
            .is_err()
            || buf.last() != Some(&b'\n')
        {
            break;
        }
        if let Ok(v) = serde_json::from_slice(&buf) {
            if tx.send(v).is_err() {
                break;
            }
        }
    });
    let mut rpc = GuestRpc {
        link: transport::Transport::Local(child, rx),
        stop,
        finished: Value::Null,
    };
    rpc.call(1, "initialize", rpc::init_args(), 12, |_| {})?;
    rpc.link.send(json!({"method":"initialized","params":{}}))?;
    let config = rpc.call(
        2,
        "config/read",
        json!({"cwd":dir,"includeLayers":false}),
        10,
        |_| {},
    )?;
    let mut servers = json!({});
    for key in config["config"]["mcp_servers"]
        .as_object()
        .into_iter()
        .flat_map(|m| m.keys())
    {
        servers[key] = json!({"enabled":false,"required":false});
    }
    let result=rpc.call(3,"thread/start",json!({"cwd":dir,"ephemeral":false,"approvalPolicy":"never","sandbox":"read-only",
        "environments":[],"runtimeWorkspaceRoots":[],"dynamicTools":[],"selectedCapabilityRoots":[],
        "baseInstructions":"You are a text-only assistant. Answer in the language of the user. Never request or use tools. You have no access to files, other conversations, devices, or the host. Each request supplies its entire dialogue as JSON. Answer only its final user message.",
        "developerInstructions":"Only return plain assistant text. Do not call tools.",
        "config":{"project_doc_max_bytes":0,"mcp_servers":servers,"web_search":"disabled","agents":{"enabled":false},"model_reasoning_effort":"low","skills":{"include_instructions":false,"bundled":{"enabled":false}},"memories":{"use_memories":false,"generate_memories":false},"features":features}
    }),12,|_|{})?;
    let t = &result["thread"];
    let id = t["id"].as_str().ok_or(FAILED)?;
    if id.is_empty()
        || ["forkedFromId", "parentThreadId", "attachedToThreadId"]
            .iter()
            .any(|k| !t[*k].is_null())
        || !arr(&t["turns"]).is_empty()
        || t["cwd"] != json!(dir)
        || t["ephemeral"] != false
        || result["instructionSources"] != json!([])
        || result["approvalPolicy"] != "never"
        || result["sandbox"]["type"] != "readOnly"
        || result["sandbox"]["networkAccess"] == true
    {
        return Err(FAILED.into());
    }
    let reply = (|| {
        let start=rpc.call(4,"turn/start",json!({"threadId":id,"effort":"low","environments":[],"runtimeWorkspaceRoots":[],"input":[{"type":"text","text":"Initialize the text-only chat. Respond with exactly OK.","text_elements":[]}]}),12,|_|{})?;
        let turn = start["turn"]["id"].as_str().ok_or(FAILED)?;
        let finished = rpc.read(0, 90, |_| {})?;
        if finished["id"] != turn || finished["status"] != "completed" {
            return Err(FAILED.into());
        }
        let sample=rpc.call(5,"thread/sample",json!({"threadId":id,"expectedTurnId":turn,"prompt":prompt,"effort":"low","disableMcp":true,"stream":true,"interruptOnCancel":true}),120,|p|{
            if (p["threadId"].is_null()||p["threadId"]==id)&&(p["sourceTurnId"].is_null()||p["sourceTurnId"]==turn){delta(s(&p["delta"]));}
        })?;
        if sample["sourceTurnId"] != turn || s(&sample["text"]).trim().is_empty() {
            return Err(FAILED.into());
        }
        Ok(s(&sample["text"]).chars().take(65536).collect())
    })();
    let _ = rpc.call(6, "thread/archive", json!({"threadId":id}), 2, |_| {});
    reply
}
