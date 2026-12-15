use super::{hosts, ssh::{validate_target, SshTarget}, OperationsState};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ssh2::{CheckResult, KnownHostFileKind, OpenFlags, OpenType, RenameFlags, Session, Sftp};
use std::{io::{Read, Write}, net::{Shutdown, TcpStream}, path::{Path, PathBuf}, sync::{Arc, Mutex, OnceLock}, time::Duration};
use tauri::{Emitter, Manager};
use zeroize::{Zeroize, Zeroizing};

const MAX_FILE: u64 = 2 * 1024 * 1024 * 1024;
const MAX_ENTRIES: usize = 2000;

// Keep the permit inside the blocking worker even if its caller times out.
fn worker_permit() -> Result<tokio::sync::OwnedSemaphorePermit, String> {
    static WORKERS: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
    WORKERS.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(8))).clone()
        .try_acquire_owned().map_err(|_| "SFTP 请求繁忙，请稍后重试".into())
}

pub(super) struct Connection {
    sftp: Sftp,
    root: String,
}
pub(super) struct Handle {
    connection: Mutex<Connection>,
    socket: TcpStream,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Auth {
    method: String,
    secret: Option<String>,
}
impl Drop for Auth {
    fn drop(&mut self) { if let Some(secret) = self.secret.as_mut() { secret.zeroize(); } }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connected { session_id: String, root: String, fingerprint: String }
#[derive(Serialize)]
pub struct Entry { name: String, path: String, kind: String, size: Option<u64>, modified: Option<u64> }
#[derive(Serialize)]
pub struct Listing { entries: Vec<Entry>, truncated: bool, skipped: usize }
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress { session_id: String, bytes: u64, total: u64 }

fn valid_relative(value: &str) -> Result<(), String> {
    if value.len() > 4096 || value.contains(['\\', ':']) || value.chars().any(char::is_control)
        || (!value.is_empty() && value.split('/').any(|s| s.is_empty() || s == "." || s == ".."))
    { return Err("远程路径必须位于连接目录内，不能包含上级路径或控制字符".into()); }
    Ok(())
}

fn remote_path(root: &str, relative: &str) -> Result<PathBuf, String> {
    valid_relative(relative)?;
    Ok(PathBuf::from(if relative.is_empty() { root.into() } else { format!("{}/{relative}", root.trim_end_matches('/')) }))
}

fn check_path(connection: &Connection, relative: &str) -> Result<PathBuf, String> {
    let path = remote_path(&connection.root, relative)?;
    let mut current = connection.root.clone();
    for component in relative.split('/').filter(|s| !s.is_empty()) {
        current = format!("{}/{component}", current.trim_end_matches('/'));
        let stat = connection.sftp.lstat(Path::new(&current)).map_err(|e| e.to_string())?;
        if !stat.is_dir() && !stat.is_file() { return Err("符号链接或特殊文件暂不允许访问".into()); }
    }
    let canonical = connection.sftp.realpath(&path).map_err(|e| e.to_string())?;
    let canonical = canonical.to_str().ok_or("远端路径不是 UTF-8")?;
    if canonical != connection.root && !canonical.starts_with(&format!("{}/", connection.root.trim_end_matches('/'))) {
        return Err("远端路径已移出连接目录".into());
    }
    Ok(path)
}

fn establish(socket: TcpStream, target: SshTarget, known_hosts: PathBuf, root: String, mut auth: Auth) -> Result<(Connection, String), String> {
    let secret = Zeroizing::new(auth.secret.take().unwrap_or_default());
    if secret.len() > 16384 { return Err("认证内容过长".into()); }
    if root.is_empty() || root.len() > 4096 || root.contains('\\') || root.chars().any(char::is_control) {
        return Err("远程根目录无效".into());
    }
    let mut session = Session::new().map_err(|e| e.to_string())?;
    session.set_timeout(10_000);
    session.set_tcp_stream(socket);
    session.handshake().map_err(|e| format!("SSH 握手失败：{e}"))?;
    let (key, _) = session.host_key().ok_or("无法读取主机公钥")?;
    let fingerprint = format!("SHA256:{}", STANDARD.encode(Sha256::digest(key)).trim_end_matches('='));
    let mut known = session.known_hosts().map_err(|e| e.to_string())?;
    let mut known_text = String::new();
    std::fs::File::open(&known_hosts).map_err(|_| "无法读取 known_hosts，请先核验并添加主机指纹".to_string())?
        .take(4 * 1024 * 1024 + 1).read_to_string(&mut known_text).map_err(|_| "known_hosts 格式无效".to_string())?;
    if known_text.len() > 4 * 1024 * 1024 || known_text.lines().any(|line| line.trim_start().starts_with('@')) {
        return Err("当前 SFTP 校验器不支持超大或带 CA/撤销标记的 known_hosts；未降低校验，请使用 OpenSSH 工具处理此主机".into());
    }
    for line in known_text.lines().filter(|line| !line.trim().is_empty() && !line.trim_start().starts_with('#')) {
        known.read_str(line, KnownHostFileKind::OpenSSH).map_err(|_| "known_hosts 包含当前校验器不支持的记录，连接已拒绝".to_string())?;
    }
    match known.check_port(&target.host, target.port, key) {
        CheckResult::Match => (),
        CheckResult::Mismatch => return Err(format!("主机指纹不匹配，连接已拒绝：{fingerprint}")),
        _ => return Err(format!("主机指纹未经信任，连接已拒绝：{fingerprint}")),
    }
    match auth.method.as_str() {
        "agent" => session.userauth_agent(&target.user),
        "key" => {
            let path = target.identity_file.as_ref().filter(|p| !p.is_empty()).ok_or("请在主机配置中选择密钥文件")?;
            session.userauth_pubkey_file(&target.user, None, Path::new(path), if secret.is_empty() { None } else { Some(secret.as_str()) })
        },
        "password" => session.userauth_password(&target.user, &secret),
        _ => return Err("不支持的认证方式".into()),
    }.map_err(|_| "SSH 认证失败，请检查密钥、Agent 或密码；当前不支持交互式 MFA".to_string())?;
    if !session.authenticated() { return Err("SSH 未完成认证".into()); }
    let sftp = session.sftp().map_err(|e| format!("无法打开 SFTP：{e}"))?;
    let root = sftp.realpath(Path::new(&root)).map_err(|e| e.to_string())?.to_str().ok_or("远端路径不是 UTF-8")?.to_string();
    if !root.starts_with('/') || root.contains('\\') || root.chars().any(char::is_control) { return Err("远端根目录格式不受支持".into()); }
    if !sftp.stat(Path::new(&root)).map_err(|e| e.to_string())?.is_dir() { return Err("远程根路径不是目录".into()); }
    Ok((Connection { sftp, root }, fingerprint))
}

fn list(connection: &Connection, directory: &str) -> Result<Listing, String> {
    let path = check_path(connection, directory)?;
    let mut dir = connection.sftp.opendir(&path).map_err(|e| e.to_string())?;
    let mut entries = Vec::new();
    let mut truncated = false;
    let mut skipped = 0;
    loop {
        let (name, stat) = match dir.readdir() {
            Ok(item) => item,
            Err(e) if e.code() == ssh2::ErrorCode::Session(-16) => break,
            Err(e) => return Err(e.to_string()),
        };
        let Some(name) = name.to_str() else { skipped += 1; continue };
        if name == "." || name == ".." { continue; }
        if name.contains('/') || valid_relative(name).is_err() { skipped += 1; continue; }
        if entries.len() == MAX_ENTRIES { truncated = true; break; }
        entries.push(Entry { name: name.into(), path: if directory.is_empty() { name.into() } else { format!("{directory}/{name}") },
            kind: if stat.is_dir() { "directory" } else if stat.is_file() { "file" } else { "special" }.into(), size: stat.size, modified: stat.mtime });
    }
    entries.sort_by(|a,b| (a.kind != "directory").cmp(&(b.kind != "directory")).then(a.name.cmp(&b.name)));
    Ok(Listing { entries, truncated, skipped })
}

fn copy_bounded(reader: &mut impl Read, writer: &mut impl Write, total: u64, mut progress: impl FnMut(u64)) -> Result<u64, String> {
    if total > MAX_FILE { return Err("单次传输上限为 2 GB".into()); }
    let mut bytes = 0;
    let mut buffer = [0u8; 65536];
    loop {
        let n = reader.read(&mut buffer).map_err(|e| e.to_string())?;
        if n == 0 { break; }
        bytes += n as u64;
        if bytes > total || bytes > MAX_FILE { return Err("文件大小在传输期间变化，请重试".into()); }
        writer.write_all(&buffer[..n]).map_err(|e| e.to_string())?;
        progress(bytes);
    }
    if bytes != total { return Err("文件未完整传输，请重试".into()); }
    Ok(bytes)
}

fn upload(connection: &Connection, local: &Path, directory: &str, name: &str, progress: impl FnMut(u64, u64)) -> Result<u64, String> {
    if name.is_empty() || name.contains('/') { return Err("上传文件名无效".into()); }
    valid_relative(name)?;
    let parent = check_path(connection, directory)?;
    if !connection.sftp.stat(&parent).map_err(|e| e.to_string())?.is_dir() { return Err("上传目标不是目录".into()); }
    if !local.is_absolute() { return Err("请选择本地文件".into()); }
    let mut input = std::fs::File::open(local).map_err(|e| e.to_string())?;
    let metadata = input.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() { return Err("仅支持上传普通文件".into()); }
    let size = metadata.len();
    if size > MAX_FILE { return Err("单次传输上限为 2 GB".into()); }
    let destination = parent.join(name);
    match connection.sftp.lstat(&destination) {
        Ok(_) => return Err("远程目标已存在，请更换文件名；不会覆盖已有文件".into()),
        Err(e) if e.code() == ssh2::ErrorCode::SFTP(2) => (),
        Err(e) => return Err(e.to_string()),
    }
    let temporary = parent.join(format!(".devlauncher-upload-{:032x}.part", rand::random::<u128>()));
    let mut output = connection.sftp.open_mode(&temporary, OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUSIVE, 0o600, OpenType::File).map_err(|e| e.to_string())?;
    let mut progress = progress;
    let result = (|| {
        let bytes = copy_bounded(&mut input, &mut output, size, |n| progress(n, size))?;
        output.close().map_err(|e| e.to_string())?;
        // Empty flags request SFTP's non-overwriting rename, not the overwrite extension.
        connection.sftp.rename(&temporary, &destination, Some(RenameFlags::empty())).map_err(|e| e.to_string())?;
        Ok(bytes)
    })();
    if result.is_err() {
        drop(output);
        if connection.sftp.unlink(&temporary).is_err() {
            return Err(format!("上传未确认完成，临时文件可能保留在 {}；请刷新检查", temporary.display()));
        }
    }
    result
}

fn download(connection: &Connection, remote: &str, local: &Path, mut progress: impl FnMut(u64, u64)) -> Result<u64, String> {
    let source = check_path(connection, remote)?;
    if !local.is_absolute() || local.file_name().is_none() { return Err("请选择本地保存位置".into()); }
    let parent = local.parent().ok_or("本地保存目录无效")?;
    let mut input = connection.sftp.open(&source).map_err(|e| e.to_string())?;
    let stat = input.stat().map_err(|e| e.to_string())?;
    if !stat.is_file() { return Err("仅支持下载普通文件".into()); }
    let size = stat.size.ok_or("服务器未返回文件大小")?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    let bytes = copy_bounded(&mut input, &mut temporary, size, |n| progress(n, size))?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    temporary.persist_noclobber(local).map_err(|_| "保存失败，目标可能已经存在；不会覆盖本地文件".to_string())?;
    Ok(bytes)
}

#[tauri::command]
pub async fn operations_sftp_connect(app: tauri::AppHandle, profile_id: String, revision: u64, root: String, auth: Auth) -> Result<Connected, String> {
    let permit = worker_permit()?;
    let profile = hosts::resolve(&app, &profile_id, revision)?;
    validate_target(&profile.target)?;
    let state = app.state::<OperationsState>();
    let _gate = state.sftp_gate.lock().await;
    if state.sftp_sessions.lock().map_err(|e| e.to_string())?.len() >= 8 { return Err("最多同时打开 8 个 SFTP 连接，请先断开不用的连接".into()); }
    let stream = tokio::time::timeout(Duration::from_secs(10), tokio::net::TcpStream::connect((profile.target.host.as_str(), profile.target.port)))
        .await.map_err(|_| "连接主机超时".to_string())?.map_err(|e| e.to_string())?.into_std().map_err(|e| e.to_string())?;
    stream.set_nonblocking(false).map_err(|e| e.to_string())?;
    let socket = stream.try_clone().map_err(|e| e.to_string())?;
    let known = app.path().home_dir().map_err(|e| e.to_string())?.join(".ssh/known_hosts");
    let mut job = tauri::async_runtime::spawn_blocking(move || { let _permit = permit; establish(stream, profile.target, known, root, auth) });
    let (connection, fingerprint) = match tokio::time::timeout(Duration::from_secs(30), &mut job).await {
        Ok(result) => result.map_err(|e| e.to_string())??,
        Err(_) => { let _ = socket.shutdown(Shutdown::Both); return Err("SSH 认证或 SFTP 初始化超时".into()); }
    };
    let root = connection.root.clone();
    let session_id = format!("sftp-{:032x}", rand::random::<u128>());
    state.sftp_sessions.lock().map_err(|e| e.to_string())?.insert(session_id.clone(), Arc::new(Handle { connection: Mutex::new(connection), socket }));
    Ok(Connected { session_id, root, fingerprint })
}

async fn execute<T: Send + 'static>(app: tauri::AppHandle, id: String, seconds: u64, action: impl FnOnce(&Connection) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let permit = worker_permit()?;
    let handle = app.state::<OperationsState>().sftp_sessions.lock().map_err(|e| e.to_string())?.get(&id).cloned().ok_or("SFTP 已断开，请重新连接")?;
    let worker = handle.clone();
    let mut job = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let connection = worker.connection.try_lock().map_err(|_| "SFTP 正在处理另一个请求".to_string())?;
        action(&connection)
    });
    match tokio::time::timeout(Duration::from_secs(seconds), &mut job).await {
        Ok(result) => result.map_err(|e| e.to_string())?,
        Err(_) => {
            let _ = handle.socket.shutdown(Shutdown::Both);
            app.state::<OperationsState>().sftp_sessions.lock().map_err(|e| e.to_string())?.remove(&id);
            Err("SFTP 请求超时，连接已断开；上传可能留下 .devlauncher-upload-*.part 文件，请重新连接检查".into())
        }
    }
}

