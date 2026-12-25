use super::{now, transport, Hooks};
use futures_util::{SinkExt, StreamExt};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::SeqCst},
    Arc,
};
use tokio::{
    io::{duplex, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::Semaphore,
    task::{JoinHandle, JoinSet},
    time::{sleep, timeout, Duration},
};
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Error, Message},
    WebSocketStream,
};

pub(super) struct Pool {
    task: JoinHandle<()>,
    status: Arc<Status>,
    pub generation: Option<String>,
}

#[derive(Default)]
struct Status {
    ready: AtomicUsize,
    rejected: AtomicBool,
    until: AtomicU64,
}

impl Drop for Pool {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Pool {
    pub fn active(&self) -> bool {
        !self.rejected() && self.status.until.load(SeqCst) > now() && !self.task.is_finished()
    }

    pub fn online(&self) -> bool {
        self.active() && self.status.ready.load(SeqCst) != 0
    }

    pub fn rejected(&self) -> bool {
        self.status.rejected.load(SeqCst)
    }

    pub fn renew(
        pool: &mut Option<Self>,
        hooks: Arc<dyn Hooks>,
        token: String,
        generation: Option<String>,
        expires: u64,
    ) {
        let until = expires.min(now() + 45_000);
        if let Some(current) = pool {
            if current.active() && current.generation == generation {
                current.status.until.store(until, SeqCst);
                return;
            }
        }
        let status = Arc::new(Status::default());
        status.until.store(until, SeqCst);
        let config = Arc::new(Config {
            status: status.clone(),
            hooks,
            token,
            generation: generation.clone(),
        });
        let task = tokio::spawn(async move {
            let mut workers = JoinSet::new();
            let limit = Arc::new(Semaphore::new(16));
            for _ in 0..6 {
                workers.spawn(refill(config.clone(), limit.clone()));
            }
            // Dropping the worker set also cancels all upgraded exchanges.
            loop {
                let remaining = config.status.until.load(SeqCst).saturating_sub(now());
                if remaining == 0 {
                    break;
                }
                tokio::select! {
                    _ = sleep(Duration::from_millis(remaining.min(1000))) => (),
                    _ = workers.join_next() => break,
                }
            }
            workers.shutdown().await;
            config.hooks.changed();
        });
        *pool = Some(Self {
            status,
            task,
            generation,
        });
    }
}

struct Config {
    hooks: Arc<dyn Hooks>,
    token: String,
    generation: Option<String>,
    status: Arc<Status>,
}

async fn connect(config: &Config) -> Result<WebSocketStream<transport::Socket>, Error> {
    let cfg = super::super::server::current()
        .ok_or_else(|| Error::Io(std::io::ErrorKind::NotConnected.into()))?;
    let version = if config.generation.is_some() {
        "v2"
    } else {
        "v1"
    };
    let url = format!("wss://{}/{version}/portal", &cfg.remote["https://".len()..]);
    let mut req = url.into_client_request()?;
    req.headers_mut()
        .insert("Authorization", format!("Bearer {}", config.token).parse()?);
    if let Some(generation) = &config.generation {
        req.headers_mut()
            .insert("X-DL-Generation", generation.parse()?);
    }
    let stream = transport::dial(&cfg.remote_host, cfg.remote_port).await?;
    let options = WebSocketConfig::default()
        .max_message_size(Some(1 << 20))
        .max_frame_size(Some(1 << 20));
    let (ws, _) = client_async_with_config(req, stream, Some(options)).await?;
    Ok(ws)
}

async fn binary<S: AsyncRead + AsyncWrite + Unpin>(
    ws: &mut WebSocketStream<S>,
) -> Option<bytes::Bytes> {
    loop {
        match timeout(Duration::from_secs(50), ws.next())
            .await
            .ok()??
            .ok()?
        {
            Message::Binary(bytes) => return Some(bytes),
            Message::Ping(_) => ws.flush().await.ok()?,
            Message::Pong(_) => (),
            _ => return None,
        }
    }
}

// Each worker keeps one idle slot. An exchange inherits its permit until
// the local HTTP response (or the upgraded socket) has completely drained.
async fn refill(config: Arc<Config>, limit: Arc<Semaphore>) {
    let mut active = JoinSet::new();
    let mut delay = 1;
    loop {
        while active.try_join_next().is_some() {}
        let Ok(permit) = limit.clone().acquire_owned().await else {
            return;
        };
        let ready = timeout(Duration::from_secs(12), async {
            let mut ws = match timeout(Duration::from_secs(9), connect(&config))
                .await
                .ok()?
            {
                Ok(ws) => ws,
                Err(Error::Http(response))
                    if config.generation.is_some()
                        && matches!(response.status().as_u16(), 401 | 403) =>
                {
                    config.status.rejected.store(true, SeqCst);
                    return None;
                }
                Err(_) => return None,
            };
            (binary(&mut ws).await?.as_ref() == b"READY").then_some(ws)
        })
        .await
        .ok()
        .flatten();
        if config.status.rejected.load(SeqCst) {
            return;
        }
        if let Some(mut ws) = ready {
            delay = 1;
            if config.status.ready.fetch_add(1, SeqCst) == 0 {
                config.hooks.changed()
            }
            let first = binary(&mut ws).await;
            if config.status.ready.fetch_sub(1, SeqCst) == 1 {
                config.hooks.changed()
            }
            if let Some(first) = first {
                if config.status.until.load(SeqCst) <= now() {
                    return;
                }
                let hooks = config.hooks.clone();
                let scoped = config.generation.is_some();
                active.spawn(async move {
                    let _permit = permit;
                    exchange(ws, first, hooks, scoped).await;
                });
                continue;
            }
        }
        drop(permit);
        sleep(Duration::from_secs(delay)).await;
        delay = (delay * 2).min(30);
    }
}

pub(super) async fn exchange<S: AsyncRead + AsyncWrite + Unpin>(
    ws: WebSocketStream<S>,
    first: bytes::Bytes,
    hooks: Arc<dyn Hooks>,
    scoped: bool,
) {
    let (server, bridge) = duplex(65536);
    let (mut input, mut output) = tokio::io::split(bridge);
    let (mut tx, mut rx) = ws.split();
    let receive = async {
        output.write_all(&first).await.ok()?;
        loop {
            match timeout(Duration::from_secs(50), rx.next())
                .await
                .ok()??
                .ok()?
            {
                Message::Binary(bytes) => output.write_all(&bytes).await.ok()?,
                Message::Ping(_) | Message::Pong(_) => (),
                _ => return None::<()>,
            }
        }
    };
    let send = async {
        let mut buffer = vec![0; 32768];
        loop {
            let n = input.read(&mut buffer).await.ok()?;
            if n == 0 {
                return tx.close().await.ok();
            }
            tx.send(Message::binary(buffer[..n].to_vec())).await.ok()?;
        }
    };
    tokio::pin!(send);
    tokio::select! {
        _ = receive => (),
        _ = &mut send => (),
        _ = hooks.serve(server,scoped) => {let _=send.await;},
    }
}

#[cfg(test)]
impl Pool {
    pub(super) fn fixture(generation: &str) -> Self {
        let status = Arc::new(Status::default());
        status.until.store(now() + 45_000, SeqCst);
        Self {
            task: tokio::spawn(std::future::pending()),
            generation: Some(generation.into()),
            status,
        }
    }
}
