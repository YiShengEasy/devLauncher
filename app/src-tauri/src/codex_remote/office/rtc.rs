//! Signaling for the hardware-bound Pion helper. Every peer owns one
//! process, one ordered channel and an optional negotiated media channel.
use super::{http::Request, *};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use std::{
    collections::HashSet,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    process::Stdio,
    sync::atomic::{AtomicBool, Ordering::SeqCst},
};
use tokio::{
    io::AsyncWrite,
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{mpsc, watch},
    time::interval,
};

use crate::codex_remote::server;
type Reply<T> = Result<T, (u16, String)>;
fn denied() -> (u16, String) {
    (403, "直连未获授权".into())
}
fn unavailable() -> (u16, String) {
    (503, "直连暂不可用".into())
}
fn invalid() -> (u16, String) {
    (400, "无效的直连协商参数".into())
}
fn busy() -> (u16, String) {
    (429, "直连协商中，请稍后重试".into())
}

pub(super) struct Packet {
    pub media: bool,
    pub text: bool,
    pub data: Vec<u8>,
}

fn public(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_documentation()
        || a == 0
        || a >= 224
        || a == 100 && (64..128).contains(&b)
        || a == 192 && (b == 0 || b == 88 && c == 99)
        || a == 198 && (18..=19).contains(&b))
}

fn observed(ip: &str) -> bool {
    ip.parse::<Ipv4Addr>()
        .is_ok_and(|ip| public(ip) && server::current().is_some_and(|cfg| ip != cfg.ip))
}

fn reverse(ip: &str, items: &[Value], ports: &mut Vec<u16>) -> Vec<String> {
    let mut lines = Vec::new();
    if !observed(ip) {
        return lines;
    }
    for item in items.iter().take(3) {
        if ports.len() >= 3 || item["mappedIP"] != ip {
            continue;
        }
        let Some(port) = item["mappedPort"]
            .as_u64()
            .filter(|t| (1024..=65535).contains(t))
        else {
            continue;
        };
        if ports.contains(&(port as u16)) {
            continue;
        }
        ports.push(port as u16);
        lines.push(format!(
            "candidate:{} 1 udp {} {ip} {port} typ srflx raddr 0.0.0.0 rport 0",
            ports.len(),
            1694498816 - ports.len()
        ));
    }
    lines
}

// Construct a data-only offer. The gateway's observed address and our relay
// are the only sources of remote ICE addresses.
fn offer(body: &Value, turn: bool, lines: Vec<String>) -> Reply<String> {
    let user = s(&body["ufrag"]);
    let pwd = s(&body["pwd"]);
    let fingerprint = s(&body["fingerprint"]);
    let ice = |v: &str| {
        v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
    };
    if !(4..=256).contains(&user.len())
        || !(22..=256).contains(&pwd.len())
        || !ice(user)
        || !ice(pwd)
        || fingerprint.len() != 95
        || !fingerprint.split(':').all(|p| {
            p.len() == 2
                && p.bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'A'..=b'F'))
        })
    {
        return Err(invalid());
    }
    let mut text=format!("v=0\r\no=- 1 2 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\na=ice-ufrag:{user}\r\na=ice-pwd:{pwd}\r\na=ice-options:trickle\r\na=fingerprint:sha-256 {fingerprint}\r\na=setup:actpass\r\na=mid:0\r\na=sctp-port:5000\r\na=max-message-size:65536\r\n");
    if turn {
        let relay = server::current().ok_or_else(unavailable)?.ip;
        let ports = body["relayPorts"]
            .as_array()
            .filter(|p| (1..=6).contains(&p.len()))
            .ok_or_else(invalid)?;
        for (i, port) in ports.iter().enumerate() {
            let port = port
                .as_u64()
                .filter(|v| (49160..=49259).contains(v))
                .ok_or_else(invalid)?;
            text += &format!(
                "a=candidate:{} 1 udp {} {relay} {port} typ relay raddr 0.0.0.0 rport 0\r\n",
                i + 1,
                16777215 - i
            );
        }
    } else {
        for line in lines {
            text += &format!("a={line}\r\n")
        }
    }
    Ok(text)
}

