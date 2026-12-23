use super::*;
use crate::builtins::remotedesk::matching_tunnel;
use serde_json::json;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

// Exercise the real listener, authentication, transport and frame pacing without ever
// opening the user's display or instantiating a system input controller.
fn simulated_workers(_: Bounds, lease: session::InputLease) -> session::Workers {
    let (input, mut events) = mpsc::channel(64);
    let (errors, input_error) = mpsc::channel(1);
    let (request, mut requests) = mpsc::channel(1);
    let (frame_tx, frames) = mpsc::channel(1);
    tokio::spawn(async move {
        let _lease = lease;
        let _keep_open = errors;
        let mut first = true;
        let mut clicked = false;
        loop {
            tokio::select! {
                biased;
                event = events.recv() => match event {
                    Some(input::Input::MouseDown {..}) => clicked = true,
                    Some(_) => {},
                    None => break,
                },
                request = requests.recv() => {
                    let edge = match request {
                        Some(session::CaptureRequest::Frame(edge, _, _)) => edge,
                        Some(session::CaptureRequest::Pause) => {
                            first = true;
                            continue;
                        }
                        None => break,
                    };
                    let (x, y, w, h, color) = if first {
                        (0, 0, 320, 180, [40u8, 67, 110])
                    } else {
                        (64, 32, 64, 32, if clicked { [48u8, 230, 135] } else { [210u8, 120, 76] })
                    };
                    let mut buf = vec![1, 64, 0, 180, 0, x, 0, y];
                    if !first && edge != 1152 && !clicked {
                        // Keep exercising ACK backpressure, even before the first click.
                        buf[7] = 64;
                    }
                    first = false;
                    let image = image::RgbImage::from_pixel(w, h, image::Rgb(color));
                    image::codecs::jpeg::JpegEncoder::new(&mut buf).encode_image(&image).unwrap();
                    if frame_tx.send(Ok(Some(buf))).await.is_err() { break; }
                }
            }
        }
    });
    session::Workers {
        input,
        input_error,
        request,
        frames,
    }
}

async fn test_host() -> Host {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let bounds = Bounds {
        x: 0,
        y: 0,
        width: 1280,
        height: 720,
    };
    Host::serve(
        listener,
        ScreenSource::Fixed(bounds),
        vec!["127.0.0.1".into()],
        simulated_workers,
        None,
        None,
    )
    .unwrap()
}

async fn connect(port: u16, origin: &str) -> Result<Socket, tokio_tungstenite::tungstenite::Error> {
    let mut req = format!("ws://127.0.0.1:{port}/ws").into_client_request()?;
    req.headers_mut().insert("origin", origin.parse().unwrap());
    let tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    tokio_tungstenite::client_async(req, tcp)
        .await
        .map(|(ws, _)| ws)
}

async fn login(host: &Host, payload: serde_json::Value) -> (Socket, serde_json::Value) {
    let mut ws = connect(host.port, &format!("http://127.0.0.1:{}", host.port))
        .await
        .unwrap();
    ws.send(Message::text(payload.to_string())).await.unwrap();
    let data = timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let response = serde_json::from_str(data.to_text().unwrap()).unwrap();
    (ws, response)
}

#[test]
fn filters_direct_addresses_and_mismatched_tunnels() {
    for ip in ["10.1.0.2", "192.168.1.8", "100.100.0.1", "127.0.0.1"] {
        assert!(allowed_peer(ip.parse().unwrap()));
    }
    assert!(!allowed_peer("203.0.113.2".parse().unwrap()));
    let tunnel =
        json!({"public_url":"https://example.org","config":{"addr":"http://localhost:19211"}});
    assert_eq!(matching_tunnel(&tunnel, 19211), Some("https://example.org"));
    assert!(matching_tunnel(&tunnel, 19090).is_none());
    let http = json!({"public_url":"http://example.org","config":{"addr":"127.0.0.1:19211"}});
    assert!(matching_tunnel(&http, 19211).is_none());
}

