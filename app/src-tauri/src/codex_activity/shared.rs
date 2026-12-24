use super::Task;
use crate::codex_remote::native::ai::{uuid, Transport};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::Path,
    time::{Duration, Instant},
};

#[derive(Default)]
struct Feed {
    tasks: BTreeMap<String, Task>,
    expires: BTreeMap<String, Instant>,
}

impl Feed {
    fn status(&mut self, id: &str, status: &Value) {
        if !uuid(id) {
            return;
        }
        let state = match status["type"].as_str() {
            Some("active") => {
                let flags = status["activeFlags"].as_array();
                if flags.is_some_and(|f| f.iter().any(|v| v == "waitingOnApproval")) {
                    "waiting"
                } else if flags.is_some_and(|f| f.iter().any(|v| v == "waitingOnUserInput")) {
                    "input"
                } else {
                    "running"
                }
            }
            Some("systemError")
                if self.tasks.contains_key(id) && !self.expires.contains_key(id) =>
            {
                "failed"
            }
            _ => {
                if !self.expires.contains_key(id) {
                    self.tasks.remove(id);
                }
                return;
            }
        };
        self.expires.remove(id);
        let task = self.tasks.entry(id.into()).or_insert_with(|| Task {
            id: id.into(),
            project: String::new(),
            title: String::new(),
            action: "",
            state: String::new(),
            done: 0,
            total: 0,
        });
        task.state = state.into();
        if state == "failed" {
            self.finish(id, "failed");
        }
    }

    fn finish(&mut self, id: &str, state: &str) {
        if let Some(task) = self.tasks.get_mut(id) {
            task.state = state.into();
            task.done = 0;
            task.total = 0;
            self.expires
                .insert(id.into(), Instant::now() + Duration::from_secs(3));
        }
    }

    fn event(&mut self, v: &Value) {
        // Ignore server requests. The owning UI handles approvals and input.
        if v.get("id").is_some() {
            return;
        }
        let p = &v["params"];
        let Some(id) = p["threadId"].as_str().filter(|id| uuid(id)) else {
            return;
        };
        match v["method"].as_str().unwrap_or_default() {
            "thread/status/changed" => self.status(id, &p["status"]),
            "turn/started" => {
                self.status(id, &json!({"type":"active"}));
                if let Some(task) = self.tasks.get_mut(id) {
                    task.done = 0;
                    task.total = 0;
                }
            }
            "turn/plan/updated" => {
                if let Some(t) = self.tasks.get_mut(id) {
                    (t.done, t.total) = super::plan_counts(&p["plan"]).unwrap_or_default();
                }
            }
            "turn/completed" => {
                if let Some(s @ ("completed" | "failed" | "interrupted")) =
                    p["turn"]["status"].as_str()
                {
                    self.finish(id, s);
                }
            }
            _ => {}
        }
    }

    fn rows(&mut self) -> Vec<Task> {
        self.expires.retain(|id, deadline| {
            if Instant::now() < *deadline {
                true
            } else {
                self.tasks.remove(id);
                false
            }
        });
        self.tasks.values().cloned().collect()
    }
}

// A separate observer connection can receive fewer notifications than the
// owner. Reconcile metadata periodically without subscribing via thread/resume.
pub(super) fn observe(
    root: &Path,
    publish: impl FnMut(Vec<Task>),
    stop: impl Fn() -> bool,
) -> Result<(), String> {
    let socket = Transport::shared(root).ok_or("No shared app server")?;
    listen(socket, publish, stop)
}

