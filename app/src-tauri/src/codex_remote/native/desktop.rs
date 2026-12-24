//! Short-lived Mac-approved desktop sessions. Never serialized with paired devices.
use super::*;
use std::{
    io::{self, Read},
    net::{Ipv4Addr, TcpStream},
    os::fd::AsRawFd,
    sync::atomic::AtomicUsize,
    time::Instant,
};
use tokio_tungstenite::tungstenite::{
    self as ws,
    client::IntoClientRequest,
    handshake::{
        machine::TryParse,
        server::{create_response, write_response, Request},
    },
    protocol::{Message, Role, WebSocketConfig},
    WebSocket,
};

pub(super) struct Grant {
    connections: AtomicUsize,
    owner: String,
    port: u16,
    token: String,
    instance: String,
    started: Instant,
    ttl: Duration,
    expires_at: SystemTime,
}
const DENIED: &str = "请在 Mac 上授权远程桌面";

// Each authenticated socket owns its marker, including during reconnect overlap.
struct Connected<'a>(&'a AtomicUsize);

impl Drop for Connected<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

impl Grant {
    fn observe_hello(&self, message: &Message) -> Option<Connected<'_>> {
        let Message::Text(text) = message else {
            return None;
        };
        if !serde_json::from_str::<Value>(text).is_ok_and(|v| v["type"] == "hello") {
            return None;
        }
        self.connections.fetch_add(1, Ordering::Relaxed);
        Some(Connected(&self.connections))
    }
}

impl State {
    pub(super) fn desktop_connected(&self, d: &Device) -> bool {
        self.desktop_for(d)
            && self
                .desktop
                .as_ref()
                .is_some_and(|g| g.connections.load(Ordering::Relaxed) > 0)
    }
    pub(super) fn clear_desktop(&mut self, id: &str) {
        if self.desktop.as_ref().is_some_and(|g| g.owner == id) {
            self.desktop = None
        }
    }
    pub(super) fn set_desktop(&mut self, msg: &Value, listen_port: u16) -> Result<()> {
        let id = msg["id"].as_str().ok_or(DENIED)?;
        if !msg["enabled"].as_bool().ok_or(DENIED)? {
            self.clear_desktop(id);
            return Ok(());
        }
        let device = self
            .devices
            .iter()
            .find(|d| d.id == id && !d.read_only && d.valid())
            .ok_or(DENIED)?;
        let port = msg["port"]
            .as_u64()
            .and_then(|v| u16::try_from(v).ok())
            .filter(|&p| p != 0 && p != listen_port)
            .ok_or(DENIED)?;
        let field = |name: &str| {
            msg[name]
                .as_str()
                .filter(|v| {
                    v.len() == 32
                        && v.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                })
                .ok_or(DENIED)
        };
        let token = field("token")?.to_owned();
        let instance = field("instance")?.to_owned();
        if instance == token {
            return Err(DENIED.into());
        }
        let minutes = match msg.get("minutes") {
            None => 15,
            Some(value) => value.as_u64().ok_or(DENIED)?,
        };
        let duration = if minutes == super::super::PAIRED_MINUTES {
            Duration::from_millis(PERSONAL_PAIRING_MS)
        } else {
            super::super::desktop_duration(minutes).ok_or(DENIED)?
        };
        let now = SystemTime::now();
        let pairing_end = UNIX_EPOCH + Duration::from_millis(device.expires_at());
        let expires_at = (now + duration).min(pairing_end);
        self.desktop = Some(Arc::new(Grant {
            ttl: expires_at.duration_since(now).map_err(|_| DENIED)?,
            port,
            connections: AtomicUsize::new(0),
            owner: id.into(),
            token,
            instance,
            started: Instant::now(),
            // Count sleep on platforms where the monotonic clock may pause.
            expires_at,
        }));
        Ok(())
    }
    pub(super) fn desktop_for(&self, d: &Device) -> bool {
        !d.read_only
            && d.valid()
            && self.desktop.as_ref().is_some_and(|g| {
                g.owner == d.id && g.started.elapsed() < g.ttl && SystemTime::now() < g.expires_at
            })
    }
    pub(super) fn desktop_until(&self, d: &Device) -> Option<u64> {
        if !self.desktop_for(d) {
            return None;
        }
        let until = self
            .desktop
            .as_ref()?
            .expires_at
            .duration_since(UNIX_EPOCH)
            .ok()?;
        Some((until.as_millis() as u64).min(d.expires_at()))
    }
    pub(super) fn desktop_invite(&self, d: &Device) -> Result<Value> {
        if !self.desktop_for(d) {
            return Err(DENIED.into());
        }
        Ok(json!({"token":self.desktop.as_ref().ok_or(DENIED)?.token}))
    }
}