#[tokio::test]
async fn only_serves_viewer_assets_without_credentials() {
    let host = test_host().await;
    for (path, status, content) in [
        ("/", "200", "远程桌面"),
        ("/viewer.js", "200", "WebSocket"),
        ("/controls.js", "200", "onpointerdown"),
        ("/picker.js", "200", "openPicker"),
        ("/picker.css", "200", "picker-sheet"),
        ("/viewer.css", "200", "#stage"),
        ("/../Cargo.toml", "404", "Not found"),
    ] {
        let mut tcp = TcpStream::connect(("127.0.0.1", host.port)).await.unwrap();
        tcp.write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut response = String::new();
        tcp.read_to_string(&mut response).await.unwrap();
        assert!(response.starts_with(&format!("HTTP/1.1 {status}")));
        assert!(response.contains(content) && response.contains("no-store"));
        assert!(!response.contains(&host.shared.token));
    }
    assert!(connect(host.port, "https://unrelated.example")
        .await
        .is_err());
    assert_eq!(host.status().connections, 0);
    host.stop().await;
}

#[tokio::test]
async fn rejects_guesses_limits_capacity_and_revokes_existing_sessions() {
    let host = test_host().await;
    let token = host.shared.token.clone();
    let pin = host.shared.pin.clone();
    assert_eq!(token.len(), 32);
    assert_eq!(pin.len(), 6);
    let (mut manual, hello) = login(&host, json!({"pin":pin})).await;
    assert_eq!(hello["screen_w"], 1280);
    for _ in 0..5 {
        let (_, reply) = login(&host, json!({"pin":"wrong"})).await;
        assert_eq!(reply["error"], "invalid_pin");
    }
    assert_eq!(
        login(&host, json!({"pin":pin})).await.1["error"],
        "rate_limit"
    );
    assert_eq!(host.status().connections, 1);
    let (_one, welcome) = login(&host, json!({"token":token})).await;
    assert_eq!(welcome["type"], "hello");
    let (_two, _) = login(&host, json!({"token":token})).await;
    assert_eq!(
        login(&host, json!({"token":token})).await.1["error"],
        "busy"
    );
    assert_eq!(host.status().connections, MAX_CONTROLLERS);
    let port = host.port;
    host.stop().await;
    assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    timeout(Duration::from_secs(1), async {
        while let Some(Ok(Message::Binary(_))) = manual.next().await {}
    })
    .await
    .unwrap();
    let host = test_host().await;
    assert_eq!(
        login(&host, json!({"token":token})).await.1["error"],
        "expired"
    );
    host.stop().await;
}

