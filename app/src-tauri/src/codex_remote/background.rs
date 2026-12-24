//! The login service belongs to the signed-in user. A desktop window closing
//! must not drop its socket server or any of its tasks.
mod launch;
use super::Request;
pub(crate) use launch::configure;
use serde_json::{json, Value};
use std::{io::ErrorKind, path::Path, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::UnixStream,
    time::timeout,
};

// Capture this at process startup. Looking up the path after a bundle
// replacement would identify the new binary instead of the running agent.
pub(super) fn image_id() -> Result<[u64; 2], String> {
    use std::os::unix::fs::MetadataExt;
    let m = std::env::current_exe()
        .and_then(std::fs::metadata)
        .map_err(|_| "无法确认后台程序版本")?;
    Ok([m.dev(), m.ino()])
}

const PLIST: &str = "Library/LaunchAgents/com.yisheng.devlauncher.codex-remote-public.plist";
const CONTROL: &str = "Library/Application Support/DevLauncher/codex-remote-public/control.sock";

async fn exchange(
    mut stream: impl AsyncRead + AsyncWrite + Unpin,
    request: Value,
) -> Result<Value, String> {
    let shared = request["action"] == "workspace";
    let approval = request["action"] == "desktopApproval";
    let packet = json!({"action":"desktop", "request": request, "serverProfile":super::server::current().map(|s| &s.profile)});
    let wire = format!("{packet}\n");
    if shared && wire.len() > 12 * 1024 * 1024 {
        return Err("请求过大，请减少附件".into());
    }
    stream
        .write_all(wire.as_bytes())
        .await
        .map_err(|_| "后台服务连接已断开")?;
    let mut line = String::new();
    let limit = if shared { 16 } else { 2 };
    BufReader::new(stream.take(limit * 1024 * 1024))
        .read_line(&mut line)
        .await
        .map_err(|_| "无法读取后台服务响应")?;
    let state: Value =
        serde_json::from_str(&line).map_err(|_| "当前独立服务版本不支持设置页管理")?;
    match state["type"].as_str() {
        Some("desktopApproval") if approval => Ok(state),
        Some("workspace") if shared && state["status"].is_u64() => Ok(state),
        Some("state")
            if !shared
                && state["projects"].is_array()
                && state["devices"].is_array()
                && state["background"].is_boolean() =>
        {
            Ok(state)
        }
        Some("error") => Err(state["message"]
            .as_str()
            .unwrap_or("后台服务操作失败")
            .to_owned()),
        _ => Err("后台服务返回了无法识别的状态".into()),
    }
}

// Only native code accesses this channel. The agent validates approval
// again at publication, so a stale preview cannot start a desktop.
pub(super) async fn approved_desktop(home: &Path, request: Value) -> Result<Value, String> {
    timeout(
        Duration::from_secs(2),
        request_state(&home.join(CONTROL), request),
    )
    .await
    .map_err(|_| "后台服务响应超时")??
    .ok_or_else(|| "未开启后台服务".into())
}

pub(super) async fn workspace(
    home: &Path,
    path: String,
    body: Option<Value>,
) -> Result<Value, String> {
    let read = path == "state" || path.starts_with("thread?id=");
    let write = matches!(path.as_str(), "send" | "respond" | "interrupt");
    if path.len() > 16384
        || !(read && body.is_none() || write && body.as_ref().is_some_and(Value::is_object))
    {
        return Err("不支持的共享会话操作".into());
    }
    let message = json!({"action":"workspace", "path":path, "body":body});
    timeout(
        Duration::from_secs(if read { 20 } else { 65 }),
        request_state(&home.join(CONTROL), message),
    )
    .await
    .map_err(|_| "后台服务响应超时，请刷新确认结果")??
    .ok_or_else(|| "请先在远程办公开启后台服务".into())
}

async fn request_state(path: &Path, message: Value) -> Result<Option<Value>, String> {
    let stream = match UnixStream::connect(path).await {
        Ok(stream) => stream,
        // A stale socket can survive an abnormal exit.
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => {
            return Ok(None)
        }
        Err(_) => return Err("无法访问本机后台服务的控制入口".into()),
    };
    if stream.peer_cred().map(|cred| cred.uid()).ok() != Some(unsafe { libc::getuid() }) {
        return Err("无法确认本机后台服务所属用户".into());
    }
    exchange(stream, message).await.map(Some)
}

// None means no installed or running independent instance owns this service.
// Never start a second process during a launchd restart or loss of IPC.
fn response(
    installed: bool,
    result: Result<Option<Value>, String>,
    request: &Request,
) -> Result<Option<Value>, String> {
    let (mut state, error) = match result {
        Ok(None) if !installed => return Ok(None),
        Ok(state) => (state, None),
        Err(error) if matches!(request, Request::Status) => (None, Some(error)),
        Err(error) => return Err(error),
    };
    if matches!(request, Request::Start { .. } | Request::Stop) {
        return Err("独立服务已启用，请先停用后台服务".into());
    }
    if state.is_none() && request.message().is_some() && !matches!(request, Request::Status) {
        return Err("后台服务正在恢复，请稍后再试".into());
    }
    if let Some(fields) = state.as_mut().and_then(Value::as_object_mut) {
        fields.remove("anytimeClaim");
        fields.remove("agentImage");
    }
    Ok(Some(json!({
        "running":true, "stopping":false, "background":{"installed":installed},
        "state":state, "error":error,
    })))
}