fn answer(sdp: &str, bound: &HashSet<SocketAddr>, p2p: bool, turn: bool) -> Option<String> {
    let mut lines = Vec::new();
    let mut found = false;
    for line in sdp.lines() {
        if line.starts_with("a=candidate:") {
            let v: Vec<_> = line.split_ascii_whitespace().collect();
            if v.len() < 8 || v[1] != "1" || !v[2].eq_ignore_ascii_case("udp") || v[6] != "typ" {
                continue;
            }
            let (Ok(ip), Ok(port)) = (v[4].parse::<IpAddr>(), v[5].parse::<u16>()) else {
                continue;
            };
            if port == 0 {
                continue;
            }
            let mut clean = v[..8].join(" ");
            let attested = bound.contains(&SocketAddr::new(ip, port));
            match (turn, v[7], ip) {
                (true, "relay", _)
                    if server::current().is_some_and(|cfg| ip == IpAddr::V4(cfg.ip))
                        && (49160..=49259).contains(&port) =>
                {
                    clean += " raddr 0.0.0.0 rport 0"
                }
                (false, "host", IpAddr::V4(ip))
                    if attested && (ip.is_private() || p2p && public(ip)) =>
                {
                    ()
                }
                (false, "host", IpAddr::V6(ip))
                    if attested && p2p && ip.octets()[0] & 0xe0 == 0x20 =>
                {
                    ()
                }
                (false, "srflx", IpAddr::V4(ip))
                    if p2p
                        && public(ip)
                        && v.len() >= 12
                        && v[8] == "raddr"
                        && v[10] == "rport" =>
                {
                    if v[9] != "0.0.0.0"
                        && !format!("{}:{}", v[9], v[11])
                            .parse()
                            .is_ok_and(|endpoint: SocketAddr| bound.contains(&endpoint))
                    {
                        continue;
                    }
                    clean += " raddr 0.0.0.0 rport 0";
                }
                _ => continue,
            }
            found = true;
            lines.push(clean);
        } else if line.starts_with("o=") {
            lines.push("o=- 1 2 IN IP4 0.0.0.0".into())
        } else if line.starts_with("m=") {
            lines.push("m=application 9 UDP/DTLS/SCTP webrtc-datachannel".into())
        } else if line.starts_with("c=") {
            lines.push("c=IN IP4 0.0.0.0".into())
        } else if [
            "v=",
            "s=",
            "t=",
            "a=group:",
            "a=mid:",
            "a=ice-ufrag:",
            "a=ice-pwd:",
            "a=ice-options:",
            "a=fingerprint:",
            "a=setup:",
            "a=sctp-port:",
            "a=max-message-size:",
        ]
        .iter()
        .any(|k| line.starts_with(k))
        {
            lines.push(line.to_string())
        }
    }
    found.then(|| lines.join("\r\n") + "\r\n")
}

struct Update {
    key: String,
    ip: String,
    ports: Vec<u16>,
    until: u64,
    send: mpsc::Sender<Vec<String>>,
}

struct Peer {
    id: String,
    desktop: bool,
    grant: Option<String>,
    p2p: bool,
    turn: bool,
    lease: Option<String>,
    until: u64,
    stop: watch::Sender<bool>,
    update: Mutex<Option<Update>>,
    opened: AtomicBool,
}

impl Peer {
    fn live(&self, office: &Office) -> bool {
        if *self.stop.borrow() || self.until <= now() {
            return false;
        }
        if self.p2p && !office.cloud.get().is_some_and(|c| c.allowed(&self.id)) {
            return false;
        }
        let state = office.data.lock().unwrap();
        state.rows.iter().any(|d| d["id"] == self.id && valid(d))
            && (!self.desktop
                || state
                    .grant(&self.id)
                    .is_some_and(|g| Some(&g.token) == self.grant.as_ref()))
    }
}

