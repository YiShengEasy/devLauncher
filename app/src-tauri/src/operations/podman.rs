use super::process;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use tauri::Manager;

#[derive(Clone, Serialize, Deserialize)]
pub struct Target {
    pub connection: Option<String>,
    pub uri: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Connection {
    pub name: String,
    #[serde(rename = "URI")]
    pub uri: String,
}
#[derive(Serialize)]
pub struct Connections {
    pub(super) installed: bool,
    pub(super) message: String,
    pub(super) connections: Vec<Connection>,
}
#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "PascalCase")]
pub struct Container {
    #[serde(alias = "ID")]
    pub id: String,
    pub names: Vec<String>,
    pub image: String,
    pub state: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub ports: Value,
}
#[derive(Serialize)]
pub struct Logs {
    pub(super) stdout: String,
    pub(super) stderr: String,
    pub(super) truncated: bool,
}

async fn cli(
    executable: &Path,
    args: Vec<String>,
    seconds: u64,
) -> Result<process::Output, String> {
    process::run(executable, &args, seconds, 1024 * 1024).await
}
async fn connections(executable: &Path) -> Result<Vec<Connection>, String> {
    let output = cli(
        executable,
        ["system", "connection", "list", "--format", "json"]
            .map(str::to_owned)
            .to_vec(),
        10,
    )
    .await?;
    if output.truncated {
        return Err("连接列表过大".into());
    }
    serde_json::from_str(&output.stdout).map_err(|e| format!("无法解析 Podman 连接：{e}"))
}
fn prefix(target: &Target, connections: &[Connection]) -> Result<Vec<String>, String> {
    match &target.connection {
        None => Ok(vec!["--remote=false".into()]),
        Some(name) => {
            if name.is_empty() || name.len() > 200 || name.chars().any(char::is_control) {
                return Err("连接名称无效".into());
            }
            let conn = connections
                .iter()
                .find(|c| &c.name == name)
                .ok_or("连接已不存在，请刷新")?;
            if target.uri.as_deref() != Some(conn.uri.as_str()) {
                return Err("连接地址已变化，请重新选择目标".into());
            }
            let uri = tauri::Url::parse(&conn.uri).map_err(|e| e.to_string())?;
            if !matches!(uri.scheme(), "ssh" | "unix") || uri.password().is_some() {
                return Err("仅支持 SSH 或 Unix socket 连接，不接收 URL 内密码".into());
            }
            Ok(vec!["--connection".into(), name.clone()])
        }
    }
}
async fn target_args(executable: &Path, target: &Target) -> Result<Vec<String>, String> {
    let entries = if target.connection.is_some() {
        connections(executable).await?
    } else {
        vec![]
    };
    prefix(target, &entries)
}
fn id_valid(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}
fn parse_containers(text: &str) -> Result<Vec<Container>, String> {
    let containers: Vec<Container> =
        serde_json::from_str(text).map_err(|e| format!("容器列表 JSON 无效：{e}"))?;
    if containers.iter().any(|c| !id_valid(&c.id)) {
        return Err("容器列表未返回完整 ID".into());
    }
    Ok(containers)
}
async fn list(executable: &Path, target: &Target) -> Result<Vec<Container>, String> {
    let mut args = target_args(executable, target).await?;
    args.extend(["ps", "--all", "--no-trunc", "--format", "json"].map(str::to_owned));
    let output = cli(executable, args, 15).await?;
    if output.truncated {
        return Err("容器列表超过读取上限".into());
    }
    parse_containers(&output.stdout)
}
fn operation_args(mut args: Vec<String>, id: &str, operation: &str) -> Result<Vec<String>, String> {
    if !id_valid(id) {
        return Err("必须选择完整的容器 ID".into());
    }
    match operation {
        "start" => args.push("start".into()),
        "stop" | "restart" => args.extend([operation.into(), "--time".into(), "10".into()]),
        _ => return Err("不支持的容器操作".into()),
    }
    args.push(id.into());
    Ok(args)
}

#[tauri::command]
pub async fn operations_podman_connections() -> Result<Connections, String> {
    let executable = match process::executable("podman") {
        Ok(p) => p,
        Err(message) => {
            return Ok(Connections {
                installed: false,
                message,
                connections: vec![],
            })
        }
    };
    let entries = connections(&executable).await?;
    Ok(Connections {
        installed: true,
        message: String::new(),
        connections: entries,
    })
}
#[tauri::command]
pub async fn operations_podman_list(target: Target) -> Result<Vec<Container>, String> {
    list(&process::executable("podman")?, &target).await
}
#[tauri::command]
pub async fn operations_podman_logs(target: Target, id: String) -> Result<Logs, String> {
    if !id_valid(&id) {
        return Err("容器 ID 无效".into());
    }
    let executable = process::executable("podman")?;
    let mut args = target_args(&executable, &target).await?;
    args.extend(["logs", "--tail", "200", "--timestamps"].map(str::to_owned));
    args.push(id);
    let out = cli(&executable, args, 15).await?;
    Ok(Logs {
        stdout: out.stdout,
        stderr: out.stderr,
        truncated: out.truncated,
    })
}
#[tauri::command]
pub async fn operations_podman_detail(target: Target, id: String) -> Result<Value, String> {
    if !id_valid(&id) {
        return Err("容器 ID 无效".into());
    }
    let executable = process::executable("podman")?;
    let mut args = target_args(&executable, &target).await?;
    args.extend(["container".into(), "inspect".into(), id]);
    let out = cli(&executable, args, 15).await?;
    if out.truncated {
        return Err("容器详情超过读取上限".into());
    }
    let parsed: Vec<Value> = serde_json::from_str(&out.stdout).map_err(|e| e.to_string())?;
    let value = parsed.first().ok_or("容器已不存在")?;
    // Do not return Config.Env, command arguments or secret mounts to the general inspector.
    Ok(
        json!({"id":value["Id"],"name":value["Name"],"image":value["ImageName"],"status":value["State"]["Status"],"pid":value["State"]["Pid"],"exitCode":value["State"]["ExitCode"],"startedAt":value["State"]["StartedAt"],"finishedAt":value["State"]["FinishedAt"],"ports":value["NetworkSettings"]["Ports"]}),
    )
}
#[tauri::command]
pub async fn operations_podman_action(
    app: tauri::AppHandle,
    target: Target,
    id: String,
    operation: String,
) -> Result<(), String> {
    let state = app.state::<super::OperationsState>();
    let _guard = state.container_gate.lock().await;
    let executable = process::executable("podman")?;
    let args = operation_args(target_args(&executable, &target).await?, &id, &operation)?;
    if !list(&executable, &target).await?.iter().any(|c| c.id == id) {
        return Err("目标容器已不存在，请刷新列表".into());
    }
    cli(&executable, args, 40).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[tokio::test]
    async fn cli_contract_uses_structured_arguments_for_connections_list_and_stop() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let script = directory.path().join("podman-fixture");
        let id = "a".repeat(64);
        let containers = json!([{"Id":id,"Names":["api"],"Image":"test-image","State":"running"}]);
        let source = format!("#!/bin/sh\ncase \"$*\" in\n'system connection list --format json') printf '%s' '[{{\"Name\":\"qa\",\"URI\":\"ssh://user@example.test/run/podman.sock\"}}]' ;;\n'--remote=false ps --all --no-trunc --format json') printf '%s' '{containers}' ;;\n'--connection qa stop --time 10 {id}') printf '%s' '{id}' ;;\n*) echo 'unexpected arguments' >&2; exit 9 ;;\nesac\n");
        std::fs::write(&script, source).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
        let entries = connections(&script).await.unwrap();
        assert_eq!(entries[0].name, "qa");
        let items = list(
            &script,
            &Target {
                connection: None,
                uri: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(items[0].id, id);
        let target = Target {
            connection: Some("qa".into()),
            uri: Some(entries[0].uri.clone()),
        };
        let args =
            operation_args(target_args(&script, &target).await.unwrap(), &id, "stop").unwrap();
        assert_eq!(cli(&script, args, 2).await.unwrap().stdout, id);
    }
    #[test]
    fn parses_real_cli_shape_and_rejects_partial_ids() {
        let id = "a".repeat(64);
        let value = json!([{"Id":id,"Names":["api"],"Image":"nginx","State":"running","Status":"Up","Ports":[]}]);
        assert_eq!(
            parse_containers(&value.to_string()).unwrap()[0].names,
            vec!["api"]
        );
        assert!(parse_containers(
            "[{\"Id\":\"short\",\"Names\":[],\"Image\":\"x\",\"State\":\"running\"}]"
        )
        .is_err());
    }
    #[test]
    fn pins_explicit_target_and_rejects_changed_or_insecure_uri() {
        let connections = vec![Connection {
            name: "test".into(),
            uri: "ssh://user@host/run/podman.sock".into(),
        }];
        let mut target = Target {
            connection: Some("test".into()),
            uri: Some(connections[0].uri.clone()),
        };
        assert_eq!(
            prefix(&target, &connections).unwrap(),
            ["--connection", "test"]
        );
        target.uri = Some("ssh://other/".into());
        assert!(prefix(&target, &connections).is_err());
        assert_eq!(
            prefix(
                &Target {
                    connection: None,
                    uri: None
                },
                &[]
            )
            .unwrap(),
            ["--remote=false"]
        );
    }
    #[test]
    fn operations_are_allowlisted_and_target_exact_container() {
        let id = "f".repeat(64);
        assert_eq!(
            operation_args(vec![], &id, "stop").unwrap(),
            vec!["stop", "--time", "10", &id]
        );
        assert!(operation_args(vec![], "--all", "stop").is_err());
        assert!(operation_args(vec![], &id, "rm").is_err());
    }
}
