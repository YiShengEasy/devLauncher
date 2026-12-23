//! Exercise the actual phone protocol using loopback sockets and isolated state.
//! No access to a user's FileHub database, inbox, installed tools or AI accounts.
use super::*;
use std::io::Read;
use std::net::TcpStream;

fn options(mode: Mode) -> Options {
    let socket = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    Options {
        native: true,
        login: false,
        port: socket.local_addr().unwrap().port(),
        mode,
        origin: "https://remote.example.test".into(),
        ip: String::new(),
        cert: String::new(),
        key: String::new(),
        codex: "/nonexistent/test-codex".into(),
        frpc: "/nonexistent/test-frpc".into(),
        frpc_config: String::new(),
    }
}

fn connect(port: u16) -> TcpStream {
    let socket = TcpStream::connect(("127.0.0.1", port)).unwrap();
    let timeout = Some(Duration::from_secs(5));
    socket.set_read_timeout(timeout).unwrap();
    socket.set_write_timeout(timeout).unwrap();
    socket
}

fn request(
    server: &Server,
    path: &str,
    token: &str,
    body: Value,
    origin: &str,
    status: u16,
) -> Value {
    let mut stream = connect(server.options.port);
    let host = server.shared.url.split_once("://").unwrap().1;
    let (method, data) = if body.is_null() {
        ("GET", String::new())
    } else {
        ("POST", body.to_string())
    };
    let auth = if token.is_empty() {
        String::new()
    } else {
        format!("Authorization: Bearer {token}\r\n")
    };
    let source = if origin.is_empty() {
        String::new()
    } else {
        format!("Origin: {origin}\r\n")
    };
    write!(stream,"{method} {path} HTTP/1.1\r\nHost: {host}\r\n{source}{auth}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",data.len()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let (head, result) = response.split_once("\r\n\r\n").unwrap();
    assert!(
        head.starts_with(&format!("HTTP/1.1 {status} ")),
        "{method} {path} returned {head}"
    );
    serde_json::from_str(result).unwrap()
}

fn pair(server: &mut Server) -> (String, String) {
    pair_with_access(server, true)
}
fn pair_with_access(server: &mut Server, read_only: bool) -> (String, String) {
    let before = now();
    let info = server
        .control(json!({"action":"pair","projects":[],"readOnly":read_only}))
        .unwrap();
    let pair = &info["state"]["pair"];
    let issued = pair["expiresAt"].as_u64().unwrap() - 604_800_000;
    assert!((before..=now()).contains(&issued));
    assert!(pair["url"]
        .as_str()
        .unwrap()
        .starts_with(&format!("{}/#pair=", server.shared.url)));
    let data = json!({"code":pair["code"]});
    let origin = &server.shared.url;
    for invalid in ["https://other.example.test", ""] {
        request(server, "/pair", "", data.clone(), invalid, 403);
    }
    let result = request(server, "/pair", "", data.clone(), origin, 200);
    let token = result["token"].as_str().unwrap().to_owned();
    request(server, "/pair", "", data, origin, 403);
    let info = server.control(json!({"action":"status"})).unwrap();
    assert!(info["state"]["pair"].is_null());
    let id = info["state"]["devices"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    (token, id)
}

#[test]
fn preview_requires_pairing_and_explicit_per_feature_grants() {
    let dir = tempfile::Builder::new()
        .prefix("native-share-")
        .tempdir()
        .unwrap();
    let folder = dir.path().canonicalize().unwrap();
    let mut server = Server::launch(options(Mode::Preview), None).unwrap();
    let port = server.options.port;
    let origin = server.shared.url.clone();
    request(&server, "/status", "", Value::Null, &origin, 401);
    let (token, id) = pair(&mut server);
    let status = || request(&server, "/status", &token, Value::Null, &origin, 200);
    let access = status();
    for key in ["library", "folders", "upload", "codex", "workbuddy"] {
        assert_eq!(access[key], false);
    }
    assert_eq!(access["readOnly"], true);
    let revision = access["fileRevision"].as_str().unwrap();
    assert_eq!(status()["fileRevision"], revision);
    request(&server, "/files", &token, json!({}), &origin, 403);
    request(
        &server,
        "/status",
        &token,
        Value::Null,
        "https://other.example.test",
        403,
    );
    assert!(server
        .control(json!({"action":"files","id":id,"library":false,"folders":[folder],"upload":true}))
        .is_err());
    server
        .control(
            json!({"action":"files","id":id,"library":false,"folders":[folder],"upload":false}),
        )
        .unwrap();
    let access = request(&server, "/status", &token, Value::Null, &origin, 200);
    assert_eq!(access["folders"], true);
    assert_ne!(access["fileRevision"], revision);
    assert_eq!(access["upload"], false);
    assert!(!access.to_string().contains(folder.to_str().unwrap()));
    request(
        &server,
        "/upload?name=sample.txt",
        &token,
        json!({}),
        &origin,
        403,
    );
    for provider in ["codex", "workbuddy"] {
        request(
            &server,
            "/ai/list",
            &token,
            json!({"provider":provider}),
            &origin,
            403,
        );
    }
    server
        .control(json!({"action":"codex","id":id,"enabled":true}))
        .unwrap();
    let access = request(&server, "/status", &token, Value::Null, &origin, 200);
    assert_eq!(access["codex"], true);
    assert_eq!(access["workbuddy"], false);
    request(
        &server,
        "/ai/list",
        &token,
        json!({"provider":"workbuddy"}),
        &origin,
        403,
    );
    for path in ["/ai/create", "/ai/send", "/ai/approve", "/ai/stop"] {
        request(
            &server,
            path,
            &token,
            json!({"provider":"codex"}),
            &origin,
            403,
        );
    }
    server.control(json!({"action":"revoke","id":id})).unwrap();
    request(&server, "/status", &token, Value::Null, &origin, 401);
    drop(server);
    assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
}

#[test]
fn public_origin_without_managed_frpc_keeps_grants_and_revocation_after_restart() {
    let temp = tempfile::tempdir().unwrap();
    let store = temp.path().join("devices.json");
    let launch = || Server::launch(options(Mode::Public), Some(store.clone())).unwrap();
    let mut server = launch();
    assert!(server.proxy.is_none());
    let origin = server.shared.url.clone();
    assert_eq!(origin, "https://remote.example.test");
    let (token, id) = pair(&mut server);
    server
        .control(json!({"action":"workbuddy","id":id,"enabled":true}))
        .unwrap();
    drop(server);
    assert!(!fs::read_to_string(&store).unwrap().contains(&token));
    let mut server = launch();
    let status = request(&server, "/status", &token, Value::Null, &origin, 200);
    assert_eq!(status["workbuddy"], true);
    assert_eq!(status["codex"], false);
    request(
        &server,
        "/ai/list",
        &token,
        json!({"provider":"codex"}),
        &origin,
        403,
    );
    server.control(json!({"action":"revoke","id":id})).unwrap();
    drop(server);
    request(&launch(), "/status", &token, Value::Null, &origin, 401);
}

#[test]
fn lan_tls_serves_phone_page_with_generated_root_on_loopback() {
    use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};
    // Use a private IP in the TLS identity but never listen on a real LAN interface.
    let ip = "192.168.20.1";
    let temp = tempfile::tempdir().unwrap();
    let issued = lan::generate(temp.path(), ip).unwrap();
    let tls = http::tls(
        issued["cert"].as_str().unwrap(),
        issued["key"].as_str().unwrap(),
    )
    .unwrap();
    let mut roots = RootCertStore::empty();
    roots
        .add(
            fs::read(
                temp.path()
                    .join("public")
                    .join(issued["name"].as_str().unwrap()),
            )
            .unwrap()
            .into(),
        )
        .unwrap();
    let cfg =
        ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
    let client = ClientConnection::new(Arc::new(cfg), ip.try_into().unwrap()).unwrap();
    let socket = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    socket.set_nonblocking(true).unwrap();
    let port = socket.local_addr().unwrap().port();
    let shared = Arc::new(Shared {
        state: Mutex::new(State::default()),
        url: format!("https://{ip}:{port}"),
        codex: String::new(),
        stop: AtomicBool::new(false),
    });
    let bg = shared.clone();
    let listener = http::listen(socket, Some(tls), bg).unwrap();
    let _guard = Server {
        shared,
        options: options(Mode::Lan),
        listener: Some(listener),
        proxy: None,
    };
    let mut stream = StreamOwned::new(client, connect(port));
    write!(
        stream,
        "GET / HTTP/1.1\r\nHost: {ip}:{port}\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    stream.flush().unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let (head, page) = response.split_once("\r\n\r\n").unwrap();
    assert!(head.starts_with("HTTP/1.1 200 OK"));
    assert_eq!(page, include_str!("mobile.html"));
}

// Run this flow in a child, so the test cannot mutate another test's HOME or
// touch a real inbox. No path to a runtime, shell, CLI or tunnel is provided.
#[test]
fn clean_mac_round_trip() {
    const CHILD: &str = "DEVLAUNCHER_TEST_PHONE_HOME";
    if std::env::var_os(CHILD).is_none() {
        let temp = tempfile::Builder::new()
            .prefix("phone-home-")
            .tempdir()
            .unwrap();
        let home = temp.path().canonicalize().unwrap();
        fs::create_dir(home.join("Downloads")).unwrap();
        let result = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "codex_remote::native::tests::clean_mac_round_trip",
                "--nocapture",
            ])
            .env_clear()
            .env("HOME", &home)
            .env(CHILD, &home)
            .env("PATH", "/nonexistent")
            .output()
            .unwrap();
        assert!(
            result.status.success() && String::from_utf8_lossy(&result.stdout).contains("1 passed"),
            "{result:?}"
        );
        return;
    }
    let home = PathBuf::from(std::env::var_os(CHILD).unwrap());
    assert_eq!(std::env::var_os("HOME").unwrap(), home.as_os_str());
    let mut server = Server::launch(options(Mode::Preview), None).unwrap();
    let (token, id) = pair_with_access(&mut server, false);
    let url = server.shared.url.clone();
    server
        .control(json!({"action":"files","id":id,"library":false,"folders":[],"upload":true}))
        .unwrap();
    let payload = json!({"test":"测试".repeat(65536)});
    let uploaded = request(
        &server,
        "/upload?name=roundtrip.txt",
        &token,
        payload.clone(),
        &url,
        200,
    );
    assert_eq!(uploaded["size"], payload.to_string().len());
    let roots = request(&server, "/files", &token, json!({}), &url, 200);
    let files = request(
        &server,
        "/files",
        &token,
        json!({"folder":roots["items"][0]["id"]}),
        &url,
        200,
    );
    let item = &files["items"][0];
    assert_eq!(item["name"], "roundtrip.txt");
    let download = format!("/download?id={}", item["id"].as_str().unwrap());
    assert_eq!(
        request(&server, &download, &token, Value::Null, &url, 200),
        payload
    );
    request(
        &server,
        "/upload?name=roundtrip.txt",
        &token,
        json!(false),
        &url,
        403,
    );
    assert_eq!(
        fs::read(home.join("Downloads/DevLauncher 收件夹/roundtrip.txt")).unwrap(),
        payload.to_string().as_bytes()
    );
    server
        .control(json!({"action":"files","id":id,"library":false,"folders":[],"upload":false}))
        .unwrap();
    request(&server, &download, &token, Value::Null, &url, 403);
}

