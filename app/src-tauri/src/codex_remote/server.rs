//! Public builds have no default cloud. Each process takes a single snapshot.
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{net::Ipv4Addr, sync::LazyLock};

pub(super) const UNCONFIGURED: &str = "请配置 ~/.devlauncher/server.json 并重启应用与后台";
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileConfig {
    version: u8,
    remote: String,
    connect: String,
    #[serde(rename = "turnHost")]
    turn: String,
    #[serde(rename = "turnEnabled", default = "enabled")]
    turn_enabled: bool,
    #[serde(rename = "publicIP")]
    ip: String,
}

fn enabled() -> bool {
    true
}

#[derive(Debug)]
pub(super) struct Server {
    pub remote: String,
    pub remote_host: String,
    pub connect: String,
    pub connect_host: String,
    pub connect_port: u16,
    pub turn: String,
    pub turn_enabled: bool,
    pub ip: Ipv4Addr,
    pub profile: String,
}

fn dns(host: &str) -> bool {
    host.len() <= 253
        && host.contains('.')
        && host
            .rsplit('.')
            .next()
            .is_some_and(|s| s.bytes().any(|b| b.is_ascii_lowercase()))
        && host.split('.').all(|s| {
            (1..=63).contains(&s.len())
                && !s.starts_with('-')
                && !s.ends_with('-')
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}
fn parse(raw: &[u8]) -> Option<Server> {
    let f: FileConfig = serde_json::from_slice(raw).ok()?;
    let ip: Ipv4Addr = f.ip.parse().ok()?;
    let [a, b, c, _] = ip.octets();
    if f.version != 1
        || ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || a == 0
        || a >= 224
        || a == 100 && (64..128).contains(&b)
        || a == 192 && (b == 0 && c == 0 || b == 88 && c == 99)
        || a == 198 && (18..=19).contains(&b)
    {
        return None;
    }
    let remote = f.remote.strip_prefix("https://")?;
    let connect = f.connect.strip_prefix("https://")?;
    let ip_mode = remote == f.ip && connect == format!("{ip}:8443") && f.turn == f.ip;
    let shared_ip = remote == f.ip && connect == remote && f.turn == f.ip;
    if !ip_mode && !shared_ip && (!dns(remote) || !dns(connect) || !dns(&f.turn)) {
        return None;
    }
    let profile = format!(
        "{:x}",
        Sha256::digest(format!(
            "public-v1\n{}\n{}\n{}\n{}",
            f.remote, f.connect, f.turn, ip
        ))
    );
    Some(Server {
        remote_host: remote.into(),
        connect: connect.into(),
        connect_host: if ip_mode { f.ip } else { connect.into() },
        connect_port: if ip_mode { 8443 } else { 443 },
        remote: f.remote,
        turn: f.turn,
        turn_enabled: f.turn_enabled,
        ip,
        profile,
    })
}

#[cfg(not(test))]
fn load() -> Option<Server> {
    use std::{fs, io::Read};
    let path = std::env::home_dir()?.join(".devlauncher/server.json");
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 8192 {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != unsafe { libc::getuid() } || meta.mode() & 0o022 != 0 {
            return None;
        }
    }
    let mut data = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(8193)
        .read_to_end(&mut data)
        .ok()?;
    if data.len() > 8192 {
        return None;
    }
    parse(&data)
}

#[cfg(test)]
fn load() -> Option<Server> {
    parse(br#"{"version":1,"remote":"https://remote.example.org","connect":"https://connect.example.org","turnHost":"turn.example.org","publicIP":"192.0.2.1"}"#)
}

pub(super) fn current() -> Option<&'static Server> {
    static CONFIG: LazyLock<Option<Server>> = LazyLock::new(load);
    CONFIG.as_ref()
}

pub(super) fn portal() -> &'static str {
    current().map_or("", |s| &s.remote)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn validates_profiles_and_keeps_credentials_separate() {
        let config = json!({"version":1,"remote":"https://remote.example.org","connect":"https://connect.example.org","turnHost":"turn.example.org","publicIP":"192.0.2.1"});
        let base = parse(config.to_string().as_bytes()).unwrap();
        assert_eq!(base.connect_port, 443);
        assert!(base.turn_enabled);
        for host in ["office.example.org", "192.0.2.1"] {
            let origin = format!("https://{host}");
            let mut same = json!({"version":1,"remote":origin,"connect":origin,"turnHost":host,"publicIP":"192.0.2.1","turnEnabled":false});
            let simple = parse(same.to_string().as_bytes()).unwrap();
            assert_eq!(simple.connect_port, 443);
            assert_eq!(simple.connect_host, host);
            assert!(!simple.turn_enabled);
            same["turnEnabled"] = json!(true);
            let fast = parse(same.to_string().as_bytes()).unwrap();
            assert!(fast.turn_enabled);
            assert_eq!(fast.profile, simple.profile);
        }
        for (name, value) in [
            ("connect", "https://api.example.org"),
            ("remote", "https://office.example.org"),
            ("turnHost", "relay.example.org"),
            ("publicIP", "192.0.2.2"),
        ] {
            let mut changed = config.clone();
            changed[name] = json!(value);
            assert_ne!(
                base.profile,
                parse(changed.to_string().as_bytes()).unwrap().profile
            );
        }
        for (name, value) in [
            ("connect", "http://connect.example.org"),
            ("remote", "https://remote.example.org/"),
            ("remote", "https://connect.example.org:443"),
            ("remote", "https://me@remote.example.org"),
            ("connect", "https://connect.example.org:8443"),
            ("turnHost", "192.0.2.1"),
            ("turnHost", "turn.example.org:9000"),
            ("publicIP", "127.0.0.1"),
            ("publicIP", "10.0.0.2"),
            ("publicIP", "224.0.0.1"),
            ("extra", "value"),
        ] {
            let mut changed = config.clone();
            changed[name] = json!(value);
            assert!(parse(changed.to_string().as_bytes()).is_none());
        }
        let mut ip = json!({"version":1,"remote":"https://192.0.2.1","connect":"https://192.0.2.1:8443","turnHost":"192.0.2.1","publicIP":"192.0.2.1"});
        let s = parse(ip.to_string().as_bytes()).unwrap();
        assert_eq!(s.connect_port, 8443);
        assert_eq!(s.connect_host, "192.0.2.1");
        assert_eq!(s.connect, "192.0.2.1:8443");
        ip["publicIP"] = json!("192.0.2.2");
        assert!(parse(ip.to_string().as_bytes()).is_none());
    }
}
