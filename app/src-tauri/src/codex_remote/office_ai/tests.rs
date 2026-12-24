use super::*;
use rusqlite::Connection;
use tokio_tungstenite::tungstenite::{self, Message};

fn fixture(dir: &Path) -> OfficeAi {
    let db = Connection::open(dir.join("state_5.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE projects(id TEXT,name TEXT,position INTEGER);
        CREATE TABLE project_roots(project_id TEXT,path TEXT,position INTEGER);
        CREATE TABLE threads(id TEXT,cwd TEXT,title TEXT,updated_at INTEGER,archived INTEGER,source TEXT);
        INSERT INTO projects VALUES ('p','Test',0),('other','Other',1);
        INSERT INTO project_roots VALUES ('other','/elsewhere',0);
        INSERT INTO threads VALUES ('foreign','/elsewhere','hidden',1,0,'cli');").unwrap();
    db.execute("INSERT INTO project_roots VALUES ('p',?,0)", [dir.to_str()])
        .unwrap();
    for (id, archived, source) in [("visible", 0, "cli"), ("old", 1, "cli"), ("job", 0, "exec")] {
        db.execute(
            "INSERT INTO threads VALUES (?,?,?,2,?,?)",
            rusqlite::params![id, dir.to_str(), id, archived, source],
        )
        .unwrap();
    }
    OfficeAi {
        home: dir.into(),
        exe: dir.join("no-cli").to_string_lossy().into_owned(),
        inner: Default::default(),
        revision: Default::default(),
        guests: Arc::new(Mutex::new(guest::Guests::new(dir))),
        images: Default::default(),
    }
}

#[test]
fn desktop_does_not_require_codex_and_scoped_catalog_filters_before_pagination() {
    let tmp = tempfile::tempdir().unwrap();
    let ai = fixture(tmp.path());
    let d = json!({"id":"a","projects":[tmp.path()]});
    let state = ai.request(&d, "state?limit=1&q=test", None).unwrap();
    assert_eq!(state["threads"][0]["id"], "visible");
    assert_eq!(state["threadPage"]["total"], 1);
    assert_eq!(state["canReadQuota"], false);
    assert_eq!(ai.request(&d, "state?limit=0", None).unwrap_err().0, 400);
    assert_eq!(
        ai.request(&json!({"id":"b","desktopOnly":true}), "state", None)
            .unwrap_err()
            .0,
        403
    );
}
#[test]
fn guests_are_isolated_from_projects_attachments_and_each_other() {
    let tmp = tempfile::tempdir().unwrap();
    let ai = fixture(tmp.path());
    let guest = json!({"id":"g","guest":true});
    let state = ai.request(&guest, "state", None).unwrap();
    assert_eq!(state["projects"], json!([]));
    assert_eq!(
        ai.request(&guest, "send", Some(json!({"text":"x","files":[]})))
            .unwrap_err()
            .0,
        403
    );
    let db = Connection::open(tmp.path().join("guest-chats.sqlite")).unwrap();
    db.execute(
        "INSERT INTO chats VALUES('g','a','chat',0,'completed','[]',?)",
        [now() + 10000],
    )
    .unwrap();
    assert!(ai.request(&guest, "thread?id=a", None).is_ok());
    assert_eq!(
        ai.request(&json!({"id":"h","guest":true}), "thread?id=a", None)
            .unwrap_err()
            .0,
        404
    );
    ai.revoke("g");
    assert_eq!(ai.request(&guest, "thread?id=a", None).unwrap_err().0, 404);
    assert!(ai.inner.lock().unwrap().rpc.is_empty());
}

#[test]
fn shared_codex_roundtrip_and_approval() {
    let tmp = tempfile::Builder::new().tempdir_in("/tmp").unwrap();
    let ai = fixture(tmp.path());
    fs::create_dir(tmp.path().join("app-server-control")).unwrap();
    let sock = std::os::unix::net::UnixListener::bind(
        tmp.path()
            .join("app-server-control/app-server-control.sock"),
    )
    .unwrap();
    let worker = std::thread::spawn(move || {
        let (server, _) = sock.accept().unwrap();
        server
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut ws = tungstenite::accept(server).unwrap();
        loop {
            let Ok(Message::Text(data)) = ws.read() else {
                break;
            };
            let v: Value = serde_json::from_str(&data).unwrap();
            let p = &v["params"];
            let result = match s(&v["method"]) {
                "initialize" => json!({}),
                "initialized" => continue,
                "model/list" => {
                    json!({"data":[{"model":"demo","displayName":"Demo","supportedReasoningEfforts":[{"reasoningEffort":"high"}]}]})
                }
                "thread/start" => {
                    json!({"thread":{"id":"new","cwd":p["cwd"],"canAcceptDirectInput":true}})
                }
                "turn/start" => {
                    assert_eq!(p["input"][0]["text"], "你好");
                    assert_eq!(p["input"][1]["type"], "image");
                    ws.send(Message::text(json!({"method":"item/commandExecution/requestApproval","id":"internal","params":{"threadId":"new","turnId":"turn","command":"echo demo"}}).to_string())).unwrap();
                    json!({"turn":{"id":"turn"}})
                }
                "thread/items/list" => {
                    json!({"data":[{"item":{"id":"hidden","type":"reasoning","text":"private"}},{"item":{"id":"reply","type":"agentMessage","text":"![demo](demo.png)"}}]})
                }
                "thread/queue/list" => json!({"data":[]}),
                "" => {
                    assert_eq!(v["id"], "internal");
                    assert_eq!(v["result"]["decision"], "accept");
                    return;
                }
                method => panic!("unexpected method {method}"),
            };
            ws.send(Message::text(
                json!({"id":v["id"],"result":result}).to_string(),
            ))
            .unwrap();
        }
        panic!("no approval received");
    });
    let body = json!({"cwd":tmp.path(),"text":"你好","files":[{"name":"image.png","data":"data:image/png;base64,iVBORw0KGgo="}],"model":"demo","effort":"high"});
    let v = ai.workspace("send", Some(body));
    assert_eq!(v["status"], 200, "{v}");
    let device = json!({"id":"a","projects":[]});
    let page = ai.request(&device, "thread?id=new", None).unwrap();
    assert_eq!(arr(&page["items"]).len(), 1);
    assert!(page["items"][0]["images"][0]["ref"].is_string());
    let state = ai.request(&device, "state", None).unwrap();
    let prompt = &state["requests"][0];
    assert_eq!(prompt["detail"], "echo demo");
    assert_ne!(prompt["id"], "internal");
    assert!(ai
        .request(
            &device,
            "respond",
            Some(json!({"id":prompt["id"],"approve":true}))
        )
        .is_ok());
    worker.join().unwrap();
    ai.shutdown();
}
#[test]
fn no_approval_for_undisclosed_command_or_out_of_scope_permission() {
    let m = json!({"method":"item/commandExecution/requestApproval","params":{"threadId":"t"}});
    let p = messages::prompt(&m, &Value::Null).unwrap();
    assert!(messages::answer(&p, &m, &json!({"approve":true})).is_err());
    let quota = messages::quota(
        &json!({"rateLimits":{"primary":{"usedPercent":20,"windowDurationMins":300},"account":"private"}}),
    );
    assert_eq!(quota, json!({"windows":[{"remaining":80,"minutes":300}]}));
}
