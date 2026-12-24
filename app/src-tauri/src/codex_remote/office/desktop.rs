use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::{
    tungstenite::{
        client::IntoClientRequest,
        handshake::derive_accept_key,
        protocol::{Role, WebSocketConfig},
        Message,
    },
    WebSocketStream,
};

struct Session<'a> {
    office: &'a Office,
    id: &'a str,
    generation: u64,
}
impl Session<'_> {
    fn live(&self) -> bool {
        let a = self.office.data.lock().unwrap();
        a.grant(self.id)
            .is_some_and(|g| g.session == self.generation)
            && a.rows
                .iter()
                .any(|d| d["id"] == self.id && valid(d) && full(d))
    }
}
impl Drop for Session<'_> {
    fn drop(&mut self) {
        if let Some(g) = self.office.data.lock().unwrap().grants.get_mut(self.id) {
            if g.session == self.generation {
                g.session = 0
            }
        }
    }
}
impl Office {
    pub(super) async fn desktop<S: AsyncRead + AsyncWrite + Unpin + Send>(
        &self,
        mut st: S,
        r: http::Request,
        id: &str,
    ) {
        if !r.h("upgrade").eq_ignore_ascii_case("websocket")
            || r.h("sec-websocket-version") != "13"
            || r.h("sec-websocket-key").len() != 24
            || !r
                .h("connection")
                .split(',')
                .any(|v| v.trim().eq_ignore_ascii_case("upgrade"))
        {
            return;
        }
        let accept = derive_accept_key(r.h("sec-websocket-key").as_bytes());
        if st.write_all(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n").as_bytes()).await.is_err(){return}
        let config = WebSocketConfig::default()
            .max_message_size(Some(65536))
            .max_frame_size(Some(65536));
        let phone =
            WebSocketStream::from_partially_read(st, r.tail, Role::Server, Some(config)).await;
        let (sink, source) = phone.split();
        self.relay(id, sink, source, false, false, false).await;
    }
    pub(super) async fn relay<T, U, E>(
        &self,
        id: &str,
        mut phone: T,
        mut input: U,
        rtc: bool,
        warm: bool,
        turn: bool,
    ) where
        T: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
        U: futures_util::Stream<Item = Result<Message, E>> + Unpin,
    {
        let Some(g) = self.data.lock().unwrap().grant(id).cloned() else {
            return;
        };
        let mut chunks = rtc;
        if !rtc || warm {
            let login = timeout(Duration::from_secs(20), async {
                let mut warm = warm;
                if warm {
                    phone.send(Message::text("ready")).await.ok()?
                }
                let mut echoes = 0;
                loop {
                    let Some(Ok(Message::Text(raw))) = input.next().await else {
                        return None;
                    };
                    if !warm && raw == "warm" {
                        warm = true;
                        phone.send(Message::text("ready")).await.ok()?;
                        continue;
                    }
                    if warm && raw == "latency" && echoes < 3 {
                        echoes += 1;
                        phone.send(Message::text("latency")).await.ok()?;
                        continue;
                    }
                    let v = serde_json::from_str::<Value>(&raw).ok()?;
                    if warm && v["type"] == "standby" && turn && echoes == 3 {
                        echoes = 0;
                        continue;
                    }
                    return Some(v);
                }
            })
            .await;
            let Ok(Some(login)) = login else { return };
            if login["token"] != g.token {
                return;
            }
            chunks |= login["chunks"] == true;
        }
        #[cfg(target_os = "macos")]
        let mut apps = None;
        let host = format!("127.0.0.1:{}", g.port);
        let Ok(mut request) = format!("ws://{host}/ws").into_client_request() else {
            return;
        };
        request
            .headers_mut()
            .insert("Origin", format!("http://{host}").parse().unwrap());
        let Ok(Ok((mut desktop, res))) = timeout(
            Duration::from_secs(5),
            tokio_tungstenite::connect_async(request),
        )
        .await
        else {
            return;
        };
        if res
            .headers()
            .get("X-DevLauncher-Desktop")
            .map(|v| v.as_bytes())
            != Some(g.instance.as_bytes())
        {
            return;
        }
        let generation = rand::random::<u64>().max(1);
        {
            let mut a = self.data.lock().unwrap();
            if !a
                .grant(id)
                .is_some_and(|active| active.token == g.token && active.instance == g.instance)
            {
                return;
            }
            if a.grants
                .iter()
                .any(|(k, v)| k != id && v.session != 0 && v.until > now())
            {
                return;
            }
            a.grants.get_mut(id).unwrap().session = generation;
        }
        let session = Session {
            office: self,
            id,
            generation,
        };
        if !session.live()
            || desktop
                .send(Message::text(json!({"token":g.token}).to_string()))
                .await
                .is_err()
        {
            return;
        }
        let mut check = tokio::time::interval(Duration::from_millis(250));
        let mut last = tokio::time::Instant::now();
        loop {
            tokio::select! {
            _=check.tick()=>if !session.live()||last.elapsed()>Duration::from_secs(45){break},
            msg=input.next()=>{
            let Some(Ok(Message::Text(mut text)))=msg else{break};
            if !session.live(){break}
            if text=="latency"{if phone.send(Message::text("latency")).await.is_err(){break}continue}
            let Ok(v)=serde_json::from_str::<Value>(&text)else{break};
            if rtc&&v["token"]==g.token{continue}
            #[cfg(target_os="macos")] if matches!(s(&v["type"]),"apps"|"openApp"){
            if let Some(catalog)=&mut apps{let catalog:&mut super::apps::Apps=catalog;if let Some(reply)=catalog.handle(v).await{if !session.live()||phone.send(Message::text(reply.to_string())).await.is_err(){break}}}continue
            }
            last=tokio::time::Instant::now();
            if v["type"]=="frameProgress"{continue}
            if (turn||chunks&&!rtc)&&v["type"]=="video"&&v["route"]!="off"{text=r#"{"type":"video","route":"turn"}"#.into()}
            if desktop.send(Message::Text(text)).await.is_err(){break}
            },
            msg=desktop.next()=>{
            let Some(Ok(msg))=msg else{break};
            #[cfg(target_os="macos")] let msg=if let Message::Text(raw)=&msg{
            if let Ok(mut hello)=serde_json::from_str::<Value>(raw){
            if hello["type"]=="hello"&&hello["mac"]==true{hello["apps"]=json!(true);apps=Some(super::apps::Apps::default());Message::text(hello.to_string())}else{msg}
            }else{msg}}else{msg};
            if !session.live(){break}
            let sent=timeout(Duration::from_secs(10),async{
            match msg{
            Message::Binary(data) if chunks=>{phone.send(Message::text(format!("frame:{}",data.len()))).await?;for block in data.chunks(16384){if !session.live(){return Err(tokio_tungstenite::tungstenite::Error::ConnectionClosed)}phone.send(Message::binary(block.to_vec())).await?;}Ok(())},
            other=>phone.send(other).await
            }}).await;
            if !matches!(sent,Ok(Ok(()))){break}
            }
            }
        }
    }
}