#[derive(Default)]
struct Registry {
    closed: bool,
    peers: Vec<Weak<Peer>>,
    cooldown: HashMap<(String, bool), u64>,
}
impl Registry {
    fn active(&mut self) -> Vec<Arc<Peer>> {
        self.peers.retain(|v| v.strong_count() > 0);
        self.cooldown.retain(|_, end| *end > now());
        self.peers.iter().filter_map(Weak::upgrade).collect()
    }
    fn busy(&mut self, id: &str, desktop: bool) -> bool {
        self.active()
            .iter()
            .any(|p| p.id == id && p.desktop == desktop && p.turn && !p.opened.load(SeqCst))
            || self.cooldown.contains_key(&(id.into(), desktop))
    }
    fn register(&mut self, p: &Arc<Peer>) -> Reply<()> {
        let active = self.active();
        let own: Vec<_> = active.iter().filter(|other| other.id == p.id).collect();
        if self.closed
            || active.len() >= 16
            || own.len() >= 6
            || own
                .iter()
                .filter(|other| other.desktop == p.desktop)
                .count()
                >= if p.p2p { 4 } else { 3 }
            || p.turn && self.busy(&p.id, p.desktop)
        {
            return Err(busy());
        }
        self.peers.push(Arc::downgrade(p));
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct Peers {
    office: OnceLock<Weak<Office>>,
    binary: OnceLock<PathBuf>,
    registry: Mutex<Registry>,
}

impl Peers {
    pub fn init(&self, office: &Arc<Office>) {
        let _ = self.office.set(Arc::downgrade(office));
        if cfg!(target_os = "macos") {
            let file = if cfg!(debug_assertions) {
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../codex-remote/runtime/physical-rtc")
            } else {
                let Ok(exe) = std::env::current_exe() else {
                    return;
                };
                let Some(base) = exe.parent() else { return };
                base.join("../Resources/codex-remote/runtime/physical-rtc")
            };
            if file.is_file() {
                let _ = self.binary.set(file);
            }
        }
    }
    pub fn shutdown(&self) {
        let mut registry = self.registry.lock().unwrap();
        registry.closed = true;
        for p in registry.active() {
            p.stop.send_replace(true);
        }
    }
    pub fn revoke(&self, id: &str, public_only: bool) {
        for p in self.registry.lock().unwrap().active() {
            if p.id == id && (!public_only || p.p2p) {
                p.stop.send_replace(true);
            }
        }
    }

    pub fn flags(&self, d: &Value, r: &Request, mut v: Value) -> Value {
        let available = self.binary.get().is_some()
            && d["guest"] != true
            && d["desktopOnly"] != true
            && r.binding.is_empty();
        if r.path == "/api/ping" {
            v["directAvailable"] = json!(available)
        }
        if available {
            let id = s(&d["id"]);
            if let Some(office) = self.office.get().and_then(Weak::upgrade) {
                if let Some(c) = office.cloud.get() {
                    if c.allowed(id) {
                        v["p2pAvailable"] = json!(true)
                    }
                    if c.can_relay(id) {
                        v["turnAvailable"] = json!(true)
                    }
                }
            }
            if r.path == "/api/desktop" && r.body["direct"] == true {
                for k in ["direct", "warmWss", "standbyTurn", "activeEcho"] {
                    v[k] = json!(true)
                }
            }
        }
        v
    }

    fn trickle(
        &self,
        id: &str,
        desktop: bool,
        ip: &str,
        body: &Value,
        grant: &Option<String>,
    ) -> Reply<Value> {
        let key = s(&body["trickle4"]);
        if !safe(key, 32) || !observed(ip) {
            return Err(denied());
        }
        let items = body["mappings"]
            .as_array()
            .filter(|v| (1..=2).contains(&v.len()))
            .ok_or_else(invalid)?;
        if items.iter().any(|v| {
            v["mappedIP"] != ip
                || v["mappedPort"]
                    .as_u64()
                    .is_none_or(|n| !(1024..=65535).contains(&n))
        }) {
            return Err(invalid());
        }
        for p in self.registry.lock().unwrap().active() {
            if p.id != id || p.desktop != desktop || &p.grant != grant || p.opened.load(SeqCst) {
                continue;
            }
            let mut pending = p.update.lock().unwrap();
            if pending
                .as_ref()
                .is_some_and(|u| u.key == key && u.ip == ip && u.until > now())
            {
                let mut u = pending.take().unwrap();
                let lines = reverse(ip, items, &mut u.ports);
                let count = lines.len();
                if count > 0 {
                    u.send.try_send(lines).map_err(|_| unavailable())?;
                }
                return Ok(json!({"added":count}));
            }
        }
        Err(denied())
    }

    // Erase this future because the channel dispatcher shares the HTTP handler.
    pub fn request<'a>(
        &'a self,
        d: &'a Value,
        r: &'a Request,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Reply<Value>> + Send + 'a>> {
        Box::pin(self.request_inner(d, r))
    }
    async fn request_inner(&self, d: &Value, r: &Request) -> Reply<Value> {
        let office = self
            .office
            .get()
            .and_then(Weak::upgrade)
            .ok_or_else(unavailable)?;
        let id = s(&d["id"]);
        let b = &r.body;
        if !r.binding.is_empty()
            || d["guest"] == true
            || d["desktopOnly"] == true
            || r.h("x-codex-identity") != id
        {
            return Err(denied());
        }
        let desktop = b["purpose"] == "desktop";
        if r.path == "/api/turn" {
            let cloud = office.cloud.get().ok_or_else(denied)?;
            if b.get("purpose").is_some() && !desktop && b["purpose"] != "data" {
                return Err(invalid());
            }
            let purpose = if desktop { "desktop" } else { "data" };
            if let Some(value) = b.get("releaseTurn") {
                let lease = s(value);
                if !safe(lease, 32) {
                    return Err(invalid());
                }
                let mut released = cloud.release_relay(id, purpose, lease);
                let mut registry = self.registry.lock().unwrap();
                for p in registry.active() {
                    if p.id == id && p.desktop == desktop && p.lease.as_deref() == Some(lease) {
                        p.stop.send_replace(true);
                        registry.cooldown.insert((id.into(), desktop), now() + 600);
                        released = true;
                    }
                }
                return Ok(json!({"released":released}));
            }
            if self.binary.get().is_none()
                || desktop && office.data.lock().unwrap().grant(id).is_none()
            {
                return Err(denied());
            }
            if self.registry.lock().unwrap().busy(id, desktop) {
                return Err(busy());
            }
            let response = cloud
                .issue_relay(id, purpose, b["managed"] == true)
                .await
                .map_err(|e| (if e.contains("协商中") { 429 } else { 403 }, e))?;
            if desktop && office.data.lock().unwrap().grant(id).is_none() {
                cloud.release_relay(id, purpose, s(&response["leaseId"]));
                return Err(denied());
            }
            return Ok(response);
        }
        if r.path != "/api/direct" {
            return Err(denied());
        }
        if b["diagnostic"] == true {
            return Ok(json!({}));
        }
        if b.get("trickle4").is_some() {
            if !office.cloud.get().is_some_and(|c| c.allowed(id)) {
                return Err(denied());
            }
            let grant = if desktop {
                Some(
                    office
                        .data
                        .lock()
                        .unwrap()
                        .grant(id)
                        .ok_or_else(denied)?
                        .token
                        .clone(),
                )
            } else {
                None
            };
            return self.trickle(id, desktop, r.h("x-dl-observed-ip"), b, &grant);
        }
        self.negotiate(office, d, r, u64::MAX, "")
            .await
            .map(|v| v.0)
    }

    pub async fn scoped<S: AsyncWrite + Unpin>(&self, d: &Value, r: &Request, stream: &mut S) {
        let deadline = r.h("x-dl-deadline").parse::<u64>().unwrap_or(0);
        let scope = r.h("x-dl-scope");
        let answer = async {
            let office = self
                .office
                .get()
                .and_then(Weak::upgrade)
                .ok_or_else(unavailable)?;
            if r.binding.is_empty()
                || !matches!(scope, "chat" | "desktop" | "files")
                || scope != "desktop" && (office.computer || d["desktopOnly"] == true)
                || (scope == "desktop") != (r.body["purpose"] == "desktop")
                || deadline <= now()
                || deadline > now() + 15 * 60_000
                || r.body["p2p"] == true
                || r.body["turn"] == true
            {
                return Err(denied());
            }
            self.negotiate(office, d, r, deadline, scope).await
        }
        .await;
        let (reply, peer) = match answer {
            Ok(v) => v,
            Err((code, _)) => {
                let _=stream.write_all(format!("HTTP/1.1 {code} Error\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}").as_bytes()).await;
                return;
            }
        };
        // Losing this HTTP lease (including host replacement) must cancel
        // only its peer, even when the future is dropped mid-write.
        struct Close(watch::Sender<bool>);
        impl Drop for Close {
            fn drop(&mut self) {
                self.0.send_replace(true);
            }
        }
        let stop = Close(peer);
        if stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nCache-Control: no-store\r\nX-Accel-Buffering: no\r\nConnection: close\r\n\r\n{reply}\n").as_bytes()).await.is_err(){return}
        loop {
            tokio::select! {
                _=stop.0.closed()=>break,
                _=tokio::time::sleep(Duration::from_secs(15))=>if stream.write_all(b"\n").await.is_err(){break}
            }
        }
    }

    async fn negotiate(
        &self,
        office: Arc<Office>,
        d: &Value,
        r: &Request,
        deadline: u64,
        scope: &str,
    ) -> Reply<(Value, watch::Sender<bool>)> {
        let binary = self.binary.get().ok_or_else(unavailable)?;
        let body = &r.body;
        let id = s(&d["id"]);
        if id.is_empty() || d["guest"] == true || r.h("x-codex-identity") != id {
            return Err(denied());
        }
        let desktop = body["purpose"] == "desktop";
        if body.get("purpose").is_some() && !desktop {
            return Err(invalid());
        }
        let grant = if desktop {
            let state = office.data.lock().unwrap();
            let grant = state.grant(id).ok_or_else(denied)?;
            if state
                .grants
                .iter()
                .any(|(other, g)| other != id && g.session != 0 && g.until > now())
            {
                return Err((409, "桌面正由其他设备控制".into()));
            }
            Some(grant.token.clone())
        } else {
            None
        };
        let split = desktop && body["split"] == true;
        let warm = desktop && body["warm"] == true;
        let turn = body["turn"] == true;
        let p2p = body["p2p"] == true;
        if turn && !p2p || p2p && !office.cloud.get().is_some_and(|c| c.allowed(id)) {
            return Err(denied());
        }
        let ip = if p2p && !turn && office.store.is_some() {
            r.h("x-dl-observed-ip")
        } else {
            ""
        };
        let mut items = vec![body.clone()];
        if let Some(maps) = body["mappings"].as_array() {
            items.extend(maps.iter().take(2).cloned())
        }
        let mut ports = Vec::new();
        let sdp = offer(body, turn, reverse(ip, &items, &mut ports))?;
        let lease = if turn {
            office
                .cloud
                .get()
                .ok_or_else(denied)?
                .take_relay(
                    id,
                    if desktop { "desktop" } else { "data" },
                    body["leaseId"].as_str(),
                )
                .map_err(|_| denied())?
        } else {
            Value::Null
        };
        let (stop, mut stop_rx) = watch::channel(false);
        let peer = Arc::new(Peer {
            id: id.into(),
            desktop,
            grant,
            p2p,
            turn,
            lease: lease["leaseId"].as_str().map(str::to_owned),
            until: deadline.min(lease["expiresAt"].as_u64().unwrap_or(u64::MAX)),
            stop: stop.clone(),
            update: Mutex::new(None),
            opened: AtomicBool::new(false),
        });
        if !peer.live(&office) {
            return Err(denied());
        }
        self.registry.lock().unwrap().register(&peer)?;
        let mut options = json!({"sdp":sdp,"p2p":p2p,"split":split});
        if turn {
            options["username"] = lease["ice"]["username"].clone();
            options["credential"] = lease["ice"]["credential"].clone();
        }
        let attempts = if turn {
            lease["ice"]["urls"].as_array().ok_or_else(invalid)?.len()
        } else {
            1
        };
        for index in 0..attempts {
            if !peer.live(&office) {
                return Err(denied());
            }
            if turn {
                options["url"] = lease["ice"]["urls"][index].clone()
            }
            let mut helper = Helper::start(binary)?;
            let answer = tokio::select! {
                _=stop_rx.changed()=>return Err(denied()),
                a=timeout(Duration::from_secs(4),helper.answer(&options,p2p,turn))=>a,
            };
            let local = match answer {
                Ok(Ok(value)) => value,
                Ok(Err((429, _))) => {
                    let mut registry = self.registry.lock().unwrap();
                    for purpose in [true, false] {
                        registry
                            .cooldown
                            .insert((id.into(), purpose), now() + 15000);
                    }
                    return Err(busy());
                }
                _ => {
                    tokio::spawn(helper.close());
                    continue;
                }
            };
            if !peer.live(&office) {
                return Err(denied());
            }
            let (updates, rx) = mpsc::channel(1);
            let mut result =
                json!({"sdp":local,"split":split,"warm":warm,"chatStandby":turn && !desktop});
            if observed(ip) && ports.len() < 3 {
                let key = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 24]>());
                result["trickle4"] = json!(key);
                *peer.update.lock().unwrap() = Some(Update {
                    key,
                    ip: ip.into(),
                    ports,
                    until: now() + 4000,
                    send: updates,
                });
            }
            let mut device = d.clone();
            device["_rtcScope"] = json!(scope);
            device["_rtcSplit"] = json!(split);
            device["_rtcWarm"] = json!(warm);
            tokio::spawn(async move {
                tokio::select! {
                    _=stop_rx.changed()=>(),
                    _=helper.run(&office,&peer,device,rx)=>(),
                }
                drop(stop_rx);
                helper.close().await;
            });
            return Ok((result, stop));
        }
        Err(unavailable())
    }
}
struct Helper {
    child: Child,
    input: ChildStdin,
    lines: tokio::io::Lines<BufReader<ChildStdout>>,
}

