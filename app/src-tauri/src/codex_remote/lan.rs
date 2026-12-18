use super::executable;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    net::Ipv4Addr,
    path::Path,
    process::{Command, Stdio},
};

pub(super) fn address(ip: &str) -> Result<Ipv4Addr, String> {
    ip.parse::<Ipv4Addr>()
        .ok()
        .filter(|ip| ip.is_private())
        .ok_or("请填写本机局域网 IPv4 地址，例如 192.168.1.8".into())
}

pub(super) fn generate(base: &Path, ip: &str) -> Result<Value, String> {
    let ip = address(ip)?;
    let bin = executable("openssl")?;
    // Finder's PATH can select the system LibreSSL even after installing OpenSSL 3.
    #[cfg(target_os = "macos")]
    let bin = if bin == Path::new("/usr/bin/openssl") {
        [
            "/opt/homebrew/opt/openssl@3/bin/openssl",
            "/usr/local/opt/openssl@3/bin/openssl",
        ]
        .map(std::path::PathBuf::from)
        .into_iter()
        .find(|path| path.is_file())
        .unwrap_or(bin)
    } else {
        bin
    };
    let public = base.join("public");
    fs::create_dir_all(&public).map_err(|e| e.to_string())?;
    // The CA key never leaves this temporary directory. Only the server's leaf key survives.
    let work = tempfile::tempdir().map_err(|e| e.to_string())?;
    let run = |args: &[&str]| -> Result<(), String> {
        let result = Command::new(&bin)
            .args(args)
            .current_dir(work.path())
            .stdin(Stdio::null())
            .output()
            .map_err(|e| e.to_string())?;
        if !result.status.success() {
            return Err("无法生成证书，请安装 OpenSSL 3 或使用已有的 PEM 证书".into());
        }
        Ok(())
    };
    let label = format!("Codex LAN {ip} {:08x}", rand::random::<u32>());
    run(&[
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        "ca.key",
        "-x509",
        "-days",
        "30",
        "-sha256",
        "-subj",
        &format!("/CN={label}"),
        "-out",
        "ca.pem",
        "-addext",
        "basicConstraints=critical,CA:TRUE,pathlen:0",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
        "-addext",
        &format!("nameConstraints=critical,permitted;IP:{ip}/255.255.255.255"),
    ])?;
    run(&[
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        "server.key",
        "-subj",
        &format!("/CN={ip}"),
        "-out",
        "server.csr",
    ])?;
    fs::write(work.path().join("leaf.cnf"), format!(
        "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:{ip}\n"
    )).map_err(|e| e.to_string())?;
    run(&[
        "x509",
        "-req",
        "-in",
        "server.csr",
        "-CA",
        "ca.pem",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-days",
        "30",
        "-sha256",
        "-extfile",
        "leaf.cnf",
        "-out",
        "server.pem",
    ])?;
    run(&[
        "verify",
        "-CAfile",
        "ca.pem",
        "-verify_ip",
        &ip.to_string(),
        "server.pem",
    ])?;
    run(&["x509", "-in", "ca.pem", "-outform", "DER", "-out", "ca.crt"])?;
    let root = fs::read(work.path().join("ca.crt")).map_err(|e| e.to_string())?;
    let fingerprint = format!("{:X}", Sha256::digest(&root));
    let name = format!("{label}.crt");
    let private = tempfile::Builder::new()
        .prefix("tls-")
        .tempdir_in(base)
        .map_err(|e| e.to_string())?;
    let key = private.path().join("server.key");
    let cert = private.path().join("server.pem");
    fs::copy(work.path().join("server.key"), &key).map_err(|e| e.to_string())?;
    fs::copy(work.path().join("server.pem"), &cert).map_err(|e| e.to_string())?;
    fs::write(public.join(&name), root).map_err(|e| e.to_string())?;
    let _ = private.keep();
    Ok(json!({"cert":cert,"key":key,"name":name,"fingerprint":fingerprint}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_private_ipv4_may_bind_on_lan() {
        for ip in ["0.0.0.0", "127.0.0.1", "::", "1.1.1.1", "192.168.1.1\n\n"] {
            assert!(address(ip).is_err(), "{ip}");
        }
        assert!(address("192.168.1.1").is_ok());
    }

    #[test]
    fn issues_lan_leaf_and_exports_only_the_public_certificate() {
        // Certificate generation is optional on machines without OpenSSL 3.
        let Ok(bin) = executable("openssl") else {
            return;
        };
        let Ok(version) = Command::new(bin).arg("version").output() else {
            return;
        };
        if !version.stdout.starts_with(b"OpenSSL 3") {
            return;
        }
        let base = tempfile::tempdir().unwrap();
        let files = generate(base.path(), "192.168.20.1").unwrap();
        let key = Path::new(files["key"].as_str().unwrap());
        assert!(key.is_file());
        let public = base.path().join("public");
        assert!(!key.starts_with(&public));
        assert_eq!(fs::read_dir(&public).unwrap().count(), 1);
        assert!(public.join(files["name"].as_str().unwrap()).is_file());
        assert_eq!(fs::read_dir(key.parent().unwrap()).unwrap().count(), 2);
    }
}
