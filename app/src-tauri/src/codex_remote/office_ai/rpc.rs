use super::*;
use transport::Transport;

pub(super) struct Rpc {
    link: Transport,
    seq: u64,
    pub shared: bool,
    pub dead: bool,
    pub sessions: HashMap<String, Session>,
    pub pending: Vec<(Value, Value)>,
    revision: Arc<AtomicU64>,
}
#[derive(Default)]
pub(super) struct Session {
    pub meta: Value,
    pub model: Value,
    pub effort: Value,
    pub items: Vec<Value>,
    pub diff: Value,
    pub failure: Value,
    pub direct: bool,
    pub release: Option<Instant>,
}
impl Session {
    pub fn started(&mut self, id: &Value) {
        if self.meta["turnId"] == *id {
            return;
        }
        self.items.clear();
        self.diff = Value::Null;
        self.failure = Value::Null;
        self.meta["progress"] = Value::Null;
        self.meta["turnId"] = id.clone();
        self.meta["status"] = json!("active");
        self.meta["updatedAt"] = json!(now());
        self.release = None;
    }
    pub fn event(&mut self, method: &str, p: &Value) {
        let turn = &p["turn"];
        let active = &self.meta["turnId"];
        match method {
            "turn/started" => self.started(&turn["id"]),
            "turn/completed" if active.is_null() || *active == turn["id"] => {
                self.meta["status"] = turn["status"].clone();
                self.meta["turnId"] = Value::Null;
                self.meta["progress"] = Value::Null;
                self.meta["updatedAt"] = json!(now());
                if let Some(text) = turn["error"]["message"].as_str() {
                    self.failure = json!({"kind":"error","id":turn["id"],"text":text});
                }
                self.release = Some(Instant::now() + Duration::from_secs(2));
            }
            "item/started" | "item/completed" => {
                let item = &p["item"];
                if matches!(s(&item["type"]), "reasoning" | "contextCompaction") {
                    return;
                }
                upsert(&mut self.items, item.clone());
                if self.items.len() > 100 {
                    self.items.remove(0);
                }
            }
            "turn/plan/updated" if *active == p["turnId"] => {
                let plan = arr(&p["plan"]);
                self.meta["progress"] = json!({"done":plan.iter().filter(|v|v["status"]=="completed").count(),"total":plan.len()});
            }
            "turn/diff/updated" if *active == p["turnId"] => {
                self.diff = json!({"id":format!("diff-{}",s(active)),"kind":"file","text":"本轮变更","detail":s(&p["diff"]).chars().take(65536).collect::<String>()});
            }
            "item/agentMessage/delta" | "item/commandExecution/outputDelta" | "item/plan/delta" => {
                if let Some(item) = self.items.iter_mut().find(|i| i["id"] == p["itemId"]) {
                    let key = if method.ends_with("outputDelta") {
                        "aggregatedOutput"
                    } else {
                        "text"
                    };
                    let mut buf = item[key].take().as_str().unwrap_or("").to_owned();
                    if buf.len() < 262144 {
                        buf.push_str(s(&p["delta"]));
                    }
                    item[key] = Value::String(buf);
                }
            }
            _ => {}
        }
    }
}

