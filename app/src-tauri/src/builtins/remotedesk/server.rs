use super::{
    capture,
    input::{self, Bounds},
    session,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    net::{IpAddr, Ipv4Addr, UdpSocket},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{oneshot, Semaphore},
    task::{JoinHandle, JoinSet},
    time::timeout,
};
use tokio_tungstenite::{
    tungstenite::{
        handshake::{
            machine::TryParse,
            server::{create_response, write_response, Request},
        },
        protocol::{Message, Role, WebSocketConfig},
    },
    WebSocketStream,
};

const MAX_CONTROLLERS: usize = 3;
const DEFAULT_PORT: u16 = 19090;

#[derive(Serialize, Default)]
pub struct HostStatus {
    running: bool,
    connections: usize,
    pin: Option<String>,
    token: Option<String>,
    local_ip: String,
    addresses: Vec<String>,
    port: u16,
    error: Option<String>,
}

struct Shared {
    pin: String,
    token: String,
    failures: Mutex<VecDeque<Instant>>,
    controllers: Semaphore,
    error: Mutex<Option<String>>,
    bounds: Bounds,
    start_workers: fn(Bounds) -> session::Workers,
}

pub(super) struct Host {
    shared: Arc<Shared>,
    addresses: Vec<String>,
    pub(super) port: u16,
    shutdown: oneshot::Sender<()>,
    task: JoinHandle<()>,
}

impl Host {
    pub(super) async fn start(port: Option<u16>) -> Result<Self, String> {
        let listener =
            match TcpListener::bind((Ipv4Addr::UNSPECIFIED, port.unwrap_or(DEFAULT_PORT))).await {
                Err(e) if port.is_none() && e.kind() == std::io::ErrorKind::AddrInUse => {
                    TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).await
                }
                result => result,
            }
            .map_err(|e| format!("无法监听远程桌面端口，请检查端口占用和网络权限。{e}"))?;

        let (bounds, addresses) = tokio::task::spawn_blocking(|| {
            let display = capture::primary_screen()?.display_info;
            input::check_access()?;
            Ok::<_, String>((
                Bounds {
                    x: display.x,
                    y: display.y,
                    width: display.width,
                    height: display.height,
                },
                local_addresses(),
            ))
        })
        .await
        .map_err(|_| "初始化屏幕失败")??;
        Self::serve(listener, bounds, addresses, session::Workers::start)
    }

    fn serve(
        listener: TcpListener,
        bounds: Bounds,
        addresses: Vec<String>,
        start_workers: fn(Bounds) -> session::Workers,
    ) -> Result<Self, String> {
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let shared = Arc::new(Shared {
            pin: format!("{:06}", rand::thread_rng().gen_range(0..1_000_000)),
            token: URL_SAFE_NO_PAD.encode(rand::random::<[u8; 24]>()),
            failures: Mutex::default(),
            controllers: Semaphore::new(MAX_CONTROLLERS),
            error: Mutex::default(),
            bounds,
            start_workers,
        });
        let (shutdown, mut stopped) = oneshot::channel();
        let state = shared.clone();
        let task = tokio::spawn(async move {
            let mut clients = JoinSet::new();
            loop {
                tokio::select! {
                    biased;
                    _ = &mut stopped => break,
                    _ = clients.join_next(), if !clients.is_empty() => {},
                    result = listener.accept(), if clients.len() < 32 => match result {
                        Ok((stream, addr)) if allowed_peer(addr.ip()) => {
                            clients.spawn(handle(stream, state.clone()));
                        }
                        Ok(_) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::ConnectionAborted => continue,
                        Err(e) => {
                            *state.error.lock().unwrap() = Some(format!("远程桌面连接中断，{e}"));
                            break;
                        }
                    }
                }
            }
            drop(listener);
            // Cancel handshakes, readers and writers together. Their worker queues close on drop.
            clients.shutdown().await;
        });
        Ok(Self {
            shared,
            addresses,
            port,
            shutdown,
            task,
        })
    }

    pub(super) fn running(&self) -> bool {
        !self.task.is_finished()
    }

    pub(super) fn status(&self) -> HostStatus {
        let running = self.running();
        HostStatus {
            running,
            connections: MAX_CONTROLLERS - self.shared.controllers.available_permits(),
            pin: running.then(|| self.shared.pin.clone()),
            token: running.then(|| self.shared.token.clone()),
            addresses: self.addresses.clone(),
            local_ip: self.addresses[0].clone(),
            port: self.port,
            error: self.shared.error.lock().unwrap().clone(),
        }
    }

    pub(super) async fn stop(self) {
        let _ = self.shutdown.send(());
        let _ = self.task.await;
    }
}

