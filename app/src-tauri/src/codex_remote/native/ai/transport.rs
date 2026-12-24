use super::*;
#[cfg(unix)]
use std::os::unix::{fs::FileTypeExt, net::UnixStream};
#[cfg(unix)]
use tokio_tungstenite::tungstenite::{self, Message, WebSocket};
pub(crate) enum Transport {
    Local(Child, mpsc::Receiver<Value>),
    #[cfg(unix)]
    Shared(Box<WebSocket<UnixStream>>),
}
impl Transport {
    #[cfg(windows)]
    pub(crate) fn shared(_: &Path) -> Option<Self> {
        None
    }
    #[cfg(unix)]
    pub(crate) fn shared(root: &Path) -> Option<Self> {
        let path = root.join("app-server-control/app-server-control.sock");
        let stat = path.symlink_metadata().ok()?;
        if !stat.file_type().is_socket() || stat.uid() != unsafe { libc::geteuid() } {
            return None;
        }
        let socket = UnixStream::connect(path).ok()?;
        let timeout = Some(Duration::from_secs(3));
        socket.set_read_timeout(timeout).ok()?;
        socket.set_write_timeout(timeout).ok()?;
        let (ws, _) = tungstenite::client("ws://localhost/", socket).ok()?;
        Some(Self::Shared(Box::new(ws)))
    }
    pub(super) fn local(exe: &str) -> Result<Self> {
        let mut command = Command::new(cli(exe)?);
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut command, 0x08000000);
        let mut child = command
            .args(["app-server", "--listen", "stdio://"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "请在本机安装 Codex 或配置可执行文件")?;
        let mut reader = BufReader::new(child.stdout.take().unwrap());
        let (tx, rx) = mpsc::sync_channel(64);
        std::thread::spawn(move || {
            let mut buf = vec![];
            loop {
                buf.clear();
                if !matches!(
                    (&mut reader).take(16 << 20).read_until(b'\n', &mut buf),
                    Ok(1..)
                ) || buf.last() != Some(&b'\n')
                {
                    break;
                }
                if let Ok(v) = serde_json::from_slice(&buf) {
                    if tx.send(v).is_err() {
                        break;
                    }
                }
            }
        });
        Ok(Self::Local(child, rx))
    }
    pub(super) fn alive(&mut self) -> bool {
        match self {
            Self::Local(c, _) => matches!(c.try_wait(), Ok(None)),
            #[cfg(unix)]
            Self::Shared(ws) => ws.can_read() && ws.can_write(),
        }
    }
    pub(crate) fn send(&mut self, v: Value) -> Result<()> {
        match self {
            Self::Local(c, _) => {
                writeln!(c.stdin.as_mut().ok_or(RPC_ERROR)?, "{v}").map_err(|_| RPC_ERROR.into())
            }
            #[cfg(unix)]
            Self::Shared(ws) => ws
                .send(Message::text(v.to_string()))
                .map_err(|_| RPC_ERROR.into()),
        }
    }
    pub(crate) fn recv(&mut self, wait: Duration) -> Result<Option<Value>> {
        match self {
            Self::Local(_, rx) => match rx.recv_timeout(wait) {
                Ok(v) => Ok(Some(v)),
                Err(mpsc::RecvTimeoutError::Timeout) => Ok(None),
                Err(_) => Err(RPC_ERROR.into()),
            },
            #[cfg(unix)]
            Self::Shared(ws) => {
                let deadline = Instant::now() + wait;
                loop {
                    let left = deadline
                        .saturating_duration_since(Instant::now())
                        .max(Duration::from_millis(1));
                    ws.get_ref()
                        .set_read_timeout(Some(left))
                        .map_err(|_| RPC_ERROR)?;
                    match ws.read() {
                        Ok(msg) if msg.is_text() || msg.is_binary() => {
                            return serde_json::from_slice(&msg.into_data())
                                .map(Some)
                                .map_err(|_| RPC_ERROR.into())
                        }
                        Ok(Message::Close(_)) => return Err(RPC_ERROR.into()),
                        Ok(_) => {
                            if Instant::now() >= deadline {
                                return Ok(None);
                            }
                        }
                        Err(tungstenite::Error::Io(e))
                            if matches!(
                                e.kind(),
                                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                            ) =>
                        {
                            return Ok(None)
                        }
                        Err(_) => return Err(RPC_ERROR.into()),
                    }
                }
            }
        }
    }
}
impl Drop for Transport {
    fn drop(&mut self) {
        match self {
            Self::Local(c, _) => {
                drop(c.stdin.take());
                let _ = c.kill();
                let _ = c.wait();
            }
            #[cfg(unix)]
            Self::Shared(ws) => {
                let _ = ws.close(None);
            }
        }
    }
}
