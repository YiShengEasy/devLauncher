use super::*;
use tokio::io::{AsyncRead, AsyncWrite};
type Error = (u16, String);
type Result<T> = std::result::Result<T, Error>;
fn denied() -> Error {
    (403, "无权访问".into())
}
fn bad() -> Error {
    (400, "请求格式无效".into())
}
fn expired() -> Error {
    (401, "请重新配对".into())
}
fn missing() -> Error {
    (404, "未找到".into())
}
pub(super) struct Request {
    pub method: String,
    pub path: String,
    pub headers: HashMap<String, String>,
    pub body: Value,
    pub tail: Vec<u8>,
    pub binding: String,
    pub key: String,
}
impl Request {
    pub fn h(&self, k: &str) -> &str {
        self.headers.get(k).map(String::as_str).unwrap_or("")
    }
    fn route(&self) -> &str {
        self.path.split('?').next().unwrap_or("")
    }
}
pub(super) struct Response {
    pub mime: String,
    pub data: Vec<u8>,
    cookie: Option<String>,
}
impl Response {
    fn bytes(mime: String, data: Vec<u8>) -> Self {
        Self {
            mime,
            data,
            cookie: None,
        }
    }
    fn json(v: Value) -> Self {
        Self::bytes("application/json".into(), v.to_string().into_bytes())
    }
}
impl Office {
    fn cookie(&self) -> &str {
        if self.url.starts_with("https:") {
            "__Host-codex-remote"
        } else {
            "local-codex-remote"
        }
    }
    async fn read<S: AsyncRead + Unpin>(&self, st: &mut S, scoped: bool) -> Result<Request> {
        let mut buf = Vec::with_capacity(8192);
        let mut r = loop {
            if buf.len() > 32768 || st.read_buf(&mut buf).await.map_err(|_| bad())? == 0 {
                return Err(bad());
            }
            let mut headers = [httparse::EMPTY_HEADER; 80];
            let mut req = httparse::Request::new(&mut headers);
            if let httparse::Status::Complete(n) = req.parse(&buf).map_err(|_| bad())? {
                let mut map = HashMap::new();
                for h in req.headers {
                    let name = h.name.to_ascii_lowercase();
                    let value = std::str::from_utf8(h.value).map_err(|_| bad())?.to_string();
                    if map.insert(name.clone(), value).is_some()
                        && !matches!(
                            name.as_str(),
                            "accept" | "accept-encoding" | "cache-control"
                        )
                    {
                        return Err(bad());
                    }
                }
                break Request {
                    method: req.method.ok_or_else(bad)?.into(),
                    path: req.path.ok_or_else(bad)?.into(),
                    headers: map,
                    body: Value::Null,
                    tail: buf[n..].to_vec(),
                    binding: String::new(),
                    key: String::new(),
                };
            }
        };
        let host = self.url.split_once("://").ok_or_else(denied)?.1;
        if !host.eq_ignore_ascii_case(r.h("host"))
            || !r.path.starts_with('/')
            || r.path.starts_with("//")
            || !matches!(r.method.as_str(), "GET" | "POST" | "HEAD")
            || r.headers.contains_key("transfer-encoding")
            || !matches!(r.h("sec-fetch-site"), "" | "same-origin" | "none")
            || ((r.method == "POST" || !r.h("origin").is_empty() || r.path == "/desktop/ws")
                && r.h("origin") != self.url)
        {
            return Err(denied());
        }
        if scoped {
            let b = r.h("x-dl-pairing");
            if !b
                .split_once('.')
                .is_some_and(|(x, y)| safe(x, 22) && safe(y, 22) && x != y)
            {
                return Err(denied());
            }
            r.binding = b.into()
        } else if self.computer {
            return Err(denied());
        }
        if let Some(raw) = r
            .h("cookie")
            .split(';')
            .filter_map(|v| v.trim().split_once('='))
            .find_map(|(k, v)| (k == self.cookie() && safe(v, 43)).then_some(v))
        {
            r.key = pairing::hash(raw, &r.binding, self.store.is_some())
        }
        if r.method == "POST" {
            if r.h("x-codex-remote") != "1"
                || r.h("content-type").split(';').next() != Some("application/json")
            {
                return Err(denied());
            }
            let len = r.h("content-length").parse::<usize>().map_err(|_| bad())?;
            let max = match r.route() {
                "/api/send" => 12 * 1024 * 1024,
                "/api/upload" => 704 * 1024,
                "/api/respond" | "/api/interrupt" => 256 * 1024,
                _ => 2048,
            };
            if len > max || r.tail.len() > len {
                return Err(bad());
            }
            let n = r.tail.len();
            r.tail.resize(len, 0);
            st.read_exact(&mut r.tail[n..]).await.map_err(|_| bad())?;
            r.body = serde_json::from_slice(&r.tail).map_err(|_| bad())?;
            r.tail.clear();
        }
        Ok(r)
    }
    fn device(&self, r: &Request) -> Result<Value> {
        let mut a = self.data.lock().unwrap();
        let d = a
            .rows
            .iter()
            .find(|d| d["hash"] == r.key && valid(d))
            .cloned()
            .ok_or_else(expired)?;
        let id = s(&d["id"]);
        if (!r.h("x-codex-identity").is_empty() && r.h("x-codex-identity") != id)
            || (!r.binding.is_empty() && d["groupBinding"] != r.binding)
        {
            return Err(expired());
        }
        // The relay sets the scope from the approved session. A header alone
        // never grants access: require this exact browser pairing and local grant.
        // Older scoped pairings can lack the desktopOnly marker. Keep
        // their desktop grants but check each newly supported scope.
        if self.computer || !r.binding.is_empty() || d["desktopOnly"] == true {
            if r.binding.is_empty() || !full(&d) {
                return Err(denied());
            }
            let allowed = match r.h("x-dl-scope") {
                "files"
                    if (!self.computer || cfg!(windows))
                        && d["groupFiles"] == true
                        && d["files"].is_object() =>
                {
                    matches!(
                        r.route(),
                        "/api/ping"
                            | "/api/state"
                            | "/api/files"
                            | "/api/file"
                            | "/api/upload"
                            | "/api/drop/received"
                    )
                }
                "chat" if (!self.computer || cfg!(windows)) && d["groupCodex"] == true => matches!(
                    r.route(),
                    "/api/ping"
                        | "/api/state"
                        | "/api/thread"
                        | "/api/quota"
                        | "/api/image"
                        | "/api/events"
                        | "/api/send"
                        | "/api/respond"
                        | "/api/interrupt"
                ),
                "" | "desktop" => matches!(
                    r.route(),
                    "/api/desktop" | "/api/ping" | "/desktop/ws" | "/api/rtc"
                ),
                _ => false,
            };
            if !allowed {
                return Err(denied());
            }
        }
        if d["guest"] != true
            && d["projects"] == json!([])
            && now().saturating_sub(*a.seen.get(id).unwrap_or(&0)) >= 15000
        {
            a.seen.insert(id.into(), now());
            drop(a);
            if let Some(c) = self.cloud.get() {
                c.touch(id)
            }
        }
        Ok(d)
    }
    pub(super) async fn serve<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
        &self,
        mut st: S,
        scoped: bool,
    ) {
        let result = match timeout(Duration::from_secs(25), self.read(&mut st, scoped)).await {
            Ok(Ok(r)) => {
                #[cfg(target_os = "macos")]
                if scoped && r.method == "POST" && r.path == "/api/rtc" {
                    if let Ok(d) = self.device(&r) {
                        self.rtc.scoped(&d, &r, &mut st).await;
                        return;
                    }
                }
                if r.method == "GET" && r.path == "/desktop/ws" {
                    if let Ok(d) = self.device(&r) {
                        if full(&d) {
                            self.desktop(st, r, s(&d["id"])).await;
                            return;
                        }
                    }
                    Err(expired())
                } else if r.method == "GET" && r.path == "/api/events" && self.device(&r).is_ok() {
                    if st.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: close\r\n\r\nretry: 4000\n\n").await.is_err(){return}
                    let mut previous = String::new();
                    loop {
                        tokio::time::sleep(Duration::from_secs(2)).await;
                        let Ok(d) = self.device(&r) else { break };
                        let rev = self.ai.revision_for(&d);
                        let current = format!("{rev}{}", self.data.lock().unwrap().public(&d));
                        let msg = if current == previous {
                            ": keepalive\n\n"
                        } else {
                            "data: {}\n\n"
                        };
                        previous = current;
                        if st.write_all(msg.as_bytes()).await.is_err() {
                            break;
                        }
                    }
                    return;
                } else {
                    self.handle(&r).await
                }
            }
            Ok(Err(e)) => Err(e),
            Err(_) => return,
        };
        let (status, out) = match result {
            Ok(o) => (200, o),
            Err((status, message)) => (status, Response::json(json!({"error":message}))),
        };
        let cookie = out
            .cookie
            .map(|v| {
                format!(
                    "Set-Cookie: {}={}; Path=/; HttpOnly; SameSite=Strict{}; Max-Age={}\r\n",
                    self.cookie(),
                    v,
                    if self.url.starts_with("https:") {
                        "; Secure"
                    } else {
                        ""
                    },
                    if v.is_empty() { 0 } else { 604800 }
                )
            })
            .unwrap_or_default();
        let wire=format!("HTTP/1.1 {status} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\n{cookie}Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nCross-Origin-Resource-Policy: same-origin\r\nContent-Security-Policy: default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:; connect-src 'self' wss://{}\r\nConnection: close\r\n\r\n",if status==200{"OK"}else{"Error"},out.mime,out.data.len(),self.url.split_once("://").unwrap().1);
        let _ = st.write_all(wire.as_bytes()).await;
        let _ = st.write_all(&out.data).await;
        let _ = st.shutdown().await;
    }
    pub(super) async fn handle(&self, r: &Request) -> Result<Response> {
        let path = r.route();
        let post = r.method == "POST";
        if !path.starts_with("/api/") {
            if post || self.store.is_some() {
                return Err(missing());
            }
            let mut name = path.trim_start_matches('/').to_string();
            if path.ends_with('/') {
                name.push_str("index.html")
            }
            if !name.split('/').all(|part| {
                !part.starts_with('.')
                    && part
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
            }) {
                return Err(missing());
            }
            let mime = match name.rsplit('.').next().unwrap_or("") {
                "html" => "text/html; charset=utf-8",
                "js" | "mjs" => "text/javascript",
                "css" => "text/css",
                "png" => "image/png",
                "svg" => "image/svg+xml",
                "json" | "webmanifest" => "application/json",
                "woff2" => "font/woff2",
                _ => "application/octet-stream",
            };
            let data = tokio::fs::read(PathBuf::from("dist").join(name))
                .await
                .map_err(|_| missing())?;
            return Ok(Response::bytes(mime.into(), data));
        }
        if r.method == "HEAD" {
            return Err(missing());
        }
        if path == "/api/pair" && post {
            let (v, cookie) = self.redeem(&r.body, &r.key, &r.binding, r.h("x-dl-request"))?;
            let mut reply = Response::json(v);
            reply.cookie = cookie;
            return Ok(reply);
        }
        let d = self.device(r)?;
        let id = s(&d["id"]);
        let identity = r.h("x-codex-identity") == id;
        let transport = if !r.headers.contains_key("host") {
            "lan"
        } else if self.url.starts_with("http:") {
            "preview"
        } else if tauri::Url::parse(&self.url)
            .ok()
            .and_then(|u| u.host_str()?.parse::<std::net::Ipv4Addr>().ok())
            .is_some_and(|ip| ip.is_private())
        {
            "lan"
        } else {
            "public"
        };
        let v = match (post, path) {
            #[cfg(target_os = "macos")]
            (true, "/api/direct" | "/api/turn")
                if identity && d["guest"] != true && r.binding.is_empty() =>
            {
                self.rtc.request(&d, r).await?
            }
            (false, "/api/ping") => json!({"route":transport,"directAvailable":false}),
            (false, "/api/desktop") if !r.binding.is_empty() && full(&d) => {
                json!({"identity":id,"desktop":self.data.lock().unwrap().grant(id).is_some()})
            }
            (true, "/api/desktop") if full(&d) && identity => {
                let a = self.data.lock().unwrap();
                let g = a.grant(id).ok_or_else(denied)?;
                if a.grants
                    .iter()
                    .any(|(k, v)| k != id && v.session != 0 && v.until > now())
                {
                    return Err((409, "其他设备正在控制桌面".into()));
                }
                json!({"token":g.token,"chunks":r.body["chunks"]==true})
            }
            (true, "/api/desktop") => return Err(denied()),
            (_, "/api/connect") if identity && d["guest"] != true && d["projects"] == json!([]) => {
                let c = self.cloud.get().ok_or_else(denied)?;
                if post {
                    if !matches!(
                        s(&r.body["operation"]),
                        "join"
                            | "leave"
                            | "favorite"
                            | "approveMember"
                            | "approveDesktop"
                            | "declineDesktop"
                    ) {
                        return Err(denied());
                    }
                    c.run(r.body.clone(), Some(id))
                        .await
                        .map_err(|e| (400, e))?;
                    self.device(r)?;
                }
                c.status(Some(id))
            }
            (true, "/api/logout") => {
                self.revoke(id, false).map_err(|e| (500, e))?;
                let mut res = Response::json(json!({"ok":true}));
                res.cookie = Some(String::new());
                return Ok(res);
            }
            (false, "/api/state") if !r.binding.is_empty() && r.h("x-dl-scope") == "files" => {
                let a = self.data.lock().unwrap();
                if !a.rows.contains(&d) {
                    return Err(expired());
                }
                let grant = a.files.summary(&d);
                if grant.is_null() {
                    return Err(denied());
                }
                json!({"identity":id, "host":"", "mode":"local", "readOnly":d["readOnly"],
                    "files":grant, "drop":a.files.drop_item(id),
                    "projects":[], "threads":[], "requests":[], "models":[]})
            }
            (false, "/api/file" | "/api/files") | (true, "/api/upload" | "/api/drop/received")
                if identity && d["guest"] != true =>
            {
                let query = query(&r.path);
                let mut a = self.data.lock().unwrap();
                if !a.rows.contains(&d) {
                    return Err(expired());
                }
                let (mime, bytes) = a.files.api(&d, &r.method, path, &query, &r.body)?;
                return Ok(Response::bytes(mime, bytes));
            }
            (false, "/api/image") => {
                let ai = self.ai.clone();
                let dev = d.clone();
                let params = query(&r.path);
                let (mime, bytes) =
                    tokio::task::spawn_blocking(move || ai.image(&dev, s(&params["ref"])))
                        .await
                        .map_err(|_| missing())??;
                self.device(r)?;
                return Ok(Response::bytes(mime, bytes));
            }
            (false, "/api/state" | "/api/thread" | "/api/quota")
            | (true, "/api/send" | "/api/respond" | "/api/interrupt") => {
                if path == "/api/quota" && !full(&d) || post && d["readOnly"] == true {
                    return Err(denied());
                }
                let ai = self.ai.clone();
                let dev = d.clone();
                let target = r.path[5..].to_string();
                let body = post.then(|| r.body.clone());
                let mut v = tokio::task::spawn_blocking(move || ai.request(&dev, &target, body))
                    .await
                    .map_err(|_| (502, "会话服务不可用".to_string()))??;
                let current = self.device(r)?;
                if path == "/api/state" {
                    let a = self.data.lock().unwrap();
                    v["identity"] = json!(id);
                    v["transport"] = json!(transport);
                    v["canReadQuota"] = json!(full(&d));
                    if r.binding.is_empty() {
                        v["desktop"] = json!(a.grant(id).is_some());
                        v["desktopUntil"] = json!(a.grant(id).map(|g| g.until));
                        v["files"] = a.files.summary(&current);
                        v["drop"] = a.files.drop_item(id);
                    }
                }
                v
            }
            _ => return Err(missing()),
        };
        #[cfg(target_os = "macos")]
        let v = if matches!(path, "/api/desktop" | "/api/ping") {
            self.rtc.flags(&d, r, v)
        } else {
            v
        };
        #[cfg(target_os = "macos")]
        let v = if path == "/api/ping" && !r.headers.contains_key("host") {
            json!({"route":"lan","directAvailable":false,"p2pAvailable":self.cloud.get().is_some_and(|c|c.allowed(id))})
        } else {
            v
        };
        Ok(Response::json(v))
    }
}
fn query(path: &str) -> Value {
    let mut v = json!({});
    if let Ok(url) = tauri::Url::parse(&format!("https://localhost{path}")) {
        for (k, val) in url.query_pairs() {
            v[k.as_ref()] = json!(val)
        }
    }
    v
}