#[test]
fn managed_tunnel_recovers_without_desktop_polling_and_stops_cleanly() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("fake-frpc");
    let cfg = dir.path().join("demo.toml");
    fs::write(&cfg, "").unwrap();
    // This local test child fails once, then stays alive until service shutdown.
    fs::write(
        &bin,
        r#"#!/bin/sh
if [ ! -f first ]; then
  echo first > first
  exit 1
fi
echo $$ > restarted
exec /bin/sleep 15
"#,
    )
    .unwrap();
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
    let mut o = options(Mode::Public);
    o.frpc = bin.to_str().unwrap().into();
    o.frpc_config = cfg.to_str().unwrap().into();
    let mut server = Server::launch(o, None).unwrap();
    let pid_file = dir.path().join("restarted");
    for _ in 0..100 {
        if pid_file.exists() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let snapshot = server.control(json!({"action":"status"})).unwrap();
    assert_eq!(
        snapshot["state"]["frp"],
        json!({"state":"running","attempt":1})
    );
    let pid = fs::read_to_string(pid_file)
        .unwrap()
        .trim()
        .parse::<i32>()
        .unwrap();
    drop(server);
    // Signal zero only checks existence. Drop must have reaped the process.
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
}

#[test]
fn desktop_requires_per_device_temporary_local_consent() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("devices.json");
    let mut server = Server::launch(options(Mode::Preview), Some(path.clone())).unwrap();
    let origin = server.shared.url.clone();
    let (auth, id) = pair_with_access(&mut server, false);
    let (viewer, _) = pair(&mut server);
    let viewer_id = server.shared.device(&digest(&viewer)).unwrap().id;
    let secret = "a".repeat(32);
    let mut msg = json!({"action":"desktop","id":viewer_id,"enabled":true,"port":18888,"token":secret,"instance":"b".repeat(32)});
    assert!(server.control(msg.clone()).is_err());
    request(&server, "/desktop", &auth, json!({}), &origin, 403);
    msg["id"] = json!(id);
    let state = server.control(msg.clone()).unwrap();
    assert_eq!(state["state"]["desktopSupported"], true);
    assert_eq!(state["state"]["devices"][0]["desktop"], true);
    assert_eq!(state["state"]["devices"][1]["desktop"], false);
    assert!(!state.to_string().contains(&secret));
    assert!(!fs::read_to_string(path).unwrap().contains(&secret));
    assert_eq!(
        request(&server, "/status", &auth, Value::Null, &origin, 200)["desktop"],
        true
    );
    assert_eq!(
        request(&server, "/desktop", &auth, json!({}), &origin, 200)["token"],
        secret
    );
    request(&server, "/desktop", &viewer, json!({}), &origin, 403);
    request(&server, "/desktop", &auth, json!({}), "", 403);
    server
        .control(json!({"action":"desktop","id":id,"enabled":false}))
        .unwrap();
    request(&server, "/desktop", &auth, json!({}), &origin, 403);
    server.control(msg).unwrap();
    server.control(json!({"action":"revoke","id":id})).unwrap();
    assert!(server.shared.state.lock().unwrap().desktop.is_none());
}

