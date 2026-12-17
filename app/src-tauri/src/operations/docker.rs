use super::{podman, process, OperationsState};
use serde_json::{json, Value};
use std::path::Path;
use tauri::Manager;

fn local_args() -> Result<Vec<String>, String> {
    #[cfg(unix)]
    {
        if !Path::new("/var/run/docker.sock").exists() {
            return Err("未找到本机 Docker socket，请先启动 Docker Desktop".into());
        }
        Ok(vec!["--host".into(), "unix:///var/run/docker.sock".into()])
    }
    #[cfg(windows)]
    { Ok(vec!["--host".into(), "npipe:////./pipe/docker_engine".into()]) }
}

fn check_target(target: &podman::Target) -> Result<(), String> {
    if target.connection.is_some() || target.uri.is_some() {
        Err("Docker 容器工具只操作本机引擎".into())
    } else { Ok(()) }
}

fn valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

async fn run(args: Vec<String>, seconds: u64) -> Result<process::Output, String> {
    process::run(&process::executable("docker")?, &args, seconds, 1024 * 1024).await
}

fn parse_containers(text: &str) -> Result<Vec<podman::Container>, String> {
    text.lines().filter(|line| !line.trim().is_empty()).map(|line| {
        let value: Value = serde_json::from_str(line).map_err(|e| format!("Docker 列表 JSON 无效：{e}"))?;
        let id = value["ID"].as_str().ok_or("容器缺少 ID")?;
        if !valid_id(id) { return Err("Docker 未返回完整容器 ID".into()); }
        Ok(podman::Container {
            id: id.into(),
            names: value["Names"].as_str().unwrap_or("").split(',').map(str::trim).map(str::to_owned).collect(),
            image: value["Image"].as_str().unwrap_or("").into(),
            state: value["State"].as_str().unwrap_or("").into(),
            status: value["Status"].as_str().unwrap_or("").into(),
            ports: value["Ports"].clone(),
        })
    }).collect()
}

async fn list() -> Result<Vec<podman::Container>, String> {
    let mut args = local_args()?;
    args.extend(["ps", "--all", "--no-trunc", "--format", "{{json .}}"].map(str::to_owned));
    let output = run(args, 15).await?;
    if output.truncated { return Err("Docker 容器列表超过读取上限".into()); }
    parse_containers(&output.stdout)
}

#[tauri::command]
pub async fn operations_docker_connections() -> Result<podman::Connections, String> {
    // Reuse the UI contract; a Docker target is always the local socket.
    let installed = process::executable("docker").is_ok() && local_args().is_ok();
    Ok(podman::Connections { installed, message: if installed { String::new() } else { "未找到本机 Docker，请安装并启动 Docker Desktop".into() }, connections: vec![] })
}

#[tauri::command]
pub async fn operations_docker_list(target: podman::Target) -> Result<Vec<podman::Container>, String> {
    check_target(&target)?; list().await
}

#[tauri::command]
pub async fn operations_docker_detail(target: podman::Target, id: String) -> Result<Value, String> {
    check_target(&target)?;
    if !valid_id(&id) { return Err("容器 ID 无效".into()); }
    let mut args = local_args()?;
    args.extend(["inspect", "--type", "container", &id].map(str::to_owned));
    let output = run(args, 15).await?;
    if output.truncated { return Err("Docker 详情超过读取上限".into()); }
    let value: Vec<Value> = serde_json::from_str(&output.stdout).map_err(|e| e.to_string())?;
    let value = value.first().ok_or("容器已不存在")?;
    Ok(json!({"id":value["Id"],"name":value["Name"],"image":value["Config"]["Image"],"status":value["State"]["Status"],"pid":value["State"]["Pid"],"exitCode":value["State"]["ExitCode"],"startedAt":value["State"]["StartedAt"],"finishedAt":value["State"]["FinishedAt"],"ports":value["NetworkSettings"]["Ports"]}))
}

#[tauri::command]
pub async fn operations_docker_logs(target: podman::Target, id: String) -> Result<podman::Logs, String> {
    check_target(&target)?;
    if !valid_id(&id) { return Err("容器 ID 无效".into()); }
    let mut args = local_args()?;
    args.extend(["logs", "--tail", "200", "--timestamps"].map(str::to_owned));
    args.push(id);
    let output = run(args, 15).await?;
    Ok(podman::Logs { stdout: output.stdout, stderr: output.stderr, truncated: output.truncated })
}

#[tauri::command]
pub async fn operations_docker_action(app: tauri::AppHandle, target: podman::Target, id: String, operation: String) -> Result<(), String> {
    check_target(&target)?;
    if !valid_id(&id) { return Err("容器 ID 无效".into()); }
    let state = app.state::<OperationsState>();
    let _guard = state.container_gate.lock().await;
    if !list().await?.iter().any(|item| item.id == id) { return Err("目标容器已不存在，请刷新列表".into()); }
    let mut args = local_args()?;
    match operation.as_str() {
        "start" => args.push("start".into()),
        "stop" | "restart" => args.extend([operation, "--time".into(), "10".into()]),
        _ => return Err("不支持的容器操作".into()),
    }
    args.push(id);
    run(args, 40).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_docker_ndjson_and_rejects_partial_id() {
        let id = "a".repeat(64);
        let line = json!({"ID":id,"Names":"api, worker","Image":"mysql:8.4","State":"running","Status":"Up"}).to_string();
        let items = parse_containers(&line).unwrap();
        assert_eq!(items[0].names, ["api", "worker"]);
        assert!(parse_containers("{\"ID\":\"abc\"}").is_err());
        assert!(parse_containers("not json").is_err());
    }
    #[test]
    fn rejects_remote_target() {
        assert!(check_target(&podman::Target { connection: Some("remote".into()), uri: None }).is_err());
    }
    #[tokio::test]
    #[ignore = "reads the local Docker socket without changing containers"]
    async fn real_local_docker_list() {
        let items = list().await.unwrap();
        assert!(items.iter().all(|item| valid_id(&item.id)));
    }
}