pub(super) fn asset(path: &str) -> Option<(&'static str, &'static [u8])> {
    macro_rules! viewer {
        ($file:literal) => {
            include_bytes!(concat!(
                "../../../../src/builtins/remotedesk/viewer/",
                $file
            ))
        };
    }
    Some(match path {
        "/desktop/" => ("text/html", viewer!("index.html")),
        "/desktop/viewer.css" => ("text/css", viewer!("viewer.css")),
        "/desktop/picker.css" => ("text/css", viewer!("picker.css")),
        "/desktop/picker.js" => ("text/javascript", viewer!("picker.js")),
        "/desktop/viewer.js" => ("text/javascript", viewer!("viewer.js")),
        "/desktop/controls.js" => ("text/javascript", viewer!("controls.js")),
        "/desktop/gestures.js" => ("text/javascript", viewer!("gestures.js")),
        "/desktop/tools.js" => ("text/javascript", viewer!("tools.js")),
        "/desktop/tools.css" => ("text/css", viewer!("tools.css")),
        "/desktop/pointer.css" => ("text/css", viewer!("pointer.css")),
        _ => return None,
    })
}
pub(super) trait Wire: Read + Write {
    fn tcp(&self) -> &TcpStream;
}
impl Wire for TcpStream {
    fn tcp(&self) -> &TcpStream {
        self
    }
}
impl Wire for rustls::StreamOwned<rustls::ServerConnection, TcpStream> {
    fn tcp(&self) -> &TcpStream {
        &self.sock
    }
}

