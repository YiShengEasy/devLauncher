//! Loopback and listener ownership checks for the standalone macOS runner.
use serde_json::Value;
use std::{
    collections::BTreeSet,
    io::Read,
    net::{Ipv4Addr, SocketAddr, TcpStream},
    os::unix::ffi::OsStrExt,
    path::Path,
    process::Stdio,
    time::Duration,
};

// The runner is synchronous and starts before Tauri. Bound the entire lsof
// call, including reading its pipes, without spawning a permanent worker.
fn lsof(args: &[&str]) -> Result<Vec<u8>, String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let out = runtime
        .block_on(async {
            let mut command = tokio::process::Command::new("/usr/sbin/lsof");
            command
                .arg("-nP")
                .args(args)
                .stdin(Stdio::null())
                .kill_on_drop(true);
            tokio::time::timeout(Duration::from_secs(3), command.output()).await
        })
        .map_err(|_| "检查监听进程超时")?
        .map_err(|e| format!("无法启动 lsof：{e}"))?;
    if out.status.success()
        || (out.status.code() == Some(1) && out.stderr.is_empty() && out.stdout.is_empty())
    {
        Ok(out.stdout)
    } else {
        Err("无法检查监听进程，请先确认系统权限".into())
    }
}

fn listeners(port: u16) -> Result<BTreeSet<i32>, String> {
    let output = lsof(&[&format!("-iTCP:{port}"), "-sTCP:LISTEN", "-Fp"])?;
    std::str::from_utf8(&output)
        .map_err(|_| "无法读取监听进程")?
        .lines()
        // macOS lsof can also emit file-descriptor records in field mode.
        .filter(|line| line.starts_with('p'))
        .map(|line| {
            line.strip_prefix('p')
                .and_then(|s| s.parse::<i32>().ok())
                .filter(|&pid| pid > 0)
                .ok_or_else(|| format!("端口 {port} 监听进程格式异常"))
        })
        .collect()
}

fn owns_directory(pid: i32, cwd: &Path) -> Result<bool, String> {
    // Use NUL-delimited fields so newlines in a path cannot spoof another field.
    let output = lsof(&["-a", "-p", &pid.to_string(), "-d", "cwd", "-F0pn"])?;
    let mut names = output
        .split(|&b| b == 0)
        .filter_map(|field| field.strip_prefix(b"n"));
    let Some(name) = names.next() else {
        return Ok(false);
    };
    let path = Path::new(std::ffi::OsStr::from_bytes(name));
    Ok(names.next().is_none()
        && path.is_absolute()
        && path.canonicalize().is_ok_and(|p| p.starts_with(cwd)))
}

fn reachable(port: u16) -> bool {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&address, Duration::from_millis(350)).is_ok()
}

pub(super) fn validate_health(check: &Value) -> Result<(), String> {
    let path = check["path"].as_str().ok_or("健康检查缺少路径")?;
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.len() > 2048
        || path
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '\\' | '#'))
    {
        return Err("健康检查需要有效的本地 HTTP 路径".into());
    }
    check["expect"].as_object().ok_or("健康检查缺少预期字段")?;
    Ok(())
}

fn healthy(port: u16, check: &Value) -> Result<bool, String> {
    validate_health(check)?;
    let path = check["path"].as_str().unwrap();
    let expected = check["expect"].as_object().unwrap();
    let agent = ureq::AgentBuilder::new()
        .try_proxy_from_env(false)
        .redirects(0)
        .timeout(Duration::from_secs(1))
        .build();
    let Ok(response) = agent
        .get(&format!("http://127.0.0.1:{port}{path}"))
        .set("Accept-Encoding", "identity")
        .call()
    else {
        return Ok(false);
    };
    if response.status() != 200 {
        return Ok(false);
    }
    let mut bytes = Vec::new();
    if response
        .into_reader()
        .take(4097)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() > 4096
    {
        return Ok(false);
    }
    let Ok(Value::Object(data)) = serde_json::from_slice(&bytes) else {
        return Ok(false);
    };
    Ok(expected
        .iter()
        .all(|(key, value)| data.get(key) == Some(value)))
}

