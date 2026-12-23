use super::*;
use rustls::{
    pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer},
    ServerConfig, ServerConnection, StreamOwned,
};
use std::io::{self, Read};
use std::sync::atomic::AtomicUsize;

pub(super) fn tls(cert: &str, key: &str) -> Result<Arc<ServerConfig>> {
    let chain = CertificateDer::pem_file_iter(file(cert, "证书")?)
        .map_err(err)?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(err)?;
    let key = PrivateKeyDer::from_pem_file(file(key, "私钥")?).map_err(err)?;
    ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(err)?
        .with_no_client_auth()
        .with_single_cert(chain, key)
        .map(Arc::new)
        .map_err(err)
}
struct Slot(Arc<AtomicUsize>);
impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}
pub(super) struct Listener {
    cancel: tokio::sync::oneshot::Sender<()>,
    worker: std::thread::JoinHandle<()>,
}
impl Listener {
    pub(super) fn stop(self) {
        let _ = self.cancel.send(());
        let _ = self.worker.join();
    }
}
// No polling or timers on idle connections. The agent has no Tauri runtime.
pub(super) fn listen(
    socket: TcpListener,
    tls: Option<Arc<ServerConfig>>,
    shared: Arc<Shared>,
) -> Result<Listener> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .build()
        .map_err(err)?;
    let listener = {
        let _context = runtime.enter();
        tokio::net::TcpListener::from_std(socket).map_err(err)?
    };
    let (cancel, mut stopped) = tokio::sync::oneshot::channel();
    let worker = std::thread::Builder::new()
        .name("phone-listener".into())
        .spawn(move || {
            runtime.block_on(async move {
                let active = Arc::new(AtomicUsize::new(0));
                while !shared.stop.load(Ordering::Acquire) {
                    let accepted = tokio::select! {
                        _=&mut stopped => break,
                        next=listener.accept()=>next,
                    };
                    let Ok((stream, _)) = accepted else {
                        std::thread::sleep(Duration::from_millis(100));
                        continue;
                    };
                    let Ok(stream) = stream.into_std() else {
                        continue;
                    };
                    let slot = Slot(active.clone());
                    if active.fetch_add(1, Ordering::Relaxed) >= 16 {
                        continue;
                    }
                    let shared = shared.clone();
                    let tls = tls.clone();
                    let _ = std::thread::Builder::new().spawn(move || {
                        let _slot = slot;
                        let timeout = Some(Duration::from_secs(20));
                        // macOS inherits O_NONBLOCK from the listener. TLS and streamed
                        // bodies must wait for subsequent records on the accepted socket.
                        if stream.set_nonblocking(false).is_err()
                            || stream.set_read_timeout(timeout).is_err()
                            || stream.set_write_timeout(timeout).is_err()
                        {
                            return;
                        }
                        if let Some(config) = tls {
                            if let Ok(conn) = ServerConnection::new(config) {
                                let mut socket = StreamOwned::new(conn, stream);
                                let _ = handle(&mut socket, &shared);
                                socket.conn.send_close_notify();
                                let _ = socket.flush();
                            }
                        } else {
                            let _ = handle(&mut { stream }, &shared);
                        }
                    });
                }
            })
        })
        .map_err(err)?;
    Ok(Listener { cancel, worker })
}
fn headers(w: &mut impl Write, status: &str, kind: &str, n: u64, extra: &str) -> io::Result<()> {
    // Only the mobile shell loads the bundled picker module and stylesheet.
    let assets = if kind == "text/html; charset=utf-8" {
        " 'self'"
    } else {
        ""
    };
    write!(w,"HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {n}\r\nContent-Type: {kind}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: same-origin\r\nContent-Security-Policy: default-src 'none'; script-src 'unsafe-inline'{assets}; style-src 'unsafe-inline'{assets}; frame-src 'self'; connect-src 'self'; img-src data: blob:; frame-ancestors 'none'; base-uri 'none'\r\n{extra}\r\n")
}
fn reply(w: &mut impl Write, status: &str, kind: &str, data: &[u8]) -> io::Result<()> {
    headers(w, status, kind, data.len() as u64, "")?;
    w.write_all(data)
}
fn json_response(w: &mut impl Write, result: Result<Value>) -> io::Result<()> {
    let (code, v) = match result {
        Ok(v) => ("200 OK", v),
        Err(e) if e == "请重新配对" => ("401 Unauthorized", json!({"error":e})),
        Err(e) => ("403 Forbidden", json!({"error":e})),
    };
    reply(
        w,
        code,
        "application/json; charset=utf-8",
        v.to_string().as_bytes(),
    )
}
const CONTROL_LIMIT: u64 = 128 * 1024;
// 8 MiB of attachments plus Base64 expansion, filenames and text. Only
// authorized Codex writes can reserve the larger request buffers.
const MESSAGE_LIMIT: u64 = 12 * 1024 * 1024;
static LARGE_WRITES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
fn json_body(r: impl Read, size: u64, limit: u64) -> Result<Value> {
    if size > limit {
        return Err("请求过大".into());
    }
    let mut bytes = vec![0; size as usize];
    r.take(size).read_exact(&mut bytes).map_err(err)?;
    serde_json::from_slice(&bytes).map_err(|_| "无效请求".into())
}
struct Transfer<'a, R> {
    source: R,
    shared: &'a Shared,
    device: &'a Device,
    offer: Option<&'a str>,
    sent: u64,
}
impl<R: Read> Read for Transfer<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.source.read(buf)?;
        let mut state = self
            .shared
            .file_guard(self.device)
            .map_err(|_| io::ErrorKind::PermissionDenied)?;
        if let Some(id) = self.offer {
            self.sent += n as u64;
            state
                .drops
                .get_mut(&self.device.hash)
                .ok_or(io::ErrorKind::PermissionDenied)?
                .progress(id, self.sent)
                .map_err(|_| io::ErrorKind::PermissionDenied)?;
        }
        Ok(n)
    }
}
fn handle(stream: &mut impl desktop::Wire, s: &Shared) -> io::Result<()> {
    let mut bytes = [0; 16384];
    let mut end = 0;
    let head = loop {
        if end == bytes.len() {
            return Ok(());
        }
        let n = stream.read(&mut bytes[end..])?;
        if n == 0 {
            return Ok(());
        }
        let start = end.saturating_sub(3);
        end += n;
        if let Some(i) = bytes[start..end].windows(4).position(|w| w == b"\r\n\r\n") {
            break start + i + 4;
        }
    };
    let mut fields = [httparse::EMPTY_HEADER; 64];
    let mut req = httparse::Request::new(&mut fields);
    if !matches!(req.parse(&bytes[..head]), Ok(httparse::Status::Complete(_))) {
        return Ok(());
    }
    let header = |key: &str| {
        req.headers
            .iter()
            .find(|f| f.name.eq_ignore_ascii_case(key))
            .and_then(|h| std::str::from_utf8(h.value).ok())
    };
    for key in [
        "Host",
        "Origin",
        "Transfer-Encoding",
        "Content-Length",
        "Authorization",
    ] {
        if req
            .headers
            .iter()
            .filter(|f| f.name.eq_ignore_ascii_case(key))
            .count()
            > 1
        {
            return Ok(());
        }
    }
    let host = s.url.split_once("://").unwrap().1;
    let method = req.method.unwrap_or("");
    if header("Host") != Some(host)
        || header("Transfer-Encoding").is_some()
        || header("Origin").is_some_and(|o| o != s.url)
        || method == "POST" && header("Origin").is_none()
    {
        return json_response(stream, Err("请求来源无效".into()));
    }
    let Some(size) = header("Content-Length").unwrap_or("0").parse::<u64>().ok() else {
        return Ok(());
    };
    let raw = req.path.unwrap_or("");
    let path = raw.split('?').next().unwrap_or("");
    let param = |key: &str| {
        tauri::Url::parse(&format!("{}{}", s.url, raw))
            .ok()
            .and_then(|url| {
                url.query_pairs()
                    .find(|(k, _)| k == key)
                    .map(|(_, v)| v.into_owned())
            })
            .unwrap_or_default()
    };
    if method == "GET" && path == "/" {
        return reply(
            stream,
            "200 OK",
            "text/html; charset=utf-8",
            include_bytes!("mobile.html"),
        );
    }
    if method == "GET" && path.starts_with("/desktop/") {
        if path == "/desktop/ws"
            && raw == path
            && header("Origin") == Some(s.url.as_str())
            && size == 0
        {
            return desktop::upgrade(stream, s, &bytes[..end]);
        }
        if let Some((kind, data)) = desktop::asset(path) {
            write!(stream,"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\nContent-Type: {kind}; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' {}; img-src data: blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'\r\n\r\n", data.len(),s.url.replacen("http","ws",1))?;
            return stream.write_all(data);
        }
        return reply(stream, "403 Forbidden", "text/plain", b"Unavailable");
    }
    let mut body = bytes[head..end].chain(&mut *stream);
    if method == "POST" && path == "/pair" {
        let result = json_body(body, size, CONTROL_LIMIT).and_then(|v| {
            s.state
                .lock()
                .unwrap()
                .pair(v["code"].as_str().unwrap_or(""))
        });
        return json_response(stream, result);
    }
    let token = header("Authorization")
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("");
    let d = match s.device(&digest(token)) {
        Ok(d) => d,
        Err(e) => return json_response(stream, Err(e)),
    };
    let mut grant = d.files.clone();
    grant["readOnly"] = json!(d.read_only);
    let result = match (method, path) {
        ("GET", "/status") => {
            // Opaque file references survive only for the current process and grant.
            let state = s.state.lock().unwrap();
            static INSTANCE: std::sync::LazyLock<String> = std::sync::LazyLock::new(random);
            Ok(json!({
                "readOnly":d.read_only,
                "library":grant["library"],
                "folders":grant["folders"].as_array().is_some_and(|f|!f.is_empty()),
                "upload":grant["upload"],
                "fileRevision":digest(&format!("{}:{}",*INSTANCE,grant["version"])),
                "desktop":state.desktop_for(&d),"desktopUntil":state.desktop_until(&d),
                "drop":state.drops.get(&d.hash).filter(|o|o.live()).map(|o|&o.item),
                "codex":d.codex,"workbuddy":d.workbuddy
            }))
        }
        ("POST", "/drop/received") if raw == path => json_body(body, size, 2048).and_then(|v| {
            s.file_guard(&d)?
                .drops
                .get_mut(&d.hash)
                .ok_or("投递已失效")?
                .finish(v["ref"].as_str().unwrap_or(""), true)?;
            Ok(json!({"ok":true}))
        }),
        ("POST", "/desktop") if raw == path => json_body(body, size, CONTROL_LIMIT)
            .and_then(|_| s.state.lock().unwrap().desktop_invite(&d)),
        ("POST", "/files") => {
            json_body(body, size, CONTROL_LIMIT).and_then(|v| files::list(&grant, &v))
        }
        ("GET", "/download") => {
            let id = param("id");
            let offer = s
                .state
                .lock()
                .unwrap()
                .drops
                .get(&d.hash)
                .filter(|o| o.matches(&id))
                .cloned();
            let opened = match &offer {
                Some(o) => o.receive(&id),
                None => files::download(&grant, &id),
            };
            let (file, name) = match opened {
                Ok(f) => f,
                Err(e) => return json_response(stream, Err(e)),
            };
            let len = file.metadata()?.len();
            let encoded: String = tauri::Url::parse("http://localhost")
                .unwrap()
                .query_pairs_mut()
                .append_pair("n", &name)
                .finish()
                .query()
                .unwrap()[2..]
                .replace('+', "%20");
            headers(
                stream,
                "200 OK",
                "application/octet-stream",
                len,
                &format!("Content-Disposition: attachment; filename*=UTF-8''{encoded}\r\n"),
            )?;
            io::copy(
                &mut Transfer {
                    source: file.take(len),
                    shared: s,
                    device: &d,
                    sent: 0,
                    offer: offer.as_ref().map(|_| id.as_str()),
                },
                stream,
            )?;
            return Ok(());
        }
        ("POST", "/upload") if !d.read_only && header("Content-Length").is_some() => files::upload(
            &grant,
            &param("name"),
            &mut Transfer {
                source: &mut body,
                shared: s,
                device: &d,
                sent: 0,
                offer: None,
            },
            size,
            || s.file_guard(&d),
        ),
        (
            "POST",
            "/ai/list" | "/ai/history" | "/ai/create" | "/ai/send" | "/ai/stop" | "/ai/approve",
        ) => {
            let write = matches!(path, "/ai/send" | "/ai/create");
            if write && (d.read_only || !d.codex) {
                return json_response(stream, Err("未授权".into()));
            }
            let limit = if write { MESSAGE_LIMIT } else { CONTROL_LIMIT };
            let _permit = if write && size > CONTROL_LIMIT {
                match LARGE_WRITES.try_acquire() {
                    Ok(permit) => Some(permit),
                    Err(_) => {
                        return json_response(stream, Err("正在处理其他附件，请稍后重试".into()))
                    }
                }
            } else {
                None
            };
            json_body(body, size, limit).and_then(|mut payload| {
                let action = &path[4..];
                let permitted = match payload["provider"].as_str() {
                    Some("codex") => d.codex,
                    Some("workbuddy") => d.workbuddy && matches!(action, "list" | "history"),
                    _ => false,
                };
                if !permitted || d.read_only && !matches!(action, "list" | "history") {
                    return Err("未授权".into());
                }
                payload["_device"] = json!(d.id);
                if s.device(&d.hash)? != d {
                    return Err("权限已变更".into());
                }
                ai::request(&s.codex, action, &payload, d.read_only)
            })
        }
        _ => Err("未授权".into()),
    };
    if !s.device(&d.hash).is_ok_and(|a| a == d) {
        return json_response(stream, Err("权限已变更".into()));
    }
    json_response(stream, result)
}