#[tauri::command]
pub async fn operations_sftp_list(app: tauri::AppHandle, session_id: String, directory: String) -> Result<Listing, String> {
    execute(app, session_id, 30, move |c| list(c, &directory)).await
}

#[tauri::command]
pub async fn operations_sftp_transfer(app: tauri::AppHandle, session_id: String, direction: String, local_path: String, remote_path: String, name: Option<String>) -> Result<u64, String> {
    let handle = app.clone(); let id = session_id.clone();
    let mut last = std::time::Instant::now();
    execute(app, session_id, 300, move |c| {
        let mut progress = |bytes, total| {
            if bytes == total || last.elapsed() >= Duration::from_millis(150) {
                let _ = handle.emit("operations-sftp-progress", Progress { session_id: id.clone(), bytes, total }); last = std::time::Instant::now();
            }
        };
        match direction.as_str() {
            "upload" => upload(c, Path::new(&local_path), &remote_path, &name.ok_or("缺少远程文件名")?, &mut progress),
            "download" => download(c, &remote_path, Path::new(&local_path), &mut progress),
            _ => Err("未知传输方向".into()),
        }
    }).await
}

#[tauri::command]
pub fn operations_sftp_disconnect(app: tauri::AppHandle, session_id: String) -> Result<(), String> {
    if let Some(handle) = app.state::<OperationsState>().sftp_sessions.lock().map_err(|e| e.to_string())?.remove(&session_id) {
        let _ = handle.socket.shutdown(Shutdown::Both);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn confines_relative_paths_without_shell_parsing() {
        for p in ["/etc", "../x", "a/../b", "a//b", "a\\b", "x\n", ".", "C:relative"] { assert!(valid_relative(p).is_err()); }
        assert_eq!(remote_path("/root", "目录/a b.txt").unwrap(), PathBuf::from("/root/目录/a b.txt"));
        assert_eq!(remote_path("/", "a").unwrap(), PathBuf::from("/a"));
    }
    #[test]
    fn bounds_transfer_and_rejects_changing_sizes() {
        let mut out = Vec::new();
        assert_eq!(copy_bounded(&mut &b"abc"[..], &mut out, 3, |_| {}).unwrap(), 3);
        assert_eq!(out, b"abc");
        assert!(copy_bounded(&mut &b"abc"[..], &mut Vec::new(), 2, |_| {}).is_err());
        assert!(copy_bounded(&mut &b"ab"[..], &mut Vec::new(), 3, |_| {}).is_err());
        assert!(copy_bounded(&mut &b""[..], &mut Vec::new(), MAX_FILE + 1, |_| {}).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "starts an isolated loopback OpenSSH server; run explicitly with local port permission"]
    fn real_openssh_listing_transfers_and_host_verification() {
        use std::{net::TcpListener, process::{Child, Command, Stdio}, time::Instant};
        struct Server(Child);
        impl Drop for Server { fn drop(&mut self) { let _ = self.0.kill(); let _ = self.0.wait(); } }
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("remote"); std::fs::create_dir(&root).unwrap();
        let generate = |name: &str| {
            let key = temp.path().join(name);
            assert!(Command::new("/usr/bin/ssh-keygen").args(["-q", "-t", "ecdsa", "-b", "256", "-N", "", "-f"]).arg(&key).status().unwrap().success());
            key
        };
        let host_key = generate("host_key"); let client_key = generate("client_key");
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let user = String::from_utf8(Command::new("/usr/bin/id").arg("-un").output().unwrap().stdout).unwrap().trim().to_string();
        let config = temp.path().join("sshd_config");
        std::fs::write(&config, format!("Port {port}\nListenAddress 127.0.0.1\nHostKey {}\nPidFile {}\nAuthorizedKeysFile {}.pub\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nPermitRootLogin no\nAllowUsers {user}\nSubsystem sftp internal-sftp\n", host_key.display(), temp.path().join("sshd.pid").display(), client_key.display())).unwrap();
        let log_path = temp.path().join("sshd.log");
        let log = std::fs::File::create(&log_path).unwrap();
        let mut server = Server(Command::new("/usr/sbin/sshd").args(["-D", "-e", "-f"]).arg(config).stdin(Stdio::null()).stdout(Stdio::null()).stderr(log).spawn().unwrap());
        let started = Instant::now();
        loop {
            if TcpStream::connect(("127.0.0.1", port)).is_ok() { break; }
            if server.0.try_wait().unwrap().is_some() || started.elapsed() > Duration::from_secs(5) {
                panic!("isolated sshd did not start: {}", std::fs::read_to_string(&log_path).unwrap());
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let known = temp.path().join("known_hosts");
        let host_public = std::fs::read_to_string(temp.path().join("host_key.pub")).unwrap();
        std::fs::write(&known, format!("[127.0.0.1]:{port} {host_public}")).unwrap();
        let target = SshTarget { host: "127.0.0.1".into(), user, port, identity_file: Some(client_key.to_string_lossy().into_owned()) };
        let connect = |known: PathBuf| establish(TcpStream::connect(("127.0.0.1", port)).unwrap(), target.clone(), known, root.to_string_lossy().into_owned(), Auth { method: "key".into(), secret: None });
        let (connection, fingerprint) = connect(known.clone()).unwrap_or_else(|e| panic!("{e}; {}", std::fs::read_to_string(&log_path).unwrap()));
        assert!(fingerprint.starts_with("SHA256:"));
        std::fs::create_dir(root.join("folder")).unwrap();
        std::fs::write(root.join("original.txt"), b"original bytes").unwrap();
        std::os::unix::fs::symlink(temp.path(), root.join("outside-link")).unwrap();
        let listing = list(&connection, "").unwrap();
        assert_eq!(listing.entries.len(), 3); assert!(!listing.truncated);
        assert_eq!(listing.entries[0].name, "folder");
        assert!(listing.entries.iter().any(|e| e.name == "outside-link" && e.kind == "special"));
        assert!(list(&connection, "outside-link").is_err());
        assert!(list(&connection, "../").is_err());
        let local = temp.path().join("download.txt");
        assert_eq!(download(&connection, "original.txt", &local, |_,_| {}).unwrap(), 14);
        assert_eq!(std::fs::read(&local).unwrap(), b"original bytes");
        assert!(download(&connection, "original.txt", &local, |_,_| {}).is_err());
        let source = temp.path().join("input.txt"); std::fs::write(&source, "上传内容").unwrap();
        assert_eq!(upload(&connection, &source, "folder", "a b.txt", |_,_| {}).unwrap(), 12);
        assert_eq!(std::fs::read_to_string(root.join("folder/a b.txt")).unwrap(), "上传内容");
        assert!(upload(&connection, &source, "", "original.txt", |_,_| {}).is_err());
        assert_eq!(std::fs::read(root.join("original.txt")).unwrap(), b"original bytes");
        assert!(!std::fs::read_dir(root.join("folder")).unwrap().any(|e| e.unwrap().file_name().to_string_lossy().ends_with(".part")));
        let hashed = Command::new("/usr/bin/ssh-keygen").args(["-q", "-H", "-f"]).arg(&known).output().unwrap();
        assert!(hashed.status.success());
        assert!(connect(known.clone()).is_ok());
        let stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let cancel = stream.try_clone().unwrap();
        let (cancel_connection, _) = establish(stream, target.clone(), known.clone(), root.to_string_lossy().into_owned(), Auth { method: "key".into(), secret: None }).unwrap();
        let large = temp.path().join("large.bin");
        std::fs::File::create(&large).unwrap().set_len(2 * 1024 * 1024).unwrap();
        let started = Instant::now();
        assert!(upload(&cancel_connection, &large, "", "cancelled.bin", |_,_| { let _ = cancel.shutdown(Shutdown::Both); }).is_err());
        assert!(!root.join("cancelled.bin").exists());
        assert!(started.elapsed() < Duration::from_secs(5));
        std::fs::write(&known, format!("[127.0.0.1]:{port} {host_public}@revoked [127.0.0.1]:{port} {host_public}")).unwrap();
        assert!(connect(known.clone()).err().unwrap().contains("撤销"));
        std::fs::write(&known, "").unwrap(); assert!(connect(known.clone()).err().unwrap().contains("未经信任"));
        let wrong = std::fs::read_to_string(temp.path().join("client_key.pub")).unwrap();
        std::fs::write(&known, format!("[127.0.0.1]:{port} {wrong}")).unwrap();
        assert!(connect(known).err().unwrap().contains("不匹配"));
    }
}