// Direct connections stay local. A tunnel explicitly started by the user connects via loopback.
fn allowed_peer(ip: IpAddr) -> bool {
    matches!(ip, IpAddr::V4(ip) if ip.is_private() || ip.is_loopback() || ip.is_link_local()
        || (ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1])))
}

fn local_addresses() -> Vec<String> {
    let mut ips = Vec::new();
    // A UDP route lookup doesn't send packets. Keep interface addresses for offline LANs and VPNs.
    if let Ok(socket) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)) {
        if let Ok(addr) = socket
            .connect(("192.0.2.1", 80))
            .and_then(|_| socket.local_addr())
        {
            ips.push(addr.ip());
        }
    }
    #[cfg(unix)]
    if let Ok(interfaces) = nix::ifaddrs::getifaddrs() {
        for iface in interfaces {
            if !iface.flags.contains(nix::net::if_::InterfaceFlags::IFF_UP) {
                continue;
            }
            if let Some(addr) = iface.address.as_ref().and_then(|a| a.as_sockaddr_in()) {
                ips.push(IpAddr::V4(addr.ip().into()));
            }
        }
    }
    #[cfg(windows)]
    if let Ok(name) = std::env::var("COMPUTERNAME") {
        use std::net::ToSocketAddrs;
        if let Ok(addrs) = (name.as_str(), 0).to_socket_addrs() {
            ips.extend(addrs.map(|addr| addr.ip()));
        }
    }
    ips.retain(|ip| allowed_peer(*ip) && !ip.is_loopback());
    ips.sort_by_key(|ip| !matches!(ip, IpAddr::V4(v4) if v4.is_private()));
    let mut out = Vec::new();
    for ip in ips {
        if !out.contains(&ip.to_string()) {
            out.push(ip.to_string());
        }
    }
    if out.is_empty() {
        out.push(Ipv4Addr::LOCALHOST.to_string());
    }
    out
}

#[derive(Deserialize, Default)]
struct Login {
    token: Option<String>,
    pin: Option<String>,
}

impl Shared {
    fn authenticate(&self, login: Login) -> Result<(), &'static str> {
        // A mistyped PIN (or a flood of guesses) must not block the high-entropy QR route.
        if let Some(token) = login.token {
            return if token == self.token {
                Ok(())
            } else {
                Err("expired")
            };
        }
        let mut attempts = self.failures.lock().unwrap();
        let now = Instant::now();
        while attempts
            .front()
            .is_some_and(|t| now.duration_since(*t) >= Duration::from_secs(30))
        {
            attempts.pop_front();
        }
        if attempts.len() >= 5 {
            return Err("rate_limit");
        }
        if login.pin.as_deref() == Some(&self.pin) {
            return Ok(());
        }
        attempts.push_back(now);
        Err("invalid_pin")
    }
}

type Socket = WebSocketStream<TcpStream>;

