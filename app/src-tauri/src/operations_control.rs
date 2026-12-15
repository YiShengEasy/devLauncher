use crate::operations;
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{io::Write, path::PathBuf};
use tauri::Manager;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const DISCOVERY_FILE: &str = "operations-control.json";
const MAX_REQUEST_BYTES: usize = 16 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Discovery {
    port: u16,
    token: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    token: String,
    action: String,
    project_id: Option<String>,
    expected_revision: Option<u64>,
    plan_id: Option<String>,
}

struct ControlState {
    token: String,
}

fn discovery_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(DISCOVERY_FILE))
}

pub fn setup(app: &tauri::AppHandle) -> Result<(), String> {
    let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .map_err(|e| e.to_string())?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let mut random = [0u8; 32];
    OsRng.fill_bytes(&mut random);
    let token: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let path = discovery_path(app)?;
    let parent = path.parent().ok_or("无效的运维配置目录")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    file.write_all(
        &serde_json::to_vec(&Discovery {
            port,
            token: token.clone(),
        })
        .map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(&path).map_err(|e| e.to_string())?;
    app.manage(ControlState {
        token: token.clone(),
    });
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(listener) {
            Ok(listener) => listener,
            Err(error) => {
                eprintln!("operations MCP listener failed: {error}");
                return;
            }
        };
        while let Ok((stream, address)) = listener.accept().await {
            if !address.ip().is_loopback() {
                continue;
            }
            let app = app.clone();
            let token = token.clone();
            tokio::spawn(async move { serve(stream, app, token).await });
        }
    });
    Ok(())
}

pub fn cleanup(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<ControlState>() else {
        return;
    };
    let Ok(path) = discovery_path(app) else {
        return;
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return;
    };
    if serde_json::from_slice::<Discovery>(&bytes)
        .is_ok_and(|discovery| discovery.token == state.token)
    {
        let _ = std::fs::remove_file(path);
    }
}

async fn serve(mut stream: tokio::net::TcpStream, app: tauri::AppHandle, token: String) {
    let response = match tokio::time::timeout(std::time::Duration::from_secs(3), async {
        let mut bytes = Vec::new();
        let mut buffer = [0u8; 1024];
        loop {
            let count = stream
                .read(&mut buffer)
                .await
                .map_err(|_| "INVALID_REQUEST")?;
            if count == 0 {
                return Err("INVALID_REQUEST");
            }
            bytes.extend_from_slice(&buffer[..count]);
            if bytes.len() > MAX_REQUEST_BYTES {
                return Err("INVALID_REQUEST");
            }
            if bytes.last() == Some(&b'\n') {
                break;
            }
        }
        serde_json::from_slice::<Request>(&bytes).map_err(|_| "INVALID_REQUEST")
    })
    .await
    {
        Ok(Ok(request)) => dispatch(app, &token, request).await,
        _ => json!({ "ok": false, "code": "INVALID_REQUEST", "message": "无效的运维请求" }),
    };
    if let Ok(mut bytes) = serde_json::to_vec(&response) {
        bytes.push(b'\n');
        let _ = stream.write_all(&bytes).await;
    }
}

async fn dispatch(app: tauri::AppHandle, token: &str, request: Request) -> Value {
    if request.token != token {
        return json!({ "ok": false, "code": "UNAUTHORIZED", "message": "运维连接未授权" });
    }
    match request.action.as_str() {
        "list" => match operations::operations_load(app.clone()).await {
            Ok(desktop) => json!({
                "ok": true,
                "data": {
                    "revision": desktop.revision,
                    "projects": desktop.projects.iter().map(|p| json!({
                        "id": p.id, "name": p.name, "group": p.group,
                        "environment": p.environment, "defaultPlanId": p.default_plan(),
                        "nextPlanId": operations::next_plan(&app.state(), p).ok(),
                        "plans": p.launch_plan("original").ok().iter().chain(p.launch_plans.iter())
                            .map(|plan| json!({ "id": plan.id, "name": plan.name })).collect::<Vec<_>>(),
                    })).collect::<Vec<_>>(),
                }
            }),
            Err(_) => failed(),
        },
        "status" | "prepare" | "start" | "stop" | "restart" | "select" => {
            if (matches!(request.action.as_str(), "select" | "prepare")
                && request.plan_id.is_none())
                || (matches!(request.action.as_str(), "stop" | "status")
                    && request.plan_id.is_some())
            {
                return invalid();
            }
            let Some(project_id) = request
                .project_id
                .filter(|id| !id.is_empty() && id.len() <= 200)
            else {
                return invalid();
            };
            let result = if request.action == "status" {
                operations::control_status(app, project_id)
                    .await
                    .map_err(operations::LaunchError::from)
            } else if let Some(revision) = request.expected_revision {
                operations::control_action(
                    app,
                    &request.action,
                    project_id,
                    request.plan_id,
                    revision,
                )
                .await
            } else {
                return invalid();
            };
            let result = match result {
                Ok(data) => return json!({ "ok": true, "data": data }),
                Err(operations::LaunchError {
                    attempt: Some((run_id, failure)),
                    ..
                }) => {
                    let description = json!(failure);
                    return json!({
                        "ok": false, "code": description["code"], "message": failure.summary(),
                        "runId": run_id, "failure": description,
                    });
                }
                Err(error) => error.message,
            };
            match result {
                message
                    if message.contains("配置已更新") || message.contains("下次启动环境已变更") =>
                {
                    json!({
                        "ok": false, "code": "REVISION_CONFLICT", "message": message,
                    })
                }
                message if message == "项目不存在" => json!({
                    "ok": false, "code": "PROJECT_NOT_FOUND", "message": message,
                }),
                message if message.starts_with("启动方案不存在") => json!({
                    "ok": false, "code": "PLAN_NOT_FOUND", "message": message,
                }),
                _ => failed(),
            }
        }
        _ => invalid(),
    }
}

fn invalid() -> Value {
    json!({ "ok": false, "code": "INVALID_REQUEST", "message": "无效的运维请求" })
}

fn failed() -> Value {
    json!({ "ok": false, "code": "OPERATION_FAILED", "message": "运维操作失败，请在应用中查看运行记录" })
}
