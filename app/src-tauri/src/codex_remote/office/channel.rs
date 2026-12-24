//! The authenticated RTC channel supplies neither cookies nor arbitrary HTTP headers.
use super::{http::Request, rtc::Packet, *};
use base64::Engine;
use futures_util::{sink, stream, StreamExt};
use tokio::sync::mpsc::{Receiver, Sender};
use tokio_tungstenite::tungstenite::{Error, Message};
impl Office {
    pub(super) async fn channel(
        &self,
        d: Value,
        desktop: bool,
        turn: bool,
        mut input: Receiver<Packet>,
        output: Sender<Packet>,
    ) {
        let id = s(&d["id"]);
        if desktop {
            let split = d["_rtcSplit"] == true;
            let source = stream::unfold(input, |mut rx| async move {
                let p = rx.recv().await?;
                if p.media || !p.text || p.data.len() > 16384 {
                    return None;
                }
                Some((
                    Ok::<_, Error>(Message::text(String::from_utf8(p.data).ok()?)),
                    rx,
                ))
            });
            let sink = sink::unfold(output, move |tx, msg: Message| async move {
                let media = split
                    && (msg.is_binary() || msg.to_text().is_ok_and(|t| t.starts_with("frame:")));
                tx.send(Packet {
                    media,
                    text: msg.is_text(),
                    data: msg.into_data().to_vec(),
                })
                .await
                .map_err(|_| Error::ConnectionClosed)?;
                Ok::<_, Error>(tx)
            });
            self.relay(
                id,
                Box::pin(sink),
                Box::pin(source),
                true,
                d["_rtcWarm"] == true,
                turn,
            )
            .await;
            return;
        }
        let scope = s(&d["_rtcScope"]);
        let mut last = 0u32;
        let mut events = scope != "files";
        let mut rev = String::new();
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        let mut idle = tokio::time::Instant::now();
        let mut tasks = stream::FuturesUnordered::new();
        let mut cancelled = std::collections::HashSet::new();
        loop {
            let p = tokio::select! {
            packet=input.recv()=>match packet{Some(p) if p.text&&p.data.len()<=8192=>p,_=>return},
            _=tick.tick()=>{
            if idle.elapsed()>Duration::from_secs(65){return}
            let current={let a=self.data.lock().unwrap();let Some(dev)=a.rows.iter().find(|row|row["id"]==id&&valid(row))else{return};a.public(dev)};
            if events{let next=format!("{}{}",self.ai.revision_for(&d),current);if next!=rev&&!rev.is_empty()&&output.send(Packet{media:false,text:true,data:b"change".to_vec()}).await.is_err(){return}rev=next;}
            continue
            },
            result=tasks.next(),if !tasks.is_empty()=>{if let Some((seq,ok))=result{cancelled.remove(&seq);if ok==false{return}}continue}
            };
            idle = tokio::time::Instant::now();
            let Ok(v) = serde_json::from_slice::<Value>(&p.data) else {
                return;
            };
            let Some(seq) = v[0].as_u64().and_then(|n| u32::try_from(n).ok()) else {
                return;
            };
            let path = s(&v[1]);
            let route = path.split('?').next().unwrap_or("");
            if seq == 0 && matches!(path, "pause" | "resume") {
                events = scope != "files" && path == "resume";
                continue;
            }
            if path == "cancel" {
                if cancelled.len() < 24 {
                    cancelled.insert(seq);
                }
                continue;
            }
            let Some(length) = v[2].as_u64() else { return };
            // Only a personal channel can acknowledge a Mac push. Scoped routes
            // must not gain access to the inbox or another route’s receipts.
            let receipt = route == "drop/received" && scope.is_empty();
            let post = receipt || matches!(route, "send" | "respond" | "interrupt" | "upload");
            let file = matches!(route, "files" | "file" | "upload");
            if seq <= last
                || tasks.len() >= 24
                || !matches!(route, "ping" | "thread" | "quota" | "state" | "image")
                    && !post
                    && !file
                || route != "ping" && (scope == "chat" && file || scope == "files" && !file)
            {
                return;
            }
            last = seq;
            let mut body = Value::Null;
            if post {
                let limit = match route {
                    "send" => 12 * 1024 * 1024,
                    "upload" => 704 * 1024,
                    "drop/received" => 2048,
                    _ => 256 * 1024,
                };
                if length > limit || path != route {
                    return;
                }
                let mut buf = Vec::with_capacity(length as usize);
                while buf.len() < length as usize {
                    let Ok(Some(packet)) = timeout(Duration::from_secs(15), input.recv()).await
                    else {
                        return;
                    };
                    if packet.text
                        || packet.data.is_empty()
                        || packet.data.len() > 16384
                        || buf.len() + packet.data.len() > length as usize
                    {
                        return;
                    }
                    buf.extend(packet.data);
                }
                if v[3].is_object()
                    && route == "upload"
                    && v[3]["cancel"] != true
                    && length <= 524288
                {
                    body = v[3].clone();
                    body["data"] = json!(base64::engine::general_purpose::STANDARD.encode(buf));
                } else {
                    let Ok(value) = serde_json::from_slice::<Value>(&buf) else {
                        return;
                    };
                    body = value
                }
            } else if length != 0 {
                return;
            }
            let request = Request {
                method: if post { "POST" } else { "GET" }.into(),
                path: format!("/api/{path}"),
                headers: HashMap::from([("x-codex-identity".into(), id.to_owned())]),
                body,
                tail: vec![],
                binding: s(&d["groupBinding"]).into(),
                key: s(&d["hash"]).into(),
            };
            let tx = output.clone();
            tasks.push(async move {
                let (status, mime, data) = match self.handle(&request).await {
                    Ok(res) => (200, res.mime, res.data),
                    Err((code, message)) => (
                        code,
                        "application/json".into(),
                        json!({"error":message}).to_string().into_bytes(),
                    ),
                };
                if tx
                    .send(Packet {
                        media: false,
                        text: true,
                        data: json!([seq, status, mime, data.len()])
                            .to_string()
                            .into_bytes(),
                    })
                    .await
                    .is_err()
                {
                    return (seq, false);
                }
                for chunk in data.chunks(16384) {
                    if tx
                        .send(Packet {
                            media: false,
                            text: false,
                            data: [&seq.to_be_bytes()[..], chunk].concat(),
                        })
                        .await
                        .is_err()
                    {
                        return (seq, false);
                    }
                }
                (seq, true)
            });
        }
    }
}