async fn handle(stream: TcpStream, shared: Arc<Shared>) {
    let _ = stream.set_nodelay(true);
    let Ok(Some(mut ws)) = timeout(Duration::from_secs(5), route(stream)).await else {
        return;
    };
    let Ok(Some(Ok(Message::Text(raw)))) = timeout(Duration::from_secs(8), ws.next()).await else {
        return;
    };
    let login = serde_json::from_str::<Login>(&raw).unwrap_or_default();
    if let Err(error) = shared.authenticate(login) {
        reject(&mut ws, error).await;
        return;
    }
    let Ok(_permit) = shared.controllers.try_acquire() else {
        reject(&mut ws, "busy").await;
        return;
    };
    *shared.error.lock().unwrap() = None;
    let bounds = shared.bounds;
    let hello = serde_json::json!({
        "type": "hello", "screen_w": bounds.width, "screen_h": bounds.height,
        "mac": cfg!(target_os = "macos"),
    });
    if ws.send(Message::text(hello.to_string())).await.is_err() {
        return;
    }
    let workers = (shared.start_workers)(bounds);
    if let Err(message) = session::stream(&mut ws, workers).await {
        *shared.error.lock().unwrap() = Some(message);
        reject(&mut ws, "desktop").await;
    }
}

async fn reject(ws: &mut Socket, error: &str) {
    let _ = ws
        .send(Message::text(
            serde_json::json!({"error":error}).to_string(),
        ))
        .await;
    let _ = ws.close(None).await;
}

// Reuse tungstenite's HTTP parser and upgrade validation. No filesystem access or templated secrets.
async fn route(mut stream: TcpStream) -> Option<Socket> {
    let mut buf = vec![0; 16 * 1024];
    let mut len = 0;
    let (used, request) = loop {
        let read = stream.read(&mut buf[len..]).await.ok()?;
        if read == 0 {
            return None;
        }
        len += read;
        if let Some(parsed) = Request::try_parse(&buf[..len]).ok()? {
            break parsed;
        }
    };
    let path = request.uri().path();
    if path == "/ws" {
        let host = request.headers().get("host")?.to_str().ok()?;
        let origin = request.headers().get("origin")?.to_str().ok()?;
        if ![format!("http://{host}"), format!("https://{host}")].contains(&origin.to_string()) {
            stream
                .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
                .await
                .ok()?;
            return None;
        }
        let response = create_response(&request).ok()?;
        let mut bytes = Vec::new();
        write_response(&mut bytes, &response).ok()?;
        stream.write_all(&bytes).await.ok()?;
        let config = WebSocketConfig::default()
            .read_buffer_size(8192)
            .write_buffer_size(0)
            .max_message_size(Some(16384))
            .max_frame_size(Some(16384));
        return Some(
            Socket::from_partially_read(
                stream,
                buf[used..len].to_vec(),
                Role::Server,
                Some(config),
            )
            .await,
        );
    }
    let (status, mime, body) = match path {
        "/" => (
            "200 OK",
            "text/html",
            include_str!("../../../../src/builtins/remotedesk/viewer/index.html"),
        ),
        "/viewer.css" => (
            "200 OK",
            "text/css",
            include_str!("../../../../src/builtins/remotedesk/viewer/viewer.css"),
        ),
        "/viewer.js" => (
            "200 OK",
            "text/javascript",
            include_str!("../../../../src/builtins/remotedesk/viewer/viewer.js"),
        ),
        "/controls.js" => (
            "200 OK",
            "text/javascript",
            include_str!("../../../../src/builtins/remotedesk/viewer/controls.js"),
        ),
        _ => ("404 Not Found", "text/plain", "Not found"),
    };
    let headers = format!("HTTP/1.1 {status}\r\nContent-Type: {mime}; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nContent-Security-Policy: default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; img-src 'self' blob: data:; connect-src 'self' ws: wss:\r\n\r\n", body.len());
    stream.write_all(headers.as_bytes()).await.ok()?;
    stream.write_all(body.as_bytes()).await.ok()?;
    None
}
#[cfg(test)]
mod tests;