fn listen(
    mut socket: Transport,
    mut publish: impl FnMut(Vec<Task>),
    stop: impl Fn() -> bool,
) -> Result<(), String> {
    socket.send(json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"devlauncher_island","version":env!("CARGO_PKG_VERSION")}}}))?;
    let mut feed = Feed::default();
    let mut last = vec![];
    let mut pending = BTreeMap::new();
    let mut seq = 2;
    let mut refresh = None;
    let mut timeout = Instant::now() + Duration::from_secs(6);
    while !stop() {
        if refresh.is_some_and(|at| Instant::now() >= at) {
            socket.send(json!({"id":2,"method":"thread/loaded/list","params":{"limit":64}}))?;
            timeout = Instant::now() + Duration::from_secs(8);
            refresh = None;
        }
        if (refresh.is_none() || !pending.is_empty()) && Instant::now() > timeout {
            return Err("Codex observer timeout".into());
        }
        if let Some(v) = socket.recv(Duration::from_secs(1))? {
            if v.get("method").is_some() {
                feed.event(&v);
            } else {
                match v["id"].as_u64() {
                    Some(1) if v["result"].is_object() => {
                        socket.send(json!({"method":"initialized","params":{}}))?;
                        refresh = Some(Instant::now());
                    }
                    Some(2) => {
                        let ids = v["result"]["data"]
                            .as_array()
                            .ok_or("Missing loaded threads")?;
                        if v["result"]["nextCursor"].is_null() {
                            feed.tasks.retain(|id, _| {
                                feed.expires.contains_key(id) || ids.iter().any(|t| t == id)
                            });
                        }
                        for id in ids
                            .iter()
                            .take(64)
                            .filter_map(Value::as_str)
                            .filter(|s| uuid(s))
                        {
                            seq += 1;
                            pending.insert(seq, id.to_owned());
                            socket.send(json!({"id":seq,"method":"thread/read","params":{"threadId":id,"includeTurns":false}}))?;
                        }
                        refresh = Some(Instant::now() + Duration::from_secs(15));
                    }
                    Some(key) => {
                        if let Some(id) = pending.remove(&key) {
                            let t = &v["result"]["thread"];
                            if t["source"].get("subAgent").is_some()
                                || t["id"].as_str() != Some(&id)
                            {
                                feed.tasks.remove(&id);
                                continue;
                            }
                            feed.status(&id, &t["status"]);
                            if let Some(row) = feed.tasks.get_mut(&id) {
                                row.title =
                                    super::short_title(t["name"].as_str().unwrap_or_default());
                                row.project = Path::new(t["cwd"].as_str().unwrap_or_default())
                                    .file_name()
                                    .and_then(|s| s.to_str())
                                    .unwrap_or_default()
                                    .chars()
                                    .take(64)
                                    .collect();
                            }
                        }
                    }
                    None => {}
                }
            }
        }
        let rows = feed.rows();
        if last != rows {
            last.clone_from(&rows);
            publish(rows);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "00000000-0000-0000-0000-000000000001";
    #[test]
    fn observer_only_requests_metadata() {
        use std::os::unix::net::UnixStream;
        use tokio_tungstenite::tungstenite::{self, Message};
        let (a, b) = UnixStream::pair().unwrap();
        let worker = std::thread::spawn(move || {
            b.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let mut ws = tungstenite::accept(b).unwrap();
            for expected in [
                "initialize",
                "initialized",
                "thread/loaded/list",
                "thread/read",
            ] {
                let req: Value = serde_json::from_slice(&ws.read().unwrap().into_data()).unwrap();
                assert_eq!(req["method"], expected);
                let result = match expected {
                    "initialized" => continue,
                    "initialize" => json!({}),
                    "thread/loaded/list" => json!({"data":[ID]}),
                    _ => {
                        assert_eq!(req["params"], json!({"threadId":ID,"includeTurns":false}));
                        json!({"thread":{"id":ID,"cwd":"/private/demo","status":{"type":"active","activeFlags":["waitingOnApproval"]}}})
                    }
                };
                ws.send(Message::text(
                    json!({"id":req["id"],"result":result}).to_string(),
                ))
                .unwrap();
            }
            ws.close(None).unwrap();
        });
        let (client, _) = tungstenite::client("ws://localhost/", a).unwrap();
        let mut rows = vec![];
        assert!(listen(
            Transport::Shared(Box::new(client)),
            |next| rows = next,
            || false
        )
        .is_err());
        worker.join().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].state, "waiting");
        assert_eq!(rows[0].project, "demo");
    }
    #[test]
    fn approval_plan_and_terminal_events() {
        let mut feed = Feed::default();
        for (flag, state) in [
            ("waitingOnApproval", "waiting"),
            ("waitingOnUserInput", "input"),
            ("", "running"),
        ] {
            feed.event(&json!({"method":"thread/status/changed","params":{"threadId":ID,"status":{"type":"active","activeFlags":[flag]}}}));
            assert_eq!(feed.rows()[0].state, state);
        }
        feed.event(&json!({"method":"turn/plan/updated","params":{"threadId":ID,"plan":[{"status":"completed","step":"private"},{"status":"pending"}]}}));
        let row = &feed.rows()[0];
        assert_eq!((row.done, row.total), (1, 2));
        assert!(!serde_json::to_string(row).unwrap().contains("private"));
        feed.event(
            &json!({"method":"turn/completed","params":{"threadId":ID,"turn":{"status":"failed"}}}),
        );
        feed.status(ID, &json!({"type":"idle"}));
        assert_eq!(feed.rows()[0].state, "failed");
        feed.expires.insert(ID.into(), Instant::now());
        assert!(feed.rows().is_empty());
    }
}