#[tokio::test]
async fn pauses_after_two_frames_but_still_processes_input() {
    let host = test_host().await;
    let (mut ws, _) = login(&host, json!({"token":host.shared.token})).await;
    async fn read(ws: &mut Socket) -> Vec<u8> {
        timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_data()
            .to_vec()
    }
    assert_eq!(read(&mut ws).await[..8], [1, 64, 0, 180, 0, 0, 0, 0]);
    assert_eq!(read(&mut ws).await[7], 64);
    assert!(timeout(Duration::from_millis(120), ws.next())
        .await
        .is_err());
    for data in [
        json!({"type":"mousedown","x":0.5,"y":0.4}),
        json!({"type":"ping","id":42,"stats":true}),
    ] {
        ws.send(Message::text(data.to_string())).await.unwrap();
    }
    let pong: serde_json::Value = serde_json::from_slice(&read(&mut ws).await).unwrap();
    assert_eq!(pong["id"], 42);
    assert_eq!(pong["stats"]["outstanding"], 2);
    assert_eq!(pong["stats"]["window"], 2);
    assert!(pong["stats"]["captureMs"].is_number());
    assert!(pong["stats"]["ackMs"].is_null());
    ws.send(Message::text(r#"{"type":"ack"}"#)).await.unwrap();
    let packet = read(&mut ws).await;
    assert_eq!(packet[7], 32);
    let patch = image::load_from_memory(&packet[8..]).unwrap().to_rgb8();
    assert!(patch.get_pixel(0, 0)[1] > 200);
    host.stop().await;
}

#[tokio::test]
async fn trackpad_pauses_frames_without_blocking_input_and_resumes_with_a_full_image() {
    let host = test_host().await;
    let (mut ws, _) = login(&host, json!({"token":host.shared.token})).await;
    // Leave two frames unacknowledged, as a viewer might during a mode change.
    for _ in 0..2 {
        assert!(matches!(read(&mut ws).await, Message::Binary(_)));
    }
    for event in [
        json!({"type":"display","enabled":false}),
        json!({"type":"mousedown","x":0.2,"y":0.4}),
        json!({"type":"ping","id":9}),
    ] {
        ws.send(Message::text(event.to_string())).await.unwrap();
    }
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&read(&mut ws).await.into_data()).unwrap(),
        json!({"type":"pong","id":9})
    );
    assert!(timeout(Duration::from_millis(120), ws.next())
        .await
        .is_err());
    ws.send(Message::text(r#"{"type":"display","enabled":true}"#))
        .await
        .unwrap();
    let full = read(&mut ws).await.into_data();
    assert_eq!(&full[..8], &[1, 64, 0, 180, 0, 0, 0, 0]);
    let image = image::load_from_memory(&full[8..]).unwrap().to_rgb8();
    assert_eq!(image.dimensions(), (320, 180));
    let delta = read(&mut ws).await.into_data();
    assert_eq!(delta[7], 32);
    assert!(
        image::load_from_memory(&delta[8..])
            .unwrap()
            .to_rgb8()
            .get_pixel(0, 0)[1]
            > 200
    );
    host.stop().await;

    async fn read(ws: &mut Socket) -> Message {
        timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    }
}

#[tokio::test]
#[ignore = "requires Node, Playwright and Chromium"]
async fn browser_loopback() {
    let host = test_host().await;
    let mut child = tokio::process::Command::new("node");
    child
        .arg("../../scripts/test-remotedesk-viewer.mjs")
        .env("TEST_PORT", host.port.to_string())
        .env("TEST_TOKEN", &host.shared.token)
        .env("TEST_PIN", &host.shared.pin)
        .kill_on_drop(true);
    let result = timeout(Duration::from_secs(45), child.status()).await;
    host.stop().await;
    assert!(result.unwrap().unwrap().success());
}

#[tokio::test]
async fn independent_phone_grants_share_one_input_lease() {
    async fn grant(pool: Arc<Semaphore>) -> Host {
        Host::serve(
            TcpListener::bind(("127.0.0.1", 0)).await.unwrap(),
            ScreenSource::Fixed(Bounds {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
            }),
            vec!["127.0.0.1".into()],
            simulated_workers,
            Some((Duration::from_secs(900), pool)),
            None,
        )
        .unwrap()
    }
    let pool = Arc::new(Semaphore::new(1));
    let a = grant(pool.clone()).await;
    let b = grant(pool.clone()).await;
    let first = json!({"token": a.shared.token});
    let second = json!({"token": b.shared.token});
    assert_eq!(login(&b, first.clone()).await.1["error"], "expired");
    let (left, right) = tokio::join!(login(&a, first.clone()), login(&b, second.clone()));
    let (owner, next, credentials, welcome, denied) = if left.1["type"] == "hello" {
        (a, b, second, &left.1, &right.1)
    } else {
        (b, a, first, &right.1, &left.1)
    };
    assert_eq!(welcome["type"], "hello");
    assert_eq!(denied["error"], "busy");
    assert_eq!(pool.available_permits(), 0);
    owner.stop().await;
    timeout(Duration::from_secs(2), async {
        while pool.available_permits() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(login(&next, credentials).await.1["type"], "hello");
    next.stop().await;
}

#[tokio::test]
async fn phone_host_requires_invitation_and_expires_on_stop() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static LOOKUPS: AtomicUsize = AtomicUsize::new(0);
    let host = Host::serve(
        TcpListener::bind(("127.0.0.1", 0)).await.unwrap(),
        ScreenSource::OnLogin(|| {
            LOOKUPS.fetch_add(1, Ordering::SeqCst);
            Ok(Bounds {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
            })
        }),
        vec!["127.0.0.1".into()],
        simulated_workers,
        Some((Duration::from_secs(900), Arc::new(Semaphore::new(1)))),
        None,
    )
    .unwrap();
    let invite = host.invitation();
    assert_ne!(invite["instance"], invite["token"]);
    let (_, denied) = login(&host, json!({"pin":host.shared.pin})).await;
    assert_eq!(denied["error"], "expired");
    assert_eq!(LOOKUPS.load(Ordering::SeqCst), 0);
    let (mut client, ready) = login(&host, json!({"token":invite["token"]})).await;
    assert_eq!(ready["type"], "hello");
    assert_eq!(LOOKUPS.load(Ordering::SeqCst), 1);
    let (_, busy) = login(&host, json!({"token":invite["token"]})).await;
    assert_eq!(busy["error"], "busy");
    for _ in 0..3 {
        drop(client);
        timeout(Duration::from_secs(2), async {
            while host.shared.controllers.available_permits() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let (next, response) = login(&host, json!({"token":invite["token"]})).await;
        assert_eq!(response["type"], "hello");
        client = next;
    }
    host.stop().await;
    timeout(Duration::from_secs(2), async {
        while let Some(Ok(_)) = client.next().await {}
    })
    .await
    .unwrap();
}
