// The Windows computer service lives only for the lifetime of DevLauncher.
// No launch agent or loopback management listener is needed.
use super::*;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::oneshot;

pub(super) type Replies = HashMap<u64, oneshot::Sender<Result<Value, String>>>;

pub(super) fn command(base: &Path) -> Result<Command, String> {
    server::current().ok_or(server::UNCONFIGURED)?;
    let mut worker = office_command()?;
    worker
        .current_dir(base)
        .args(["--background", "--desktop-only"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    Ok(worker)
}

pub(super) fn resolve(runtime: &mut Runtime, reply: &Value) {
    let Some(tx) = reply["controlId"]
        .as_u64()
        .and_then(|id| runtime.replies.remove(&id))
    else {
        return;
    };
    let result = if reply["type"] == "rejected" {
        Err(reply["message"]
            .as_str()
            .unwrap_or("远程办公请求失败")
            .to_owned())
    } else {
        let mut state = runtime.snapshot.clone().unwrap_or_default();
        for key in ["routeHandoff", "connectInvite"] {
            if let Some(value) = reply.get(key) {
                state[key] = value.clone();
            }
        }
        Ok(json!({"state":state, "running":true, "background":{"installed":true}}))
    };
    let _ = tx.send(result);
}

pub(super) async fn send(remote: &Remote, request: &Request) -> Result<Value, String> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let mut message = request.message().ok_or("不支持的设备组操作")?;
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    message["controlId"] = json!(id);
    let (tx, rx) = oneshot::channel();
    {
        let mut runtime = remote.0.lock().unwrap();
        if !runtime.cloud || runtime.snapshot.is_none() {
            return Err("请先启动电脑互控服务".into());
        }
        runtime
            .tx
            .as_ref()
            .ok_or("服务正在关闭")?
            .try_send(message)
            .map_err(|_| "服务忙，请重试")?;
        runtime.replies.insert(id, tx);
    }
    match tokio::time::timeout(Duration::from_secs(12), rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("远程办公已关闭".into()),
        Err(_) => {
            remote.0.lock().unwrap().replies.remove(&id);
            Err("设备请求超时，请刷新设备列表".into())
        }
    }
}

pub(super) fn trust_duration(state: &Value, id: &str) -> Result<Duration, String> {
    let device = state["devices"]
        .as_array()
        .and_then(|rows| rows.iter().find(|d| d["id"] == id))
        .ok_or("请重新配对电脑")?;
    let created = device["createdAt"].as_u64().ok_or("无效的配对时间")?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "请检查系统时间")?;
    if state["desktopOnly"] != true || !can_share_desktop(state, id) {
        return Err("请先配对并确认远控权限".into());
    }
    let elapsed = now
        .checked_sub(Duration::from_millis(created))
        .ok_or("请检查系统时间")?;
    Duration::from_secs(PAIRED_MINUTES * 60)
        .checked_sub(elapsed)
        .filter(|d| !d.is_zero())
        .ok_or_else(|| "配对已过期".into())
}

pub(super) fn restore(app: tauri::AppHandle, remote: Remote, state: &Value) {
    let trusted: Vec<_> = state["devices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["desktopTrusted"] == true)
        .filter_map(|row| row["id"].as_str().map(str::to_owned))
        .collect();
    if trusted.is_empty() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        for id in trusted {
            let _lock = remote.1.lock().await;
            // Recheck after taking the lock so a concurrent revoke always wins.
            let valid = remote.0.lock().unwrap().snapshot.as_ref().is_some_and(|s| {
                s["devices"].as_array().is_some_and(|rows| {
                    rows.iter().any(|d| {
                        d["id"] == id && d["desktopTrusted"] == true && d["desktop"] != true
                    })
                })
            });
            if !valid {
                continue;
            }
            let request = Request::Desktop {
                id,
                enabled: true,
                minutes: Some(PAIRED_MINUTES),
                invitation: None,
            };
            if let Err(e) = manage_locked(&app, &remote, request, true).await {
                eprintln!("无法恢复电脑远控授权：{e}");
            }
        }
    });
}
