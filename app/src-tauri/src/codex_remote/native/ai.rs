//! Native adapter. CLI arguments, database paths and sandbox policy never come
//! from the HTTP body. Only the owning device controls its live turn.
mod inputs;
mod transport;
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env,
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, LazyLock, Mutex},
    time::{Duration, Instant},
};
pub(crate) use transport::Transport;
type Result<T> = std::result::Result<T, String>;
const MISSING: &str = "会话不存在或未授权";
const UNAVAILABLE: &str = "请在 Mac 上打开对应应用并确认账号已登录";
const RPC_ERROR: &str = "Codex 无法处理此操作，请检查版本或在 Mac 查看会话";
fn home() -> Result<PathBuf> {
    env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| UNAVAILABLE.into())
}
fn db(path: &Path) -> Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| UNAVAILABLE)?;
    db.execute_batch(
        "PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=200; BEGIN",
    )
    .map_err(|_| UNAVAILABLE)?;
    Ok(db)
}
fn catalog(db: &Connection, id: Option<&str>) -> rusqlite::Result<Vec<(String, String, String)>> {
    let columns = db
        .prepare("PRAGMA table_info(threads)")?
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut query = String::from(
        r#"SELECT id,substr(title,1,120),cwd FROM threads WHERE archived=0 AND source IN ('cli','vscode','{"custom":"atlas"}','{"custom":"chatgpt"}') AND (?1 IS NULL OR id=?1)"#,
    );
    if columns.iter().any(|c| c == "preview") {
        query.push_str(" AND preview<>''")
    }
    if columns.iter().any(|c| c == "attached_thread_parent_id") {
        query.push_str(" AND attached_thread_parent_id IS NULL")
    }
    query.push_str(" ORDER BY updated_at DESC LIMIT 200");
    let mut stmt = db.prepare(&query)?;
    let rows = stmt.query_map([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    rows.collect()
}

fn owned(path: &Path, dir: bool) -> bool {
    fs::symlink_metadata(path).is_ok_and(|s| {
        s.uid() == unsafe { libc::geteuid() }
            && if dir {
                s.is_dir()
            } else {
                s.is_file() && s.nlink() == 1 && s.len() > 0
            }
    })
}
fn wb_line(v: &Value) -> Option<Value> {
    if v["type"] != "message"
        || ["isSidechain", "isMeta"]
            .iter()
            .any(|k| !v[*k].is_null() && v[*k] != false)
    {
        return None;
    }
    let parts = v["content"].as_array()?;
    let text = match v["role"].as_str()? {
        "user" => {
            let last = parts.iter().rev().find(|p| p["type"] == "input_text")?["text"]
                .as_str()?
                .trim();
            if let Some((prefix, body)) = last.rsplit_once("<user_query>") {
                if !prefix.is_empty() && !prefix.trim_end().ends_with("</system-reminder>") {
                    return None;
                }
                body.strip_suffix("</user_query>")?.trim().to_owned()
            } else if parts.len() == 1 && !last.starts_with('<') {
                last.to_owned()
            } else {
                return None;
            }
        }
        "assistant" => parts
            .iter()
            .filter(|p| p["type"] == "output_text")
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    if text.is_empty() || text.to_lowercase().contains("<tool_call") {
        return None;
    }
    Some(json!({"role":v["role"],"text":clip(&text)}))
}
fn clip(s: &str) -> String {
    s.chars().take(32768).collect()
}
fn wb_history(path: &Path, id: &str) -> Result<Value> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| MISSING)?;
    let meta = file.metadata().map_err(|_| MISSING)?;
    if !meta.is_file() || meta.nlink() != 1 || meta.uid() != unsafe { libc::geteuid() } {
        return Err(MISSING.into());
    }
    let mut bytes = Vec::new();
    (&mut file)
        .take(4 << 20)
        .read_to_end(&mut bytes)
        .map_err(|_| MISSING)?;
    let mut matched = false;
    for line in bytes.split(|&b| b == 10).filter(|l| !l.is_empty()) {
        let v: Value = serde_json::from_slice(line).map_err(|_| MISSING)?;
        if v["type"] == "message" || !v["sessionId"].is_null() {
            matched = v["sessionId"] == id;
            break;
        }
    }
    if !matched {
        return Err(MISSING.into());
    }
    let start = meta.len().saturating_sub(8 << 20);
    file.seek(SeekFrom::Start(start)).map_err(|_| MISSING)?;
    bytes.clear();
    file.take(8 << 20)
        .read_to_end(&mut bytes)
        .map_err(|_| MISSING)?;
    let mut messages = vec![];
    let mut lines = bytes.split(|&b| b == 10);
    if start > 0 {
        lines.next();
    }
    for line in lines.rev() {
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if v["type"] == "message" && v["sessionId"] != id {
            return Err(MISSING.into());
        }
        if let Some(m) = wb_line(&v) {
            messages.push(m);
            if messages.len() == 50 {
                break;
            }
        }
    }
    messages.reverse();
    Ok(json!({"messages":messages,"running":false}))
}

fn workbuddy(root: &Path, wanted: Option<&str>) -> Result<Value> {
    let path = root.join("workbuddy.db");
    let projects = root.join("projects");
    if !owned(root, true) || !owned(&path, false) || !owned(&projects, true) {
        return Err(UNAVAILABLE.into());
    }
    let db = db(&path)?;
    let owners:i64=db.query_row("SELECT count(*) FROM (SELECT DISTINCT user_id FROM sessions WHERE transport='local' AND deleted_at IS NULL LIMIT 2)",[],|r|r.get(0)).map_err(|_|UNAVAILABLE)?;
    if owners > 1 {
        return Err("检测到多个 WorkBuddy 账号，已暂停远程访问".into());
    }
    let mut stmt=db.prepare("SELECT s.id,s.cwd,substr(coalesce(nullif(trim(s.custom_title),''),s.title),1,120)
 FROM sessions s LEFT JOIN spaces p ON p.id=s.space_id AND p.user_id=s.user_id AND p.transport='local'
 AND p.status='active' AND (p.deleted_at IS NULL OR p.deleted_at=-1)
 WHERE s.transport='local' AND s.deleted_at IS NULL AND s.visibility IS NULL AND coalesce(s.is_background_automation,0)=0
 AND s.conversation_origin IS NULL AND s.group_id IS NULL AND (s.space_id IS NULL OR p.id IS NOT NULL)
 AND (s.source_mode IS NULL OR s.source_mode IN ('working','coding','craft','design'))
 AND (?1 IS NULL OR 'wb:'||s.id=?1) ORDER BY s.updated_at DESC LIMIT 200").map_err(|_|UNAVAILABLE)?;
    let mut rows = stmt.query([wanted]).map_err(|_| UNAVAILABLE)?;
    let mut items = vec![];
    while let Some(row) = rows.next().map_err(|_| UNAVAILABLE)? {
        let id: String = row.get(0).map_err(|_| MISSING)?;
        let cwd: String = row.get(1).map_err(|_| MISSING)?;
        if !uuid(&id)
            || !cwd.starts_with('/')
            || cwd.split('/').skip(1).any(|c| matches!(c, "." | ".." | ""))
        {
            continue;
        }
        let dir = projects.join(cwd[1..].replace('/', "-"));
        let file = dir.join(format!("{id}.jsonl"));
        if !owned(&dir, true) || !owned(&file, false) {
            continue;
        }
        if wanted.is_some() {
            return wb_history(&file, &id);
        }
        let title = row
            .get::<_, String>(2)
            .unwrap_or_else(|_| "WorkBuddy".into());
        items.push(json!({"id":format!("wb:{id}"),"title":title}))
    }
    if wanted.is_some() {
        return Err(MISSING.into());
    }
    Ok(json!({"items":items}))
}
pub(crate) fn uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}
fn cli(explicit: &str) -> Result<PathBuf> {
    if !explicit.is_empty() {
        return Ok(explicit.into());
    }
    let home = home()?;
    let mut paths =
        vec![home.join("Library/Application Support/DevLauncher/codex-remote/codex-cli")];
    if let Some(path) = env::var_os("CODEX_APP_RUNTIME_CLI_PATH") {
        paths.insert(0, path.into())
    }
    for root in [PathBuf::from("/Applications"), home.join("Applications")] {
        for app in ["ChatGPT.app", "Codex.app"] {
            let resources = root.join(app).join("Contents/Resources");
            for name in ["codex-cli/bin/codex", "codex"] {
                paths.push(resources.join(name))
            }
        }
    }
    paths.extend([
        PathBuf::from("/opt/homebrew/bin/codex"),
        PathBuf::from("/usr/local/bin/codex"),
    ]);
    Ok(paths
        .into_iter()
        .find(|p| p.is_file())
        .unwrap_or_else(|| PathBuf::from("codex")))
}
struct Rpc {
    link: Transport,
    serial: u128,
    seq: u64,
    owner: String,
    id: String,
    turn: Option<String>,
    pending: Option<(Value, Value)>,
    live: String,
    progress: Option<(usize, usize)>,
    touched: Instant,
}
impl Rpc {
    fn open(exe: &str, owner: &str, id: &str, root: &Path) -> Result<Self> {
        if let Some(socket) = Transport::shared(root) {
            if let Ok(rpc) = Self::initialize(socket, owner, id) {
                return Ok(rpc);
            }
        }
        Self::initialize(Transport::local(exe)?, owner, id)
    }
    fn initialize(link: Transport, owner: &str, id: &str) -> Result<Self> {
        let mut rpc = Self {
            link,
            serial: rand::random(),
            seq: 0,
            owner: owner.into(),
            id: id.into(),
            turn: None,
            pending: None,
            live: String::new(),
            progress: None,
            touched: Instant::now(),
        };
        rpc.call("initialize",json!({"clientInfo":{"name":"devlauncher_remote","version":"1.0.0"},"capabilities":{"experimentalApi":true,"requiredHumanApproval":true,"requestAttestation":false}}))?;
        rpc.write(json!({"method":"initialized","params":{}}))?;
        Ok(rpc)
    }
    fn write(&mut self, v: Value) -> Result<()> {
        self.link.send(v)
    }
    fn call(&mut self, method: &str, p: Value) -> Result<Value> {
        self.seq += 1;
        self.write(json!({"method":method,"params":p,"id":self.seq}))?;
        let end = Instant::now() + Duration::from_secs(12);
        loop {
            let wait = end
                .checked_duration_since(Instant::now())
                .ok_or(RPC_ERROR)?;
            let v = self.link.recv(wait)?.ok_or(RPC_ERROR)?;
            if v.get("method").is_none() && v["id"] == self.seq {
                return v
                    .get("result")
                    .cloned()
                    .ok_or_else(|| RPC_ERROR.to_string());
            }
            self.event(v)?;
        }
    }
    fn event(&mut self, v: Value) -> Result<()> {
        let p = &v["params"];
        let method = v["method"].as_str().unwrap_or("");
        if v.get("method").is_some() && v.get("id").is_some() {
            if matches!(self.link, Transport::Shared(_))
                && (p["threadId"] != self.id
                    || !self.turn.as_deref().is_some_and(|t| p["turnId"] == t))
            {
                return Ok(());
            }

            // Only one explicitly described command may be approved once. File,
            // network, permission and session-wide requests are never auto-approved.
            if method == "item/commandExecution/requestApproval"
                && self.pending.is_none()
                && self.turn.as_deref().is_some_and(|id| p["turnId"] == id)
                && p["threadId"] == self.id
                && p["command"]
                    .as_str()
                    .is_some_and(|c| !c.is_empty() && c.len() <= 8192)
                && p["networkApprovalContext"].is_null()
                && p["additionalPermissions"].is_null()
                && p["kind"] != "writeStdin"
                && (p["availableDecisions"].is_null()
                    || p["availableDecisions"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|d| d == "accept")))
            {
                let token = format!("{:032x}", rand::random::<u128>());
                let detail = format!(
                    "{}\n{}",
                    p["cwd"].as_str().unwrap_or(""),
                    p["command"].as_str().unwrap_or("")
                );
                self.pending = Some((
                    v["id"].clone(),
                    json!({"id":token,"title":"允许执行这条命令？","detail":detail}),
                ));
                return Ok(());
            }
            return self.write(json!({"id":v["id"],"error":{"code":-32601,"message":"Unsupported remote request"}}));
        }
        if p["threadId"] != self.id {
            return Ok(());
        }
        match method {
            "turn/plan/updated" if self.turn.as_deref().is_some_and(|id| p["turnId"] == id) => {
                self.progress = crate::codex_activity::plan_counts(&p["plan"]);
            }
            "turn/completed" if self.turn.as_deref().is_some_and(|id| p["turn"]["id"] == id) => {
                self.turn = None;
                self.progress = None;
                self.pending = None;
                self.live.clear()
            }
            "serverRequest/resolved"
                if self
                    .pending
                    .as_ref()
                    .is_some_and(|(id, _)| p["requestId"] == *id) =>
            {
                self.pending = None
            }
            "item/agentMessage/delta"
                if self.turn.as_deref().is_some_and(|id| p["turnId"] == id)
                    && self.live.len() < 65536 =>
            {
                self.live.push_str(p["delta"].as_str().unwrap_or(""))
            }
            "item/completed" if p["item"]["type"] == "agentMessage" => self.live.clear(),
            _ => {}
        }
        Ok(())
    }
    fn run(
        &mut self,
        action: &str,
        p: &Value,
        owner: &str,
        cwd: &str,
        read_only: bool,
    ) -> Result<Value> {
        self.touched = Instant::now();
        for _ in 0..128 {
            let Some(event) = self.link.recv(Duration::ZERO)? else {
                break;
            };
            self.event(event)?
        }
        let id = self.id.clone();
        if action == "history" {
            let shared = matches!(self.link, Transport::Shared(_));
            let desktop = if shared && self.turn.is_none() {
                self.call("thread/read", json!({"threadId":id}))?["thread"]["status"]["type"]
                    == "active"
            } else {
                self.turn.is_some() && self.owner != owner
            };
            let page = self.call(
                "thread/items/list",
                json!({"threadId":id,"sortDirection":"desc","limit":50}),
            )?;
            let mut messages: Vec<Value> = page["data"]
                .as_array()
                .ok_or(RPC_ERROR)?
                .iter()
                .rev()
                .filter_map(|v| message(&v["item"]))
                .collect();
            if !self.live.is_empty() {
                messages.push(json!({"role":"assistant","text":self.live}))
            }
            let mut out = json!({"messages":messages,"running":self.turn.is_some()||desktop,"shared":shared,"desktop":desktop});
            if let Some((done, total)) = self.progress {
                out["progress"] = json!({"done":done,"total":total});
            }
            if self.owner == owner && !read_only {
                if let Some((_, prompt)) = &self.pending {
                    out["prompt"] = prompt.clone()
                }
            }
            return Ok(out);
        }
        if read_only || self.owner != owner {
            return Err(MISSING.into());
        }
        match action {
            "send" | "create" => {
                if self.turn.is_some() {
                    return Err("请等当前任务结束".into());
                }
                let mut input = inputs::Input::parse(p)?;
                if action == "create" {
                    let started=self.call("thread/start",json!({"cwd":cwd,"sandbox":"workspace-write","approvalPolicy":"on-request","ephemeral":false}))?;
                    let thread = &started["thread"];
                    if thread["cwd"] != cwd {
                        return Err("会话工作目录已变化".into());
                    }
                    self.id = thread["id"]
                        .as_str()
                        .filter(|s| !s.is_empty() && s.len() <= 128)
                        .ok_or(RPC_ERROR)?
                        .into();
                } else {
                    let meta=self.call("thread/resume",json!({"threadId":id,"excludeTurns":true,"sandbox":"workspace-write","approvalPolicy":"on-request"}))?;
                    let thread = &meta["thread"];
                    if thread["id"] != id
                        || thread["cwd"] != cwd
                        || thread["status"]["type"] == "active"
                        || thread["canAcceptDirectInput"] == false
                    {
                        return Err("请在 Mac 确认会话状态".into());
                    }
                }
                let response = self.call(
                    "turn/start",
                    json!({"threadId":self.id,"input":input.items,"approvalPolicy":"on-request"}),
                )?;
                self.turn = Some(response["turn"]["id"].as_str().ok_or(RPC_ERROR)?.into());
                input.retain();
                if action == "create" {
                    return Ok(json!({"id":self.id,"title":input.title,"running":true}));
                }
            }
            "stop" => {
                let turn = self.turn.as_ref().ok_or(MISSING)?.clone();
                self.call("turn/interrupt", json!({"threadId":id,"turnId":turn}))?;
            }
            "approve" => {
                let (request, prompt) = self.pending.as_ref().ok_or(MISSING)?;
                if p["promptId"] != prompt["id"] {
                    return Err(MISSING.into());
                }
                let decision = if p["approve"].as_bool().ok_or(MISSING)? {
                    "accept"
                } else {
                    "decline"
                };
                let answer = json!({"id":request,"result":{"decision":decision}});
                self.write(answer)?;
                self.pending = None;
            }
            _ => return Err(MISSING.into()),
        }
        Ok(json!({"ok":true,"running":self.turn.is_some()}))
    }
}
fn message(item: &Value) -> Option<Value> {
    let (role, text) = match item["type"].as_str()? {
        "userMessage" => (
            "user",
            item["content"]
                .as_array()?
                .iter()
                .filter(|v| v["type"] == "text")
                .filter_map(|v| v["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n"),
        ),
        "agentMessage" => ("assistant", item["text"].as_str()?.to_owned()),
        _ => return None,
    };
    Some(json!({"role":role,"text":clip(&text)}))
}

// A just-created thread can precede the desktop index by a few seconds.
static FRESH: LazyLock<Mutex<HashMap<String, (String, String, Instant)>>> =
    LazyLock::new(Default::default);
static LIVE: LazyLock<Mutex<HashMap<String, Rpc>>> = LazyLock::new(Default::default);
pub(super) fn recover_attachments() {
    inputs::recover(&inputs::root());
}
pub(super) fn shutdown() {
    if let Ok(mut fresh) = FRESH.lock() {
        fresh.clear()
    }
    if let Ok(mut live) = LIVE.lock() {
        live.clear()
    }
    inputs::shutdown();
}
pub(super) fn revoke(id: &str) {
    if let Ok(mut live) = LIVE.lock() {
        live.retain(|_, rpc| rpc.owner != id)
    }
}
pub(super) fn request(
    codex: &str,
    action: &str,
    payload: &Value,
    read_only: bool,
) -> Result<Value> {
    let owner = payload["_device"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(MISSING)?;
    let id = if matches!(action, "list" | "create") {
        None
    } else {
        Some(
            payload["id"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 128)
                .ok_or(MISSING)?,
        )
    };
    let reading = matches!(action, "list" | "history");
    if !reading && (read_only || !matches!(action, "send" | "create" | "stop" | "approve")) {
        return Err(MISSING.into());
    }
    match payload["provider"].as_str() {
        Some("workbuddy") if reading => return workbuddy(&home()?.join(".workbuddy"), id),
        Some("codex") => {}
        _ => return Err(MISSING.into()),
    }
    let root = env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or(home()?.join(".codex"));
    let index = db(&root.join("state_5.sqlite"))?;
    let mut rows = catalog(&index, id).map_err(|_| UNAVAILABLE)?;
    drop(index);
    let mut fresh = FRESH.lock().map_err(|_| RPC_ERROR)?;
    fresh.retain(|key, (_, _, time)| {
        time.elapsed() < Duration::from_secs(60) && !rows.iter().any(|t| &t.0 == key)
    });
    for (key, (title, cwd, _)) in fresh.iter() {
        if id.is_none_or(|id| id == key) {
            rows.insert(0, (key.clone(), title.clone(), cwd.clone()))
        }
    }
    drop(fresh);
    if action == "list" {
        let projects:Vec<Value>=inputs::projects(&rows).into_iter().map(|(id,cwd)|json!({"id":id,"name":Path::new(&cwd).file_name().unwrap().to_string_lossy()})).collect();
        return Ok(
            json!({"items":rows.into_iter().map(|(id,title,_)|json!({"id":id,"title":title})).collect::<Vec<_>>(),"projects":projects}),
        );
    }
    let mut live = LIVE.lock().map_err(|_| RPC_ERROR)?;
    live.retain(|_, rpc| rpc.touched.elapsed() < Duration::from_secs(1800) && rpc.link.alive());
    let capacity = "正在处理其他会话，请稍后再试";
    let (id, result) = if action == "create" {
        if live.len() >= 4 {
            return Err(capacity.into());
        }
        let (_, cwd) = inputs::projects(&rows)
            .into_iter()
            .find(|(key, _)| payload["project"] == *key)
            .ok_or("请选择有效项目")?;
        let mut rpc = Rpc::open(codex, owner, "", &root)?;
        let result = rpc.run(action, payload, owner, &cwd, read_only)?;
        let id = rpc.id.clone();
        FRESH.lock().map_err(|_| RPC_ERROR)?.insert(
            id.clone(),
            (
                result["title"].as_str().unwrap_or_default().into(),
                cwd,
                Instant::now(),
            ),
        );
        live.insert(id.clone(), rpc);
        (id, Ok(result))
    } else {
        let (id, _, cwd) = rows.pop().ok_or(MISSING)?;
        if !live.contains_key(&id) {
            if !matches!(action, "send" | "history") {
                return Err(MISSING.into());
            }
            if live.len() >= 4 {
                return Err(capacity.into());
            }
            live.insert(id.clone(), Rpc::open(codex, owner, &id, &root)?);
        }
        let result = live
            .get_mut(&id)
            .ok_or(MISSING)?
            .run(action, payload, owner, &cwd, read_only);
        (id, result)
    };
    let rpc = live.get(&id).ok_or(MISSING)?;
    if rpc.turn.is_none() {
        live.remove(&id);
    } else if matches!(action, "send" | "create") && result.is_ok() {
        let serial = rpc.serial;
        // Keep draining notifications while a phone tab is asleep. Stop
        // promptly after completion, revocation, or an abandoned session.
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(250));
            let Ok(mut sessions) = LIVE.lock() else { break };
            let Some(rpc) = sessions.get_mut(&id) else {
                break;
            };
            if rpc.serial != serial {
                break;
            }
            let mut failed = false;
            for _ in 0..128 {
                match rpc.link.recv(Duration::ZERO) {
                    Ok(Some(v)) => {
                        if rpc.event(v).is_err() {
                            failed = true;
                            break;
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        failed = true;
                        break;
                    }
                }
            }
            if failed || rpc.turn.is_none() || rpc.touched.elapsed() > Duration::from_secs(1800) {
                sessions.remove(&id);
                break;
            }
        });
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_command_approval_is_bound_to_turn_and_owner() {
        let (_sender, rx) = mpsc::channel();
        let mut rpc = Rpc {
            link: Transport::Local(
                Command::new("/bin/cat")
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .spawn()
                    .unwrap(),
                rx,
            ),
            serial: 1,
            seq: 0,
            owner: "phone".into(),
            id: "a".into(),
            turn: Some("turn".into()),
            pending: None,
            live: String::new(),
            progress: None,
            touched: Instant::now(),
        };
        for (turn, expected) in [("other", None), ("turn", Some((1, 2)))] {
            rpc.event(
                json!({"method":"turn/plan/updated","params":{"threadId":"a","turnId":turn,
                "plan":[{"status":"completed"},{"status":"pending"}]}}),
            )
            .unwrap();
            assert_eq!(rpc.progress, expected);
        }
        let mut event = json!({"method":"item/commandExecution/requestApproval","id":1,"params":{"command":"echo hello","threadId":"a","turnId":"other"}});
        rpc.event(event.clone()).unwrap();
        assert!(rpc.pending.is_none());
        event["params"]["turnId"] = json!("turn");
        rpc.event(event).unwrap();
        let p = json!({"promptId":rpc.pending.as_ref().unwrap().1["id"],"approve":true});
        assert!(rpc.run("approve", &p, "other", "/", false).is_err());
        assert!(rpc.run("approve", &p, "phone", "/", true).is_err());
        assert!(rpc
            .run(
                "approve",
                &json!({"promptId":"stale","approve":true}),
                "phone",
                "/",
                false
            )
            .is_err());
        rpc.run("approve", &p, "phone", "/", false).unwrap();
        assert!(rpc.run("approve", &p, "phone", "/", false).is_err());
        rpc.event(
            json!({"method":"turn/completed","params":{"threadId":"a","turn":{"id":"turn"}}}),
        )
        .unwrap();
        assert_eq!(rpc.progress, None);
    }
    #[test]
    fn reject_untrusted_operations_before_accessing_local_data() {
        for action in ["create", "send", "stop", "approve", "run"] {
            let p = json!({"_device":"A","id":"1","provider":"codex"});
            assert_eq!(request("", action, &p, true).unwrap_err(), MISSING);
            assert_eq!(
                request(
                    "",
                    action,
                    &json!({"_device":"A","id":"1","provider":"workbuddy"}),
                    false
                )
                .unwrap_err(),
                MISSING
            );
        }
        assert!(request("", "list", &json!({"provider":"codex"}), false).is_err());
    }
    #[test]
    fn codex_index_omits_children_jobs_and_archives() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE threads(id TEXT,title TEXT,cwd TEXT,source TEXT,updated_at INTEGER,archived INTEGER,attached_thread_parent_id TEXT);
 INSERT INTO threads VALUES('a','ok','/','cli',2,0,NULL),('b','child','/','cli',4,0,'a'),('c','auto','/','exec',1,0,NULL),('d','old','/','cli',3,1,NULL);").unwrap();
        assert_eq!(catalog(&db, None).unwrap().len(), 1);
        assert!(catalog(&db, Some("b")).unwrap().is_empty());
        assert!(message(&json!({"type":"reasoning","text":"private"})).is_none());
    }
    #[test]
    fn wb_filters_context_tools_and_cross_session_lines() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.jsonl");
        let msg = json!({"sessionId":"A","type":"message","role":"user","content":[{"type":"input_text","text":"context"},{"type":"input_text","text":"<user_query>Hi</user_query>"}]});
        fs::write(&path, msg.to_string()).unwrap();
        assert_eq!(wb_history(&path, "A").unwrap()["messages"][0]["text"], "Hi");
        assert!(wb_history(&path, "B").is_err());
        assert!(wb_line(&json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"<tool_call>"}]})).is_none());
    }
}

