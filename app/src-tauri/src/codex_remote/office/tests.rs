use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest,
    handshake::server::{Request, Response},
    Message,
};
const BINDING: &str = "aaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbb";
fn isolated(root: &std::path::Path) -> Arc<Office> {
    let dir = root.join("test");
    let store = OfficeStore::open(&dir).unwrap();
    let mut data = Data::default();
    data.rows = store.load_devices().unwrap()["devices"]
        .as_array()
        .unwrap()
        .clone();
    Arc::new(Office {
        data: Mutex::new(data),
        url: portal().into(),
        store: Some(store),
        cloud: OnceLock::new(),
        computer: true,
        #[cfg(target_os = "macos")]
        rtc: Default::default(),
        ai: super::super::office_ai::OfficeAi::new(&dir),
    })
}
async fn req(
    o: &Office,
    method: &str,
    path: &str,
    binding: &str,
    cookie: &str,
    body: &str,
) -> String {
    let (server, mut client) = tokio::io::duplex(65536);
    let request=format!("{method} {path} HTTP/1.1\r\nHost: remote.example.org\r\nOrigin: https://remote.example.org\r\nX-DL-Pairing: {binding}\r\nCookie: {cookie}\r\nContent-Type: application/json\r\nX-Codex-Remote: 1\r\nContent-Length: {}\r\n\r\n{body}",body.len());
    client.write_all(request.as_bytes()).await.unwrap();
    o.serve(server, true).await;
    let mut reply = String::new();
    client.read_to_string(&mut reply).await.unwrap();
    reply
}
async fn pair(o: &Office) -> String {
    o.data.lock().unwrap().codes.insert(
        "groupPair".into(),
        json!({"code":"ABCDEFGHIJKL","expiresAt":now()+120000}),
    );
    let reply = req(
        o,
        "POST",
        "/api/pair",
        BINDING,
        "",
        r#"{"code":"ABCD-EFGH-IJKL"}"#,
    )
    .await;
    assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
    assert!(reply.contains("HttpOnly; SameSite=Strict; Secure; Max-Age=604800"));
    reply
        .lines()
        .find_map(|line| line.strip_prefix("Set-Cookie: "))
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned()
}
#[tokio::test]
async fn paired_computer_restarts_with_same_cookie_and_scope() {
    let dir = tempfile::tempdir().unwrap();
    let o = isolated(dir.path());
    let cookie = pair(&o).await;
    let id = o.devices()[0]["id"].clone();
    assert!(o.devices()[0]["hash"].is_null());
    assert!(req(
        &o,
        "POST",
        "/api/pair",
        BINDING,
        "",
        r#"{"code":"ABCDEFGHIJKL"}"#
    )
    .await
    .contains("401 Error"));
    let command = json!({"action":"desktop","enabled":true,"id":id,"port":50123,"token":"t".repeat(32),"instance":"i".repeat(32),"minutes":10080});
    o.update(&command).unwrap();
    drop(o);
    let o = isolated(dir.path());
    assert_eq!(o.devices()[0]["desktopTrusted"], true);
    assert_eq!(o.devices()[0]["desktop"], false);
    let reply = req(&o, "GET", "/api/desktop", BINDING, &cookie, "").await;
    assert!(reply.contains(s(&id)));
    for (scope, path, status) in [
        (BINDING, "/api/state", "403"),
        ("invalid", "/api/desktop", "403"),
        (
            "aaaaaaaaaaaaaaaaaaaaaa.cccccccccccccccccccccc",
            "/api/desktop",
            "401",
        ),
    ] {
        assert!(req(&o, "GET", path, scope, &cookie, "")
            .await
            .starts_with(&format!("HTTP/1.1 {status}")))
    }
    o.revoke(s(&id), true).unwrap();
    assert!(isolated(dir.path()).devices().is_empty());
}
#[tokio::test]
async fn paired_desktop_checks_instance_relays_frames_and_closes_on_revocation() {
    let dir = tempfile::tempdir().unwrap();
    let o = isolated(dir.path());
    let cookie = pair(&o).await;
    let id = o.devices()[0]["id"].clone();
    let host = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cmd = json!({"action":"desktop","enabled":true,"id":id,"port":host.local_addr().unwrap().port(),"token":"t".repeat(32),"instance":"i".repeat(32),"minutes":15});
    o.update(&cmd).unwrap();
    let server = tokio::spawn(async move {
        let (stream, _) = host.accept().await.unwrap();
        let mut ws =
            tokio_tungstenite::accept_hdr_async(stream, |req: &Request, mut res: Response| {
                assert_eq!(req.uri().path(), "/ws");
                res.headers_mut()
                    .insert("X-DevLauncher-Desktop", "i".repeat(32).parse().unwrap());
                Ok(res)
            })
            .await
            .unwrap();
        let login = ws.next().await.unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(login.to_text().unwrap()).unwrap()["token"],
            "t".repeat(32)
        );
        ws.send(Message::binary(vec![42; 20000])).await.unwrap();
        let ping = ws.next().await.unwrap().unwrap();
        assert_eq!(ping.to_text().unwrap(), r#"{"type":"ping"}"#);
        while let Some(Ok(_)) = ws.next().await {}
    });
    let (stream, client) = tokio::io::duplex(65536);
    let service = o.clone();
    let bridge = tokio::spawn(async move {
        service.serve(stream, true).await;
    });
    let mut request = "wss://remote.example.org/desktop/ws"
        .into_client_request()
        .unwrap();
    for (name, val) in [
        ("Origin", portal()),
        ("Cookie", cookie.as_str()),
        ("X-DL-Pairing", BINDING),
    ] {
        request.headers_mut().insert(name, val.parse().unwrap());
    }
    timeout(Duration::from_secs(6), async {
        let (mut ws, _) = tokio_tungstenite::client_async(request, client)
            .await
            .unwrap();
        ws.send(Message::text(
            json!({"token":"t".repeat(32),"chunks":true}).to_string(),
        ))
        .await
        .unwrap();
        assert_eq!(
            ws.next().await.unwrap().unwrap().to_text().unwrap(),
            "frame:20000"
        );
        for n in [16384, 3616] {
            assert_eq!(ws.next().await.unwrap().unwrap().len(), n)
        }
        ws.send(Message::text(r#"{"type":"ping"}"#)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        o.revoke(s(&id), true).unwrap();
        bridge.await.unwrap();
        server.await.unwrap();
    })
    .await
    .unwrap();
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn direct_receipt_reaches_drop_handler_without_closing_personal_channel() {
    use super::rtc::Packet;
    use tokio::sync::mpsc;
    let root = tempfile::tempdir().unwrap();
    let mut office = isolated(root.path());
    Arc::get_mut(&mut office).unwrap().computer = false;
    let device =
        json!({"id":"test","hash":"test","createdAt":now(),"readOnly":false,"projects":[]});
    office.data.lock().unwrap().rows.push(device.clone());
    for scoped in ["", "chat", "files"] {
        let (tx, rx) = mpsc::channel(8);
        let (send, mut output) = mpsc::channel(8);
        let mut d = device.clone();
        d["_rtcScope"] = json!(scoped);
        let service = office.clone();
        let task = tokio::spawn(async move { service.channel(d, false, false, rx, send).await });
        let payload = br#"{"ref":"expired"}"#;
        tx.send(Packet {
            text: true,
            media: false,
            data: json!([1, "drop/received", payload.len()])
                .to_string()
                .into_bytes(),
        })
        .await
        .unwrap();
        let _ = tx
            .send(Packet {
                text: false,
                media: false,
                data: payload.to_vec(),
            })
            .await;
        let first = timeout(Duration::from_secs(3), output.recv())
            .await
            .unwrap();
        if scoped.is_empty() {
            // A stale receipt must produce the normal rejection, not a lost connection.
            let response: Value = serde_json::from_slice(&first.unwrap().data).unwrap();
            assert_eq!(response[1], 409);
            assert!(!output.recv().await.unwrap().text);
            tx.send(Packet {
                text: true,
                media: false,
                data: br#"[2,"ping",0]"#.to_vec(),
            })
            .await
            .unwrap();
            let next: Value = serde_json::from_slice(&output.recv().await.unwrap().data).unwrap();
            assert_eq!(next[1], 200);
        } else {
            assert!(first.is_none())
        }
        drop(tx);
        task.await.unwrap();
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn group_library_requires_separate_persistent_authorization() {
    let dir = tempfile::tempdir().unwrap();
    let mut o = isolated(dir.path());
    Arc::get_mut(&mut o).unwrap().computer = false;
    let cookie = pair(&o).await;
    let id = o.devices()[0]["id"].clone();
    let files = format!("{BINDING}\r\nX-DL-Scope: files");
    let chat = format!("{BINDING}\r\nX-DL-Scope: chat");
    for scope in [&files, &chat] {
        assert!(req(&o, "GET", "/api/state", scope, &cookie, "")
            .await
            .starts_with("HTTP/1.1 403"));
    }
    let grant = json!({"action":"files","id":id,"library":true,"upload":false,"folders":[]});
    o.update(&grant).unwrap();
    drop(o);
    let mut o = isolated(dir.path());
    Arc::get_mut(&mut o).unwrap().computer = false;
    let result = req(&o, "GET", "/api/state", &files, &cookie, "").await;
    assert!(result.starts_with("HTTP/1.1 200"), "{result}");
    let state: Value = serde_json::from_str(result.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(state["identity"], id);
    assert_eq!(state["projects"], json!([]));
    assert_eq!(state["files"]["library"], true);
    for (scope, path) in [
        (&files, "/api/thread"),
        (&files, "/api/desktop"),
        (&chat, "/api/state"),
    ] {
        assert!(req(&o, "GET", path, scope, &cookie, "")
            .await
            .starts_with("HTTP/1.1 403"));
    }
    o.update(&json!({"action":"codex","id":id,"enabled":true}))
        .unwrap();
    assert!(req(&o, "GET", "/api/files", &chat, &cookie, "")
        .await
        .starts_with("HTTP/1.1 403"));
    o.update(&json!({"action":"files","id":id,"library":false,"upload":false,"folders":[]}))
        .unwrap();
    assert!(req(&o, "GET", "/api/state", &files, &cookie, "")
        .await
        .starts_with("HTTP/1.1 403"));
    assert_eq!(isolated(dir.path()).devices()[0]["groupCodex"], true);
    o.update(&json!({"action":"codex","id":id,"enabled":false}))
        .unwrap();
    assert!(req(&o, "GET", "/api/state", &chat, &cookie, "")
        .await
        .starts_with("HTTP/1.1 403"));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn delegated_pair_starts_one_short_grant_and_leaves_other_codes_alone() {
    let dir = tempfile::tempdir().unwrap();
    let mut office = isolated(dir.path());
    let o = Arc::get_mut(&mut office).unwrap();
    o.computer = false;
    o.store = None;
    let (c, request, phone) = cloud::approved_pair().await;
    o.cloud.set(c).ok().unwrap();
    o.data.lock().unwrap().rows.push(phone);
    o.data.lock().unwrap().codes.insert(
        "groupPair".into(),
        json!({"code":"ORIGINALCODE","expiresAt":now()+120000}),
    );
    let binding = format!("{}.{}", s(&request["target"]), s(&request["source"]));
    let rid = s(&request["id"]);
    let body = json!({"code":request["code"]});
    assert!(o.redeem(&body, "", &binding, "").is_err());
    let (reply, cookie) = o.redeem(&body, "", &binding, rid).unwrap();
    assert!(cookie.is_some());
    assert_eq!(reply["phoneApproved"], true);
    assert!(o.redeem(&body, "", &binding, rid).is_err());
    assert_eq!(
        o.data.lock().unwrap().codes["groupPair"]["code"],
        "ORIGINALCODE"
    );
    let id = reply["identity"].clone();
    let claim = o
        .command(json!({"action":"desktopApproval"}))
        .await
        .unwrap();
    assert_eq!(claim["claim"], json!({"id":id,"request":rid}));
    let mut grant = json!({"action":"desktop","id":id,"token":"y".repeat(32),"instance":"x".repeat(32),"port":33333,"enabled":true,"minutes":10080,"phoneApproval":rid});
    assert!(o.update(&grant).is_err());
    grant["minutes"] = json!(15);
    o.update(&grant).unwrap();
    let d = &o.devices()[1];
    assert_eq!(d["desktop"], true);
    assert_eq!(d["desktopOnly"], true);
    assert!(d["desktopTrusted"].is_null() && d["files"].is_null() && d["groupCodex"].is_null());
    assert!(d["desktopUntil"].as_u64().unwrap() <= now() + 900000);
    o.update(&json!({"action":"desktop","id":id,"enabled":false}))
        .unwrap();
    assert!(o.update(&grant).is_err());
    assert_eq!(o.devices()[1]["desktop"], false);
}

#[tokio::test]
async fn personal_qr_does_not_create_or_replace_a_scoped_pairing() {
    let dir = tempfile::tempdir().unwrap();
    let mut office = isolated(dir.path());
    Arc::get_mut(&mut office).unwrap().computer = false;
    let cookie = pair(&office).await;
    let id = office.devices()[0]["id"].clone();
    office.data.lock().unwrap().codes.insert(
        "pair".into(),
        json!({"code":"ABCD2345EFGH","readOnly":false,"projects":[],"expiresAt":now()+120000}),
    );
    let body = json!({"code":"ABCD2345EFGH"});
    for previous in ["", cookie.as_str()] {
        let result = req(
            &office,
            "POST",
            "/api/pair",
            BINDING,
            previous,
            &body.to_string(),
        )
        .await;
        assert!(result.starts_with("HTTP/1.1 403"));
    }
    assert_eq!(office.devices().len(), 1);
    // Legacy group-bound rows retain desktop pairing but must not gain the
    // newly available file and chat scopes through a missing marker.
    office.data.lock().unwrap().rows[0]
        .as_object_mut()
        .unwrap()
        .remove("desktopOnly");
    assert!(req(&office, "GET", "/api/desktop", BINDING, &cookie, "")
        .await
        .contains(s(&id)));
    assert!(req(&office, "GET", "/api/state", BINDING, &cookie, "")
        .await
        .starts_with("HTTP/1.1 403"));
    assert!(office.redeem(&body, "", "", "").unwrap().1.is_some());
    assert_eq!(office.devices().len(), 2);
}