#[test]
fn desktop_relay_validates_host_and_disconnects_on_revocation() {
    use tokio_tungstenite::tungstenite::{
        self as ws,
        client::IntoClientRequest,
        handshake::server::{Request, Response},
        Message,
    };
    let mut server = Server::launch(options(Mode::Preview), None).unwrap();
    let (_, id) = pair_with_access(&mut server, false);
    let origin = server.shared.url.clone();
    let secret = "a".repeat(32);
    let instance = "b".repeat(32);
    let port = server.options.port;
    let browser = |origin: &str| {
        let mut req = format!("ws://127.0.0.1:{port}/desktop/ws")
            .into_client_request()
            .unwrap();
        req.headers_mut().insert("Origin", origin.parse().unwrap());
        req.headers_mut()
            .insert("Cookie", "private=1".parse().unwrap());
        ws::client(req, connect(port))
    };
    assert!(browser(&origin).is_err());
    for valid in [false, true] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let upstream = listener.local_addr().unwrap().port();
        server.control(json!({"action":"desktop","id":id,"enabled":true,"port":upstream,"token":secret,"instance":instance})).unwrap();
        assert!(browser("https://other.example.test").is_err());
        let (mut phone, _) = browser(&origin).unwrap();
        phone
            .send(Message::text(json!({"token":secret}).to_string()))
            .unwrap();
        listener.set_nonblocking(true).unwrap();
        let begin = std::time::Instant::now();
        let stream = loop {
            if let Ok((stream, _)) = listener.accept() {
                break stream;
            }
            assert!(begin.elapsed() < Duration::from_secs(3));
            std::thread::sleep(Duration::from_millis(5));
        };
        stream.set_nonblocking(false).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut host = ws::accept_hdr(stream, |req: &Request, mut res: Response| {
            assert_eq!(req.uri().path(), "/ws");
            assert_eq!(
                req.headers()["origin"],
                format!("http://127.0.0.1:{upstream}")
            );
            assert!(!req.headers().contains_key("cookie"));
            if valid {
                res.headers_mut()
                    .insert("X-DevLauncher-Desktop", instance.parse().unwrap());
            }
            Ok(res)
        })
        .unwrap();
        if !valid {
            assert!(host.read().is_err());
            continue;
        }
        assert_eq!(
            host.read().unwrap(),
            Message::text(json!({"token":secret}).to_string())
        );
        host.send(Message::binary(vec![1, 2, 3])).unwrap();
        assert_eq!(phone.read().unwrap(), Message::binary(vec![1, 2, 3]));
        phone.send(Message::text("sample")).unwrap();
        assert_eq!(host.read().unwrap(), Message::text("sample"));
        server.control(json!({"action":"revoke","id":id})).unwrap();
        assert!(host.read().is_err());
        assert!(phone.read().is_err());
    }
}