// Claim tickets stay inside the Mac process and the private control socket.
pub(super) async fn anytime_snapshot(home: &Path, ticket: Option<&str>) -> Result<Value, String> {
    let request = match ticket {
        Some(ticket) => json!({"action":"pairAnytime","ticket":ticket}),
        None => json!({"action":"status"}),
    };
    let state = timeout(
        Duration::from_secs(3),
        request_state(&home.join(CONTROL), request),
    )
    .await
    .map_err(|_| "后台服务未响应")??
    .ok_or("请先开启后台服务")?;
    Ok(json!({"running":true,"state":state}))
}

pub(super) async fn dispatch(
    home: &Path,
    base: &Path,
    request: &Request,
) -> Result<Option<Value>, String> {
    match request {
        Request::UpdateBackground => configure(home, base, "update").await?,
        Request::EnableBackground => configure(home, base, "enable").await?,
        Request::DisableBackground => configure(home, base, "disable").await?,
        _ => {}
    }
    let installed = home.join(PLIST).is_file();
    let message = request
        .message()
        .unwrap_or_else(|| json!({"action":"status"}));
    let limit = if matches!(request, Request::Status | Request::Start { .. }) {
        2
    } else {
        12
    };
    let result = timeout(
        Duration::from_secs(limit),
        request_state(&home.join(CONTROL), message),
    )
    .await
    .unwrap_or_else(|_| Err("后台服务未响应，正在重试".into()));
    response(installed, result, request)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn shared_chat_rejects_management_requests_and_responses() {
        for path in ["status", "pair", "guestPair", "stop", "restart", "revoke"] {
            assert!(workspace(Path::new("."), path.into(), None).await.is_err());
        }
        let (client, mut peer) = tokio::io::duplex(4096);
        let state = json!({"type":"state","projects":[],"devices":[],"background":true,
            "portalOrigin":super::super::portal(), "pair":{"code":"private"}});
        peer.write_all(format!("{state}\n").as_bytes())
            .await
            .unwrap();
        assert!(
            exchange(client, json!({"action":"workspace","path":"state"}))
                .await
                .is_err()
        );
    }

    #[test]
    fn private_claim_is_not_forwarded_to_webviews() {
        let state = json!({"anytimeClaim":{"ticket":"private"},"anytimePairSupported":true});
        let snapshot = response(true, Ok(Some(state)), &Request::Status)
            .unwrap()
            .unwrap();
        assert!(snapshot["state"].get("anytimeClaim").is_none());
        assert_eq!(snapshot["state"]["anytimePairSupported"], true);
    }

    #[test]
    fn login_service_reserves_ownership_while_recovering() {
        assert!(response(false, Ok(None), &Request::Status)
            .unwrap()
            .is_none());
        let recovering = response(true, Ok(None), &Request::Status).unwrap().unwrap();
        assert_eq!(recovering["background"]["installed"], true);
        assert_eq!(recovering["running"], true);
        assert!(recovering["state"].is_null());
        let start = serde_json::from_value::<Request>(json!({"action":"start","options":{
            "mode":"preview","origin":"","ip":"","cert":"","codex":"","key":"",
            "port":47831
        }}))
        .unwrap();
        assert!(response(true, Ok(None), &start).is_err());
        assert!(response(false, Err("busy".into()), &start).is_err());
        assert!(response(true, Ok(None), &Request::CancelPair).is_err());
    }

    #[tokio::test]
    async fn independent_pairing_uses_private_channel_and_preserves_scope() {
        let (client, peer) = tokio::io::duplex(4096);
        let mut peer = BufReader::new(peer);
        let message = Request::Pair {
            read_only: true,
            projects: vec!["/project".into()],
        }
        .message()
        .unwrap();
        let state = json!({"type":"state","projects":[],"devices":[],"background":true,
            "url":super::super::portal(),"activeTasks":1});
        let (reply, _) = tokio::join!(exchange(client, message), async {
            let mut line = String::new();
            peer.read_line(&mut line).await.unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(&line).unwrap(),
                json!({
                    "action":"desktop","serverProfile":super::super::server::current().map(|s| &s.profile),"request":{"action":"pair","readOnly":true,"projects":["/project"]}
                })
            );
            peer.write_all(format!("{state}\n").as_bytes())
                .await
                .unwrap();
        });
        assert_eq!(reply.unwrap(), state);
        assert!(Request::EnableBackground.message().is_none());
        assert!(Request::DisableBackground.message().is_none());
    }
}