pub(super) fn init_args() -> Value {
    json!({"clientInfo":{"name":"devlauncher_remote","title":"DevLauncher Remote","version":"1.0.0"},"capabilities":{"experimentalApi":true,"requiredHumanApproval":true,"requestAttestation":false}})
}
impl Rpc {
    pub fn open(ai: &OfficeAi, writer: bool) -> Api<Self> {
        if !writer {
            if let Some(link) = Transport::shared(&ai.home) {
                if let Ok(conn) = Self::initialize(ai, link, true) {
                    return Ok(conn);
                }
            }
        }
        Self::initialize(ai, Transport::local(&ai.exe).map_err(|e| (503, e))?, false)
    }
    fn initialize(ai: &OfficeAi, link: Transport, shared: bool) -> Api<Self> {
        let mut this = Self {
            link,
            shared,
            seq: 0,
            dead: false,
            sessions: Default::default(),
            pending: vec![],
            revision: ai.revision.clone(),
        };
        this.call("initialize", init_args())?;
        this.write(json!({"method":"initialized","params":{}}))?;
        Ok(this)
    }
    pub fn write(&mut self, data: Value) -> Api<()> {
        self.link.send(data).map_err(|_| {
            self.dead = true;
            error(502, RPC_ERROR)
        })
    }
    fn read(&mut self, ms: u64) -> Api<Option<Value>> {
        self.link.recv(Duration::from_millis(ms)).map_err(|_| {
            self.dead = true;
            error(502, RPC_ERROR)
        })
    }
    pub fn drain(&mut self) {
        for _ in 0..256 {
            let Ok(Some(v)) = self.read(1) else { break };
            self.event(v);
        }
    }
    pub fn call(&mut self, method: &str, mut params: Value) -> Api<Value> {
        if let Some(fields) = params.as_object_mut() {
            fields.retain(|_, v| !v.is_null());
        }
        self.seq += 1;
        let id = self.seq;
        self.write(json!({"id":id,"method":method,"params":params}))?;
        let deadline = Instant::now()
            + Duration::from_secs(if method == "account/rateLimits/read" {
                8
            } else {
                20
            });
        while Instant::now() < deadline {
            let Some(msg) = self.read(200)? else { continue };
            if msg.get("method").is_some() {
                self.event(msg);
                continue;
            }
            if msg["id"] != id {
                continue;
            }
            if let Some(result) = msg.get("result") {
                return Ok(result.clone());
            }
            let detail = s(&msg["error"]["message"]).to_lowercase();
            if detail.contains("already has an active writer")
                || detail.contains("writer lock")
                || detail.contains("another app-server owns")
                || detail.contains("another process holds")
            {
                return Err(error(409, "电脑正在使用此会话，请排队发送。"));
            }
            return Err(error(502, RPC_ERROR));
        }
        Err(error(504, "Codex 请求超时，请刷新确认当前状态"))
    }
    fn event(&mut self, msg: Value) {
        let p = &msg["params"];
        let method = s(&msg["method"]);
        let id = s(&p["threadId"]);
        if msg.get("id").is_some() {
            let item = self
                .sessions
                .get(id)
                .and_then(|sess| sess.items.iter().find(|v| v["id"] == p["itemId"]))
                .unwrap_or(&Value::Null);
            if !id.is_empty() {
                if let Some(prompt) = messages::prompt(&msg, item) {
                    self.pending.push((prompt, msg));
                    self.revision.fetch_add(1, Ordering::Relaxed);
                    return;
                }
            }
            if !self.shared {
                let _=self.write(json!({"id":msg["id"],"error":{"code":-32601,"message":"Unsupported remote request"}}));
            }
            return;
        }
        if id.is_empty() {
            return;
        }
        let closed = matches!(method, "thread/closed" | "thread/archived")
            || method == "thread/status/changed" && p["status"]["type"] == "notLoaded";
        self.pending.retain(|(q, m)| {
            q["threadId"] != id
                || !(closed
                    || method == "serverRequest/resolved" && m["id"] == p["requestId"]
                    || method == "turn/completed" && m["params"]["turnId"] == p["turn"]["id"])
        });
        if closed {
            self.sessions.remove(id);
        } else if let Some(sess) = self.sessions.get_mut(id) {
            sess.event(method, p);
        }
        self.revision.fetch_add(1, Ordering::Relaxed);
    }
    pub fn alive(&mut self) -> bool {
        !self.dead && self.link.alive()
    }
    pub fn join(&mut self, row: &Value) -> Api<()> {
        let id = s(&row["id"]);
        let result = self.call("thread/resume", json!({"threadId":id,"excludeTurns":true}))?;
        let t = &result["thread"];
        if t["id"] != id || t["cwd"] != row["cwd"] {
            return Err(conflict());
        }
        let mut sess = Self::session(row.clone(), &result);
        if t["status"]["type"] == "active" {
            let list = self.call(
                "thread/turns/list",
                json!({"threadId":id,"sortDirection":"desc","limit":1,"itemsView":"notLoaded"}),
            )?;
            let turn = &list["data"][0];
            if turn["status"] != "inProgress" || !turn["id"].is_string() {
                return Err(conflict());
            }
            sess.started(&turn["id"]);
            if !arr(&t["status"]["activeFlags"]).is_empty() {
                sess.meta["status"] = json!("waiting");
            }
        }
        self.sessions.insert(id.into(), sess);
        Ok(())
    }
    pub fn session(mut meta: Value, result: &Value) -> Session {
        meta["turnId"] = Value::Null;
        meta["status"] = json!("idle");
        Session {
            meta,
            model: result["model"].clone(),
            effort: result["reasoningEffort"].clone(),
            direct: result["thread"]["canAcceptDirectInput"] == true,
            release: Some(Instant::now() + Duration::from_secs(5)),
            ..Default::default()
        }
    }
}
