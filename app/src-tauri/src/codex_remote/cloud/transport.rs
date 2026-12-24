use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{client::conn::http1, Request};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use std::io;
use tokio::{
    net::TcpStream,
    time::{timeout, Duration},
};
use tokio_native_tls::{TlsConnector, TlsStream};

pub(super) type Socket = TlsStream<TcpStream>;

#[cfg(target_os = "macos")]
async fn physical(ip: std::net::Ipv4Addr, port: u16) -> io::Result<TcpStream> {
    use std::{ffi::CStr, net::SocketAddr, os::fd::AsRawFd, ptr};
    use tokio::net::TcpSocket;

    // Select active IPv4 Ethernet/Wi-Fi interfaces for this socket only.
    let mut indices = Vec::new();
    // SAFETY: getifaddrs owns the list and its C strings until freeifaddrs.
    unsafe {
        let mut head = ptr::null_mut();
        if libc::getifaddrs(&mut head) != 0 {
            return Err(io::Error::last_os_error());
        }
        let mut next = head;
        while let Some(iface) = next.as_ref() {
            next = iface.ifa_next;
            if iface.ifa_name.is_null()
                || iface.ifa_addr.is_null()
                || (*iface.ifa_addr).sa_family as i32 != libc::AF_INET
                || iface.ifa_flags as i32
                    & (libc::IFF_UP | libc::IFF_LOOPBACK | libc::IFF_POINTOPOINT)
                    != libc::IFF_UP
            {
                continue;
            }
            let name = CStr::from_ptr(iface.ifa_name).to_bytes();
            if name.starts_with(b"en") && name.len() > 2 && name[2..].iter().all(u8::is_ascii_digit)
            {
                let index = libc::if_nametoindex(iface.ifa_name);
                if index != 0 && !indices.contains(&index) {
                    indices.push(index)
                }
            }
        }
        libc::freeifaddrs(head);
    }
    let destination = SocketAddr::from((ip, port));
    let mut attempts = tokio::task::JoinSet::new();
    for index in indices {
        let socket = TcpSocket::new_v4()?;
        // SAFETY: the fd is owned by socket, and index is a live 32-bit value.
        let result = unsafe {
            libc::setsockopt(
                socket.as_raw_fd(),
                libc::IPPROTO_IP,
                libc::IP_BOUND_IF,
                (&index as *const u32).cast(),
                std::mem::size_of::<u32>() as _,
            )
        };
        if result == 0 {
            attempts.spawn(timeout(
                Duration::from_millis(1500),
                socket.connect(destination),
            ));
        }
    }
    while let Some(result) = attempts.join_next().await {
        if let Ok(Ok(Ok(stream))) = result {
            return Ok(stream);
        }
    }
    Err(io::ErrorKind::NotConnected.into())
}

pub(super) async fn dial(host: &str, port: u16) -> io::Result<Socket> {
    #[cfg(target_os = "macos")]
    let tcp = physical(
        super::super::server::current()
            .ok_or(io::ErrorKind::NotConnected)?
            .ip,
        port,
    )
    .await?;
    #[cfg(not(target_os = "macos"))]
    let tcp = TcpStream::connect((host, port)).await?;
    tcp.set_nodelay(true)?;
    let tls = TlsConnector::from(native_tls::TlsConnector::new().map_err(io::Error::other)?);
    tls.connect(host, tcp).await.map_err(io::Error::other)
}

#[derive(Debug, Clone, Copy)]
pub(super) struct Failure(pub u16);

impl From<Failure> for String {
    fn from(error: Failure) -> Self {
        match error.0 {
            429 => "请求频繁，请稍后再试",
            400..=499 => "邀请已失效、设备未批准或权限不足",
            _ => "设备协调服务暂时不可用",
        }
        .into()
    }
}

pub(super) async fn call(path: &str, token: &str, data: Value) -> Result<Value, Failure> {
    #[cfg(test)]
    if let Ok(value) = super::tests::DIRECTORY.try_with(|handler| handler(path, token, &data)) {
        return value;
    }
    let expiry = if path.starts_with("v2/") { 4500 } else { 3500 };
    timeout(Duration::from_millis(expiry), async {
        let cfg = super::super::server::current().ok_or(Failure(503))?;
        let host = &cfg.connect;
        let socket = dial(&cfg.connect_host, cfg.connect_port)
            .await
            .map_err(|_| Failure(503))?;
        let (mut sender, conn) = http1::handshake(TokioIo::new(socket))
            .await
            .map_err(|_| Failure(503))?;
        let running = tokio::spawn(conn);
        struct Abort(tokio::task::AbortHandle);
        impl Drop for Abort {
            fn drop(&mut self) {
                self.0.abort()
            }
        }
        let _guard = Abort(running.abort_handle());
        let mut req = Request::builder()
            .method(if path == "v2/devices" { "GET" } else { "POST" })
            .uri(format!("/{path}"))
            .header("Host", host)
            .header("Connection", "close")
            .header("Content-Type", "application/json");
        if !token.is_empty() {
            req = req.header("Authorization", format!("Bearer {token}"))
        }
        let body = if path == "v2/devices" {
            Bytes::new()
        } else {
            Bytes::from(data.to_string())
        };
        let req = req.body(Full::new(body)).map_err(|_| Failure(503))?;
        let response = sender.send_request(req).await.map_err(|_| Failure(503))?;
        let status = response.status().as_u16();
        let valid = match path {
            "v2/hosts/start" | "v2/sessions" | "v2/sessions/handoff" => status == 201,
            "v2/heartbeat" => matches!(status, 204 | 200),
            "v2/sessions/approve" | "v2/sessions/close" => status == 204,
            "v2/devices" | "v2/sessions/list" => status == 200,
            _ => response.status().is_success(),
        };
        if !valid {
            return Err(Failure(status));
        }
        if status == 204 {
            return Ok(Value::Null);
        }
        let bytes = Limited::new(response.into_body(), 65536)
            .collect()
            .await
            .map_err(|_| Failure(502))?
            .to_bytes();
        serde_json::from_slice(&bytes).map_err(|_| Failure(502))
    })
    .await
    .map_err(|_| Failure(503))?
}
