use super::{
    capture,
    input::{self, Bounds},
    session,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::{
    net::Ipv4Addr,
    sync::{Arc, LazyLock},
    time::Duration,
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

// All gateway listeners on this host contend for the same controller. Each
// listener still has its own secret, expiry and shutdown handle.
static PHONE_INPUT: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(1)));
#[cfg(any(target_os = "macos", windows))]
mod indicator;

#[derive(Clone, Copy)]
enum ScreenSource {
    #[cfg(test)]
    Fixed(Bounds),
    OnLogin(fn() -> Result<Bounds, String>),
}

struct Shared {
    #[cfg(any(target_os = "macos", windows))]
    app: Option<tauri::AppHandle>,
    instance: String,
    token: String,
    controllers: Arc<Semaphore>,
    bounds: ScreenSource,
    start_workers: fn(Bounds, session::InputLease) -> session::Workers,
}

pub(crate) struct Host {
    shared: Arc<Shared>,
    port: u16,
    shutdown: oneshot::Sender<()>,
    task: JoinHandle<()>,
}

impl Host {
    // The phone gateway is the only public entry point. This listener is
    // never advertised on the LAN and accepts only the short-lived token.
    pub(crate) async fn phone(app: tauri::AppHandle, ttl: Duration) -> Result<Self, String> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|e| e.to_string())?;
        tokio::task::spawn_blocking(|| {
            input::check_access()?;
            #[cfg(target_os = "macos")]
            capture::check_screen_access()?;
            Ok::<_, String>(())
        })
        .await
        .map_err(|_| "初始化屏幕失败")??;
        Self::serve(
            listener,
            ScreenSource::OnLogin(capture::phone_bounds),
            session::Workers::start,
            ttl,
            PHONE_INPUT.clone(),
            Some(app),
        )
    }

    pub(crate) fn invitation(&self) -> serde_json::Value {
        serde_json::json!({"port":self.port,"token":self.shared.token,"instance":self.shared.instance})
    }

    fn serve(
        listener: TcpListener,
        bounds: ScreenSource,
        start_workers: fn(Bounds, session::InputLease) -> session::Workers,
        ttl: Duration,
        controllers: Arc<Semaphore>,
        _app: Option<tauri::AppHandle>,
    ) -> Result<Self, String> {
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let shared = Arc::new(Shared {
            #[cfg(any(target_os = "macos", windows))]
            app: _app,
            instance: URL_SAFE_NO_PAD.encode(rand::random::<[u8; 24]>()),
            token: URL_SAFE_NO_PAD.encode(rand::random::<[u8; 24]>()),
            controllers,
            bounds,
            start_workers,
        });
        let (shutdown, mut stopped) = oneshot::channel();
        let state = shared.clone();
        let task = tokio::spawn(async move {
            let mut clients = JoinSet::new();
            let expiry = tokio::time::sleep(ttl);
            tokio::pin!(expiry);
            loop {
                tokio::select! {
                    biased;
                    _ = &mut stopped => break,
                    _ = &mut expiry => break,
                    _ = clients.join_next(), if !clients.is_empty() => {},
                    result = listener.accept(), if clients.len() < 32 => match result {
                        Ok((stream, addr)) if addr.ip().is_loopback() => {
                            clients.spawn(handle(stream, state.clone()));
                        }
                        Ok(_) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::ConnectionAborted => continue,
                        Err(_) => break,
                    }
                }
            }
            drop(listener);
            // Cancel handshakes, readers and writers together. Their worker queues close on drop.
            clients.shutdown().await;
        });
        Ok(Self {
            shared,
            port,
            shutdown,
            task,
        })
    }

    pub(crate) fn running(&self) -> bool {
        !self.task.is_finished()
    }

    pub(crate) async fn stop(self) {
        let _ = self.shutdown.send(());
        let _ = self.task.await;
    }
}

#[derive(Deserialize)]
struct Login {
    token: String,
}

type Socket = WebSocketStream<TcpStream>;

async fn handle(stream: TcpStream, shared: Arc<Shared>) {
    let _ = stream.set_nodelay(true);
    let Ok(Some(mut ws)) = timeout(Duration::from_secs(5), route(stream, &shared.instance)).await
    else {
        return;
    };
    let Ok(Some(Ok(Message::Text(raw)))) = timeout(Duration::from_secs(8), ws.next()).await else {
        return;
    };
    if !serde_json::from_str::<Login>(&raw).is_ok_and(|login| login.token == shared.token) {
        reject(&mut ws, "expired").await;
        return;
    }
    let Ok(permit) = shared.controllers.clone().try_acquire_owned() else {
        reject(&mut ws, "busy").await;
        return;
    };
    let bounds = match shared.bounds {
        #[cfg(test)]
        ScreenSource::Fixed(bounds) => bounds,
        ScreenSource::OnLogin(resolve) => match tokio::task::spawn_blocking(resolve).await {
            Ok(Ok(bounds)) => bounds,
            _ => {
                reject(&mut ws, "desktop").await;
                return;
            }
        },
    };
    let hello = serde_json::json!({
        "type": "hello", "screen_w": bounds.width, "screen_h": bounds.height,
        "mac": cfg!(target_os = "macos"),
        "video": cfg!(target_os = "macos"),
        "videoOptions": cfg!(target_os = "macos"),
        "keyframe": cfg!(target_os = "macos"),
    });
    if ws.send(Message::text(hello.to_string())).await.is_err() {
        return;
    }
    // Keep the indicator alive only for this authenticated phone connection.
    #[cfg(any(target_os = "macos", windows))]
    let _indicator = if let Some(app) = &shared.app {
        match indicator::DesktopIndicator::show(app).await {
            Some(guard) => Some(guard),
            None => {
                reject(&mut ws, "desktop").await;
                return;
            }
        }
    } else {
        None
    };
    let lease = Arc::new(permit);
    let workers = (shared.start_workers)(bounds, lease.clone());
    if session::stream(&mut ws, workers).await.is_err() {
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
async fn route(mut stream: TcpStream, instance: &str) -> Option<Socket> {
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
    if request.uri().path() != "/ws" {
        return None;
    }
    let host = request.headers().get("host")?.to_str().ok()?;
    let origin = request.headers().get("origin")?.to_str().ok()?;
    if ![format!("http://{host}"), format!("https://{host}")].contains(&origin.to_string()) {
        stream
            .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
            .await
            .ok()?;
        return None;
    }
    let mut response = create_response(&request).ok()?;
    response
        .headers_mut()
        .insert("X-DevLauncher-Desktop", instance.parse().ok()?);
    let mut bytes = Vec::new();
    write_response(&mut bytes, &response).ok()?;
    stream.write_all(&bytes).await.ok()?;
    let config = WebSocketConfig::default()
        .read_buffer_size(8192)
        .write_buffer_size(0)
        .max_message_size(Some(16384))
        .max_frame_size(Some(16384));
    Some(
        Socket::from_partially_read(stream, buf[used..len].to_vec(), Role::Server, Some(config))
            .await,
    )
}

#[cfg(test)]
mod tests;