impl Helper {
    fn start(file: &PathBuf) -> Reply<Self> {
        let mut child = Command::new(file)
            .kill_on_drop(true)
            .env_clear()
            .env("HOME", std::env::home_dir().ok_or_else(unavailable)?)
            .env(
                "DEVLAUNCHER_SERVER_PROFILE",
                server::current().map_or("", |s| &s.profile),
            )
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .env("GOMAXPROCS", "2")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| unavailable())?;
        let input = child.stdin.take().ok_or_else(unavailable)?;
        let lines = BufReader::new(child.stdout.take().ok_or_else(unavailable)?).lines();
        Ok(Self {
            child,
            input,
            lines,
        })
    }
    async fn close(mut self) {
        drop(self.input);
        drop(self.lines);
        if timeout(Duration::from_secs(4), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
    }
    async fn write(&mut self, v: &Value) -> Reply<()> {
        let mut bytes = serde_json::to_vec(v).map_err(|_| invalid())?;
        bytes.push(b'\n');
        timeout(Duration::from_secs(3), self.input.write_all(&bytes))
            .await
            .map_err(|_| unavailable())?
            .map_err(|_| unavailable())
    }
    async fn next(&mut self) -> Reply<Value> {
        let line = self
            .lines
            .next_line()
            .await
            .map_err(|_| unavailable())?
            .ok_or_else(unavailable)?;
        serde_json::from_str(&line).map_err(|_| unavailable())
    }
    async fn answer(&mut self, options: &Value, p2p: bool, turn: bool) -> Reply<String> {
        self.write(options).await?;
        let mut hardware = false;
        let mut bound = HashSet::new();
        loop {
            let event = self.next().await?;
            match s(&event["event"]) {
                "bound" => {
                    let index = s(&event["iface"])
                        .strip_prefix("en")
                        .ok_or_else(unavailable)?;
                    if index.is_empty() || !index.bytes().all(|b| b.is_ascii_digit()) {
                        return Err(unavailable());
                    }
                    hardware = true;
                    if let Ok(endpoint) = s(&event["endpoint"]).parse::<SocketAddr>() {
                        bound.insert(endpoint);
                    }
                }
                "answer" if hardware => {
                    if let Some(local) = answer(s(&event["sdp"]), &bound, p2p, turn) {
                        return Ok(local);
                    }
                    if turn && matches!(event["errorCode"].as_u64(), Some(486 | 508)) {
                        return Err(busy());
                    }
                    return Err(unavailable());
                }
                "answer" | "close" => return Err(unavailable()),
                _ => (),
            }
        }
    }

    async fn run(
        &mut self,
        office: &Office,
        p: &Peer,
        device: Value,
        mut updates: mpsc::Receiver<Vec<String>>,
    ) {
        let (to_app, input) = mpsc::channel::<Packet>(64);
        let (output, mut from_app) = mpsc::channel::<Packet>(32);
        let mut update = true;
        let mut disconnected = None;
        let mut ticks = interval(Duration::from_millis(350));
        let start = now();
        let mut control = false;
        let mut media = device["_rtcSplit"] != true;
        let handler = office.channel(device, p.desktop, p.turn, input, output);
        tokio::pin!(handler);
        let mut pending = [0u64; 2];
        let mut buffered = [0u64; 2];
        loop {
            let opened = control && media;
            tokio::select! {
                _=ticks.tick()=>{
                    if !p.live(office) || !opened && now()>start+10000 || disconnected.is_some_and(|t|now()>t){return}
                }
                _=&mut handler,if opened=>return,
                lines=updates.recv(),if update=>{
                    update=false;
                    for candidate in lines.unwrap_or_default(){
                        if self.write(&json!({"candidate":candidate})).await.is_err(){return}
                    }
                }
                packet=from_app.recv(),if opened && pending.iter().sum::<u64>() < 512*1024 && buffered.iter().sum::<u64>()<1024*1024=>{
                    let Some(packet)=packet else{return};
                    if packet.data.len()>65536{return}
                    pending[packet.media as usize]+=packet.data.len() as u64;
                    if self.write(&json!({"media":packet.media,"text":packet.text,"data":STANDARD.encode(&packet.data)})).await.is_err(){return}
                }
                event=self.next()=>{
                    let Ok(v)=event else{return};
                    let lane=(v["media"]==true) as usize;
                    match s(&v["event"]){
                        "open"=>{
                            if lane==1{media=true}else{control=true}
                            if control && media{
                                p.opened.store(true,SeqCst);
                                p.update.lock().unwrap().take();
                            }
                        }
                        "message"=>{
                            let Ok(data)=STANDARD.decode(s(&v["data"])) else{return};
                            if !control || lane!=0 || data.len()>65536 || to_app.try_send(Packet{media:false,text:v["text"]==true,data}).is_err(){return}
                        }
                        "sent"|"drain"=>{
                            pending[lane]=pending[lane].saturating_sub(v["size"].as_u64().unwrap_or(0));
                            buffered[lane]=v["buffer"].as_u64().unwrap_or(0);
                        }
                        "state"=>match s(&v["state"]){
                            "failed"|"closed"=>return,
                            "disconnected"=>disconnected=Some(now()+2500),
                            _=>disconnected=None
                        },
                        "close"=>return,
                        _=>()
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn direct_offers_only_use_confirmed_addresses() {
        let mut ports = vec![];
        let inputs = [
            json!({"mappedIP":"10.0.0.1","mappedPort":3456}),
            json!({"mappedIP":"8.8.8.8","mappedPort":4567}),
        ];
        assert!(reverse("10.0.0.1", &inputs, &mut ports).is_empty());
        assert_eq!(reverse("8.8.8.8", &inputs, &mut ports).len(), 1);
        assert!(reverse("8.8.8.8", &inputs, &mut ports).is_empty());
        let mut body = json!({"ufrag":"ABCD","pwd":"A".repeat(22),"fingerprint":vec!["AA";32].join(":"),"relayPorts":[49160]});
        assert!(offer(&body, true, vec![])
            .unwrap()
            .contains(&server::current().unwrap().ip.to_string()));
        body["relayPorts"] = json!([1234]);
        assert!(offer(&body, true, vec![]).is_err());
        body["pwd"] = json!("A".repeat(22) + "\r\n");
        assert!(offer(&body, false, vec![]).is_err());
    }
    #[test]
    fn lan_answers_only_publish_bound_sockets() {
        let bound = HashSet::from(["192.168.0.1:8000".parse().unwrap()]);
        let sdp="a=candidate:1 1 udp 1 192.168.0.1 8000 typ host\r\na=candidate:2 1 udp 1 10.0.0.1 8000 typ host\r\n";
        let answer = answer(sdp, &bound, false, false).unwrap();
        assert!(answer.contains("192.168.0.1") && !answer.contains("10.0.0.1"));
    }
}