pub(super) fn preflight(ports: &[u16]) -> Result<(), String> {
    if ports.is_empty() || ports.contains(&0) {
        return Err("需要有效的服务端口".into());
    }
    for &port in ports {
        if !listeners(port)?.is_empty() || reachable(port) {
            return Err(format!("端口 {port} 被占用，已保留原进程"));
        }
    }
    Ok(())
}

pub(super) fn ready(
    ports: &[u16],
    cwd: &Path,
    health: Option<&Value>,
    pid: Option<u32>,
) -> Result<bool, String> {
    if ports.is_empty() || ports.contains(&0) {
        return Err("需要有效的服务端口".into());
    }
    if !ports.iter().copied().all(reachable) {
        return Ok(false);
    }
    let cwd = cwd.canonicalize().map_err(|_| "工作目录不可用")?;
    let mut owners = Vec::new();
    let mut checked = BTreeSet::new();
    for &port in ports {
        let pids = listeners(port)?;
        if pids.is_empty() {
            return Ok(false);
        }
        for &owner in &pids {
            if !checked.insert(owner) {
                continue;
            }
            if let Some(group) = pid {
                // getpgid only inspects the discovered listener. Never signal it.
                let observed = unsafe { libc::getpgid(owner) };
                if observed <= 0 || observed as u32 != group {
                    return Err(format!("端口 {port} 的监听进程不属于本次启动"));
                }
            }
            if !owns_directory(owner, &cwd)? {
                return Err(format!("端口 {port} 不属于此工作目录"));
            }
        }
        owners.push((port, pids));
    }
    if let Some(check) = health {
        if !healthy(ports[0], check)? {
            return Ok(false);
        }
    }
    for (port, pids) in owners {
        if listeners(port)? != pids {
            return Err(format!("端口 {port} 的监听进程发生变化"));
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{io::Write, net::TcpListener};

    fn probe(status: &str, body: &str) -> bool {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut request = [0; 2048];
            let _ = socket.read(&mut request).unwrap();
            socket.write_all(response.as_bytes()).unwrap();
        });
        let result = healthy(port, &json!({"path":"/health","expect":{"ok":true}})).unwrap();
        server.join().unwrap();
        result
    }

    #[test]
    fn http_status_size_and_json_types_are_strict() {
        assert!(probe("200 OK", r#"{"ok":true,"extra":1}"#));
        assert!(!probe("200 OK", r#"{"ok":1}"#));
        assert!(!probe("302 Found", r#"{"ok":true}"#));
        assert!(!probe(
            "200 OK",
            &format!(r#"{{"ok":true,"padding":"{}"}}"#, "x".repeat(4096))
        ));
        for path in [
            "//host/",
            "https://host",
            "/\r\nHost: example",
            "/#fragment",
        ] {
            assert!(healthy(1, &json!({"path":path,"expect":{}})).is_err());
        }
    }

    #[test]
    fn verifies_every_port_directory_and_process_group_without_taking_ownership() {
        let a = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let b = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let ports = [
            a.local_addr().unwrap().port(),
            b.local_addr().unwrap().port(),
        ];
        let cwd = std::env::current_dir().unwrap();
        let group = unsafe { libc::getpgrp() } as u32;
        assert!(preflight(&ports).is_err());
        assert!(ready(&ports, &cwd, None, Some(group)).unwrap());
        assert!(ready(&ports, &cwd, None, Some(group + 1)).is_err());
        assert!(ready(&ports, Path::new("/usr/bin"), None, None).is_err());
        drop(b);
        assert!(!ready(&ports, &cwd, None, None).unwrap());
        assert!(reachable(ports[0]));
    }
}
