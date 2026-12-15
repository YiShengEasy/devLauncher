use super::process;
use crate::builtins::terminal::{spawn_pty_process, TerminalState};
use serde::{Deserialize, Serialize};
use tauri::Manager;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SshTarget {
    pub(super) host: String,
    pub(super) user: String,
    pub(super) port: u16,
    pub(super) identity_file: Option<String>,
}

pub(super) fn validate_target(target: &SshTarget) -> Result<(), String> {
    let host = &target.host;
    if host.is_empty() || host.len() > 253 || host.starts_with('-')
        || !host.chars().all(|c| c.is_ascii_alphanumeric() || ".-:".contains(c))
        || (host.contains(':') && host.parse::<std::net::Ipv6Addr>().is_err())
    {
        return Err("主机必须是域名或 IP 地址，不包含用户名、协议和命令".into());
    }
    if target.user.is_empty() || target.user.len() > 128 || target.user.starts_with('-')
        || !target.user.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
        || target.port == 0
    {
        return Err("SSH 用户名或端口无效".into());
    }
    if let Some(identity) = target.identity_file.as_ref().filter(|p| !p.is_empty()) {
        if identity.len() > 4096 || !std::path::Path::new(identity).is_absolute()
            || identity.chars().any(char::is_control)
        {
            return Err("密钥引用必须是绝对文件路径".into());
        }
    }
    Ok(())
}

fn arguments(target: &SshTarget) -> Result<Vec<String>, String> {
    validate_target(target)?;
    let host = &target.host;
    // Direct targets must not inherit ProxyCommand, LocalCommand or forwarding rules.
    // Existing known_hosts and ssh-agent remain available; unknown keys fail closed.
    let mut args = vec![
        "-F", "none", "-tt", "-o", "StrictHostKeyChecking=yes",
        "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3", "-o", "ForwardAgent=no",
        "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no",
    ].into_iter().map(String::from).collect::<Vec<_>>();
    if let Some(identity) = target.identity_file.as_ref().filter(|p| !p.is_empty()) {
        let path = std::path::Path::new(identity);
        if !path.is_absolute() || !path.is_file() || identity.chars().any(char::is_control) {
            return Err("请选择存在的私钥文件；不会读取或保存私钥正文".into());
        }
        args.extend(["-i".into(), identity.clone(), "-o".into(), "IdentitiesOnly=yes".into()]);
    }
    args.extend(["-p".into(), target.port.to_string(), "-l".into(), target.user.clone(), host.clone()]);
    Ok(args)
}

#[tauri::command]
pub fn operations_ssh_connect(app: tauri::AppHandle, target: SshTarget) -> Result<String, String> {
    let args = arguments(&target)?;
    let executable = process::executable("ssh")?;
    let session_id = format!("operations-ssh-{:032x}", rand::random::<u128>());
    let state = app.state::<TerminalState>();
    let (mut child, _, _) = spawn_pty_process(
        app.clone(), &state, session_id.clone(), executable.to_string_lossy().into_owned(), args, 100, 30,
    )?;
    std::thread::spawn(move || { let _ = child.wait(); });
    Ok(session_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn target() -> SshTarget {
        SshTarget { host: "example.test".into(), user: "operator".into(), port: 22, identity_file: None }
    }
    #[test]
    fn rejects_shell_and_option_injection() {
        for host in ["-oProxyCommand=x", "user@host", "host;id", "host\n", "ssh://host", "a:b"] {
            let mut t = target(); t.host = host.into(); assert!(arguments(&t).is_err());
        }
        for user in ["-x", "a b", "$(id)"] {
            let mut t = target(); t.user = user.into(); assert!(arguments(&t).is_err());
        }
        let mut t = target(); t.port = 0; assert!(arguments(&t).is_err());
    }
    #[test]
    fn preserves_strict_host_verification_and_direct_target() {
        let mut t = target(); t.host = "::1".into();
        let args = arguments(&t).unwrap();
        assert!(args.windows(2).any(|a| a == ["-F", "none"]));
        assert!(args.contains(&"StrictHostKeyChecking=yes".into()));
        assert!(args.contains(&"ForwardAgent=no".into()));
        assert_eq!(&args[args.len()-5..], ["-p", "22", "-l", "operator", "::1"]);
    }
    #[test]
    fn identity_is_a_file_reference_only() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let mut t = target(); t.identity_file = Some(file.path().to_string_lossy().into_owned());
        assert!(arguments(&t).unwrap().contains(&"IdentitiesOnly=yes".into()));
        t.identity_file = Some("relative-key".into()); assert!(arguments(&t).is_err());
    }
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn installed_openssh_accepts_options_without_connecting() {
        let mut args = arguments(&target()).unwrap();
        args.insert(0, "-G".into());
        let result = process::run(std::path::Path::new("/usr/bin/ssh"), &args, 3, 32768).await.unwrap();
        assert!(!result.truncated);
        assert!(result.stdout.lines().any(|l| l == "hostname example.test"));
        assert!(result.stdout.lines().any(|l| l == "stricthostkeychecking true" || l == "stricthostkeychecking yes"));
        assert!(result.stdout.lines().any(|l| l == "forwardagent no"));
    }
}