#[cfg(test)]
mod shared_tests {
    use super::*;
    use tokio_tungstenite::tungstenite::{self, Message};
    #[test]
    fn shared_socket_creation_and_desktop_history() {
        let (client, server) = std::os::unix::net::UnixStream::pair().unwrap();
        let worker = std::thread::spawn(move || {
            server
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut ws = tungstenite::accept(server).unwrap();
            for method in [
                "initialize",
                "initialized",
                "thread/read",
                "thread/items/list",
                "thread/start",
                "turn/start",
            ] {
                let msg: Value = serde_json::from_slice(&ws.read().unwrap().into_data()).unwrap();
                assert_eq!(msg["method"], method);
                let result = match method {
                    "initialized" => continue,
                    "thread/read" => json!({"thread":{"status":{"type":"active"}}}),
                    "thread/items/list" => {
                        json!({"data":[{"item":{"type":"agentMessage","text":"desktop reply"}}]})
                    }
                    "thread/start" => {
                        assert_eq!(msg["params"]["cwd"], "/demo");
                        json!({"thread":{"id":"new","cwd":"/demo"}})
                    }
                    "turn/start" => {
                        assert_eq!(msg["params"]["threadId"], "new");
                        assert_eq!(msg["params"]["input"][0]["type"], "image");
                        json!({"turn":{"id":"t"}})
                    }
                    _ => json!({}),
                };
                ws.send(Message::text(
                    json!({"id":msg["id"],"result":result}).to_string(),
                ))
                .unwrap();
            }
        });
        let (ws, _) = tungstenite::client("ws://localhost/", client).unwrap();
        let mut rpc = Rpc::initialize(Transport::Shared(Box::new(ws)), "phone", "a").unwrap();
        let history = rpc
            .run("history", &json!({}), "phone", "/demo", true)
            .unwrap();
        assert_eq!(history["shared"], true);
        assert_eq!(history["desktop"], true);
        assert_eq!(history["messages"][0]["text"], "desktop reply");
        assert!(rpc
            .run("stop", &json!({}), "phone", "/demo", false)
            .is_err());
        let new = rpc
            .run(
                "create",
                &json!({"attachments":[{"name":"test.png","data":"iVBORw0KGgo="}]}),
                "phone",
                "/demo",
                false,
            )
            .unwrap();
        assert_eq!(new["id"], "new");
        worker.join().unwrap();
    }
}
