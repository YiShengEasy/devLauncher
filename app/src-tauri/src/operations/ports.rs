use super::{data_path, process, read, Desktop, OperationsState, Project};
use serde::Serialize;
use std::{collections::{BTreeMap, BTreeSet}, path::Path};
use tauri::Manager;

#[derive(Clone, Debug)]
struct Listener {
    address: String,
    port: u16,
    pid: u32,
    process: String,
    directory: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortEntry {
    address: String,
    port: u16,
    pid: u32,
    process: String,
    directory: Option<String>,
    project_name: Option<String>,
    match_kind: Option<&'static str>,
}

fn parse_address(value: &str) -> Option<(String, u16)> {
    let (address, port) = value.rsplit_once(':')?;
    Some((address.to_string(), port.parse().ok()?))
}

fn parse_lsof_listeners(text: &str) -> Vec<Listener> {
    let mut pid = None;
    let mut process = String::new();
    let mut listeners = Vec::new();
    let mut seen = BTreeSet::new();
    for record in text.lines() {
        for field in record.split('\0').filter(|field| !field.is_empty()) {
            let (kind, value) = field.split_at(1);
            match kind {
                "p" => { pid = value.parse::<u32>().ok(); process.clear(); }
                "c" => process = value.to_string(),
                "n" => if let (Some(pid), Some((address, port))) = (pid, parse_address(value)) {
                    if seen.insert((port, address.clone(), pid)) {
                        listeners.push(Listener { address, port, pid, process: process.clone(), directory: None });
                    }
                },
                _ => {}
            }
        }
    }
    listeners
}

fn parse_lsof_directories(text: &str) -> BTreeMap<u32, String> {
    let mut pid = None;
    let mut directories = BTreeMap::new();
    for record in text.lines() {
        for field in record.split('\0').filter(|field| !field.is_empty()) {
            let (kind, value) = field.split_at(1);
            match kind {
                "p" => pid = value.parse::<u32>().ok(),
                "n" => if let Some(pid) = pid { directories.insert(pid, value.to_string()); },
                _ => {}
            }
        }
    }
    directories
}

#[cfg(unix)]
async fn scan() -> Result<Vec<Listener>, String> {
    let lsof = if Path::new("/usr/sbin/lsof").is_file() {
        Path::new("/usr/sbin/lsof").to_path_buf()
    } else {
        process::executable("lsof")?
    };
    let output = match process::run(&lsof, &["-nP".into(), "-iTCP".into(), "-sTCP:LISTEN".into(), "-F0pcn".into()], 8, 2 * 1024 * 1024).await {
        Ok(output) => output,
        Err(error) if error.trim() == "工具退出状态 1：" => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    if output.truncated { return Err("监听端口数量过多，扫描结果已超出限制".into()); }
    let mut listeners = parse_lsof_listeners(&output.stdout);
    let pids: BTreeSet<_> = listeners.iter().map(|item| item.pid).collect();
    if !pids.is_empty() {
        let pids = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        if let Ok(result) = process::run(&lsof, &["-nP".into(), "-a".into(), "-p".into(), pids, "-d".into(), "cwd".into(), "-F0pn".into()], 8, 1024 * 1024).await {
            if !result.truncated {
                let directories = parse_lsof_directories(&result.stdout);
                for item in &mut listeners { item.directory = directories.get(&item.pid).cloned(); }
            }
        }
    }
    Ok(listeners)
}

#[cfg(windows)]
async fn scan() -> Result<Vec<Listener>, String> {
    let output = process::run(&process::executable("netstat")?, &["-ano".into(), "-p".into(), "tcp".into()], 8, 2 * 1024 * 1024).await?;
    if output.truncated { return Err("监听端口数量过多，扫描结果已超出限制".into()); }
    let mut listeners = Vec::new();
    for line in output.stdout.lines() {
        let fields: Vec<_> = line.split_whitespace().collect();
        if fields.len() != 5 || fields[4].parse::<u32>().is_err() || !fields[3].eq_ignore_ascii_case("LISTENING") { continue; }
        if let Some((address, port)) = parse_address(fields[1]) {
            let pid = fields[4].parse().unwrap_or_default();
            listeners.push(Listener { address, port, pid, process: format!("PID {pid}"), directory: None });
        }
    }
    Ok(listeners)
}

pub(super) async fn listener_directories() -> Result<BTreeMap<u16, Vec<Option<String>>>, String> {
    let mut by_port = BTreeMap::new();
    for listener in scan().await? {
        by_port.entry(listener.port).or_insert_with(Vec::new).push(listener.directory);
    }
    Ok(by_port)
}

pub(super) fn matches_worktree(directory: &str, worktree: &Path) -> bool {
    let Ok(cwd) = Path::new(directory).canonicalize() else { return false };
    if !cwd.starts_with(worktree) { return false; }
    // A nested Git worktree may also lie below the selected root directory.
    !cwd.ancestors().take_while(|d| *d != worktree).any(|d| d.join(".git").exists())
}

fn project_for<'a>(listener: &Listener, desktop: &'a Desktop) -> (Option<&'a Project>, Option<&'static str>) {
    if let Some(directory) = &listener.directory {
        if let Some(project) = desktop.projects.iter().filter(|project| {
            !project.local_directory.is_empty() && Path::new(directory).starts_with(&project.local_directory)
        }).max_by_key(|project| project.local_directory.len()) {
            return (Some(project), Some("工作目录"));
        }
    }
    let mut configured = desktop.projects.iter().filter(|project| {
        project.ports.contains(&listener.port) || project.services.iter().any(|service| service.port == listener.port)
    });
    let first = configured.next();
    if configured.next().is_some() { (None, Some("多个项目配置此端口")) }
    else { (first, first.map(|_| "配置端口")) }
}

fn associate(listeners: Vec<Listener>, desktop: &Desktop) -> Vec<PortEntry> {
    let mut rows: Vec<_> = listeners.into_iter().map(|listener| {
        let (project, match_kind) = project_for(&listener, desktop);
        PortEntry { address: listener.address, port: listener.port, pid: listener.pid,
            process: listener.process, directory: listener.directory,
            project_name: project.map(|item| item.name.clone()), match_kind }
    }).collect();
    rows.sort_by(|a, b| a.port.cmp(&b.port).then(a.address.cmp(&b.address)).then(a.pid.cmp(&b.pid)));
    rows
}

#[tauri::command]
pub async fn operations_ports(app: tauri::AppHandle) -> Result<Vec<PortEntry>, String> {
    let desktop = read(&data_path(&app)?)?;
    Ok(associate(scan().await?, &desktop))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortStopResult { listener_stopped: bool }

fn listener_matches(listeners: &[Listener], pid: u32, port: u16, address: &str, process_name: &str, directory: Option<&str>, expected_ports: &[u16]) -> bool {
    let ports: BTreeSet<_> = listeners.iter().filter(|row| row.pid == pid).map(|row| row.port).collect();
    let expected: BTreeSet<_> = expected_ports.iter().copied().collect();
    !expected.is_empty() && ports == expected && listeners.iter().any(|row| {
        row.pid == pid && row.port == port && row.address == address && row.process == process_name
            && directory.is_none_or(|value| row.directory.as_deref() == Some(value))
    })
}

#[tauri::command]
pub async fn operations_port_stop(app: tauri::AppHandle, pid: u32, port: u16, address: String, process_name: String, directory: Option<String>, expected_ports: Vec<u16>) -> Result<PortStopResult, String> {
    if pid <= 4 || pid == std::process::id() || port == 0 || expected_ports.len() > 256 {
        return Err("不能结束受保护的进程或无效端口".into());
    }
    let state = app.state::<OperationsState>();
    let _guard = state.gate.lock().await;
    let current = scan().await?;
    if !listener_matches(&current, pid, port, &address, &process_name, directory.as_deref(), &expected_ports) {
        return Err("监听进程或其端口已变化，请刷新列表后重新确认".into());
    }
    #[cfg(unix)]
    process::run(Path::new("/bin/kill"), &["-TERM".into(), pid.to_string()], 5, 4096).await?;
    #[cfg(windows)]
    process::run(&process::executable("taskkill")?, &["/PID".into(), pid.to_string()], 5, 4096).await?;
    for _ in 0..4 {
        tokio::time::sleep(std::time::Duration::from_millis(350)).await;
        if !scan().await?.iter().any(|row| row.pid == pid && row.port == port && row.address == address) {
            return Ok(PortStopResult { listener_stopped: true });
        }
    }
    Ok(PortStopResult { listener_stopped: false })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_lsof_and_deduplicates_listeners() {
        let rows = parse_lsof_listeners("p12\0cnode\0\nf1\0n127.0.0.1:5173\0\nf2\0n127.0.0.1:5173\0\np18\0cpostgres\0\nf7\0n[::1]:5432\0\n");
        assert_eq!(rows.len(), 2);
        assert_eq!((rows[0].pid, rows[0].port, rows[0].process.as_str()), (12, 5173, "node"));
        assert_eq!(rows[1].address, "[::1]");
        assert_eq!(parse_lsof_directories("p12\0cnode\0\nfcwd\0n/work/project\0\n").get(&12).map(String::as_str), Some("/work/project"));
    }

    #[test]
    fn matches_project_directory_before_port() {
        let mut desktop = Desktop::default();
        desktop.projects.push(Project { local_directory: "/work/project".into(), id: "one".into(), name: "我的项目".into(), workflow_id: "w".into(), group: String::new(), favorite: false, color: "blue".into(), ports: vec![], environment: "local".into(), icon: String::new(), url: String::new(), services: vec![], launch_plans: vec![], default_plan_id: None, related_workflow_ids: vec![] });
        let listener = Listener { address: "127.0.0.1".into(), port: 5173, pid: 12, process: "node".into(), directory: Some("/work/project/frontend".into()) };
        let rows = associate(vec![listener], &desktop);
        assert_eq!(rows[0].project_name.as_deref(), Some("我的项目"));
        assert_eq!(rows[0].match_kind, Some("工作目录"));
    }

    #[test]
    fn refuses_stale_or_incomplete_process_identity() {
        let listeners = vec![
            Listener { address: "127.0.0.1".into(), port: 5173, pid: 42, process: "node".into(), directory: Some("/work/project".into()) },
            Listener { address: "127.0.0.1".into(), port: 8888, pid: 42, process: "node".into(), directory: Some("/work/project".into()) },
        ];
        assert!(listener_matches(&listeners, 42, 5173, "127.0.0.1", "node", Some("/work/project"), &[5173, 8888]));
        assert!(!listener_matches(&listeners, 42, 5173, "127.0.0.1", "node", Some("/work/project"), &[5173]));
        assert!(!listener_matches(&listeners, 42, 5173, "127.0.0.1", "python", Some("/work/project"), &[5173, 8888]));
        assert!(!listener_matches(&listeners, 42, 5173, "127.0.0.1", "node", Some("/other"), &[5173, 8888]));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn finds_a_live_local_listener() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let rows = scan().await.unwrap();
        assert!(rows.iter().any(|row| row.port == port && row.pid == std::process::id()));
    }
}