fn current(s: &Shared, g: &Arc<Grant>) -> bool {
    let state = s.state.lock().unwrap();
    !s.stop.load(Ordering::Acquire)
        && state
            .desktop
            .as_ref()
            .is_some_and(|now| Arc::ptr_eq(now, g))
        && state.devices.iter().any(|d| state.desktop_for(d))
}
pub(super) fn upgrade(stream: &mut impl Wire, s: &Shared, buf: &[u8]) -> io::Result<()> {
    let grant = s.state.lock().unwrap().desktop.clone();
    let Some(g) = grant.filter(|g| current(s, g)) else {
        return stream.write_all(
            b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
    };
    let Some((used, request)) = Request::try_parse(buf).ok().flatten() else {
        return Ok(());
    };
    let Ok(response) = create_response(&request) else {
        return Ok(());
    };
    let mut out = vec![];
    if write_response(&mut out, &response).is_err() {
        return Ok(());
    }
    let timeout = Some(Duration::from_secs(3));
    stream.tcp().set_read_timeout(timeout)?;
    stream.tcp().set_write_timeout(timeout)?;
    stream.tcp().set_nodelay(true)?;
    stream.write_all(&out)?;
    stream.flush()?;
    let cfg = WebSocketConfig::default()
        .write_buffer_size(0)
        .max_frame_size(Some(16384))
        .max_message_size(Some(16384));
    let mut phone =
        WebSocket::from_partially_read(stream, buf[used..].to_vec(), Role::Server, Some(cfg));
    let Ok(Message::Text(login)) = phone.read() else {
        return Ok(());
    };
    if !serde_json::from_str::<Value>(&login).is_ok_and(|value| value["token"] == g.token)
        || !current(s, &g)
    {
        return Ok(());
    }

    // Generate a fresh handshake. Never pass through browser headers or contact
    // a loopback listener before the phone has presented its desktop grant.
    let host = format!("127.0.0.1:{}", g.port);
    let mut req = format!("ws://{host}/ws").into_client_request().unwrap();
    req.headers_mut()
        .insert("Origin", format!("http://{host}").parse().unwrap());
    let local = TcpStream::connect_timeout(
        &(Ipv4Addr::LOCALHOST, g.port).into(),
        Duration::from_secs(1),
    )?;
    local.set_read_timeout(timeout)?;
    local.set_write_timeout(timeout)?;
    local.set_nodelay(true)?;
    let Ok((mut desktop, response)) = ws::client(req, local) else {
        return Ok(());
    };
    if response
        .headers()
        .get("X-DevLauncher-Desktop")
        .map(|v| v.as_bytes())
        != Some(g.instance.as_bytes())
        || !current(s, &g)
    {
        return Ok(());
    }
    if desktop
        .send(Message::text(json!({"token":g.token}).to_string()))
        .is_err()
    {
        return Ok(());
    }
    let a = phone.get_ref().tcp();
    let b = desktop.get_ref();
    a.set_nonblocking(true)?;
    b.set_nonblocking(true)?;
    let mut fds = [a.as_raw_fd(), b.as_raw_fd()].map(|fd| libc::pollfd {
        fd,
        events: 0,
        revents: 0,
    });
    let mut pending = [false; 2];
    // The viewer sends a heartbeat every three seconds even in trackpad mode.
    let mut last_input = Instant::now();
    let mut connection = None;
    while current(s, &g) && last_input.elapsed() < Duration::from_secs(9) {
        let Ok(input) = forward(&mut phone, &mut desktop, &mut pending[1], |_| {}) else {
            break;
        };
        let Ok(frame) = forward(&mut desktop, &mut phone, &mut pending[0], |message| {
            if connection.is_none() {
                connection = g.observe_hello(message);
            }
        }) else {
            break;
        };
        if input {
            last_input = Instant::now();
        }
        if input || frame {
            continue;
        }
        // Drain decoded TLS and WebSocket records before waiting on the sockets.
        // Idle sessions recheck the grant every 100 ms, including under backpressure.
        for i in 0..2 {
            fds[i].events = if pending[i] {
                libc::POLLOUT
            } else if pending[1 - i] {
                0
            } else {
                libc::POLLIN
            };
        }
        if unsafe { libc::poll(fds.as_mut_ptr(), 2, 100) } < 0
            || fds
                .iter()
                .any(|fd| fd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0)
        {
            break;
        }
    }
    Ok(())
}
fn forward<A: Read + Write, B: Read + Write>(
    src: &mut WebSocket<A>,
    dst: &mut WebSocket<B>,
    pending: &mut bool,
    observe: impl FnOnce(&Message),
) -> ws::Result<bool> {
    let result = if *pending {
        dst.flush()
    } else {
        match src.read() {
            Ok(m @ (Message::Text(_) | Message::Binary(_))) => {
                observe(&m);
                dst.send(m)
            }
            Ok(Message::Close(_)) => return Err(ws::Error::ConnectionClosed),
            Ok(_) => return Ok(true),
            Err(ws::Error::Io(e)) if e.kind() == io::ErrorKind::WouldBlock => return Ok(false),
            Err(e) => return Err(e),
        }
    };
    match result {
        Ok(()) => {
            *pending = false;
            Ok(true)
        }
        Err(ws::Error::Io(e)) if e.kind() == io::ErrorKind::WouldBlock => {
            *pending = true;
            Ok(false)
        }
        Err(e) => Err(e),
    }
}

#[test]
fn desktop_duration_is_temporary_and_bound_to_device() {
    let mut state = State::default();
    let device = Device {
        id: "phone".into(),
        hash: String::new(),
        created_at: now(),
        read_only: false,
        files: Value::Null,
        codex: false,
        workbuddy: false,
    };
    state.devices.push(device.clone());
    let mut msg = json!({"enabled":true, "id":"phone", "port":18888,
       "token":"a".repeat(32), "instance":"b".repeat(32)});
    for minutes in [15, 60, 240] {
        if minutes != 15 {
            msg["minutes"] = json!(minutes);
        }
        let start = now();
        state.set_desktop(&msg, 18889).unwrap();
        let until = state.desktop_until(&device).unwrap();
        let ttl = minutes * 60_000_u64;
        assert!((start + ttl..=now() + ttl).contains(&until));
        let mut other = device.clone();
        other.id = "other".into();
        assert_eq!(state.desktop_until(&other), None);
        let grant = state.desktop.as_ref().unwrap();
        assert!(!state.desktop_connected(&device));
        assert!(grant
            .observe_hello(&Message::text(r#"{"error":"busy"}"#))
            .is_none());
        let connected = grant
            .observe_hello(&Message::text(r#"{"type":"hello"}"#))
            .unwrap();
        assert!(state.desktop_connected(&device));
        assert!(!state.desktop_connected(&other));
        drop(connected);
        assert!(!state.desktop_connected(&device));
        let grant = Arc::get_mut(state.desktop.as_mut().unwrap()).unwrap();
        grant.expires_at = UNIX_EPOCH;
        assert_eq!(state.desktop_until(&device), None);
    }
    // The trusted shortcut must not restart the seven-day pairing clock.
    state.devices[0].created_at -= 2 * 86_400_000;
    msg["minutes"] = json!(10080);
    state.set_desktop(&msg, 18889).unwrap();
    let paired = &state.devices[0];
    assert_eq!(state.desktop_until(paired), Some(paired.expires_at()));
    state.clear_desktop("phone");
    assert!(!state.desktop_for(&state.devices[0]));
    for invalid in [json!(0), json!(241), json!(10081), json!("60"), Value::Null] {
        msg["minutes"] = invalid;
        assert!(state.set_desktop(&msg, 18889).is_err());
        assert!(state.desktop.is_none());
    }
    msg["minutes"] = json!(10080);
    state.devices[0].read_only = true;
    assert!(state.set_desktop(&msg, 18889).is_err());
    state.devices[0].read_only = false;
    state.devices[0].created_at = now() - PERSONAL_PAIRING_MS;
    assert!(state.set_desktop(&msg, 18889).is_err());
}
