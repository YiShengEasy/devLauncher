//! Login agent runs the same signed executable. Its only management channel
//! is a private Unix socket. Never reuse or overwrite the Node service files.
use super::*;
use std::{
    io::{BufRead, BufReader, Read},
    os::unix::{
        fs::DirBuilderExt,
        net::{UnixListener, UnixStream},
    },
};
const LABEL: &str = "com.yisheng.devlauncher.phone";
fn dir(home: &Path) -> PathBuf {
    home.join("Library/Application Support/DevLauncher/phone")
}
fn plist_path(home: &Path) -> PathBuf {
    home.join(format!("Library/LaunchAgents/{LABEL}.plist"))
}
fn private(path: &Path) -> Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
        .map_err(err)?;
    let m = path.symlink_metadata().map_err(err)?;
    if !m.is_dir() || m.uid() != unsafe { libc::getuid() } || m.mode() & 0o077 != 0 {
        return Err("请检查后台服务目录权限".into());
    }
    Ok(())
}
fn exchange(root: &Path, msg: &Value) -> Result<Value> {
    let mut socket = UnixStream::connect(root.join("ctl.sock")).map_err(err)?;
    socket
        .set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(err)?;
    socket
        .set_write_timeout(Some(Duration::from_secs(3)))
        .map_err(err)?;
    writeln!(socket, "{msg}").map_err(err)?;
    serde_json::from_reader::<_, Result<Value>>(socket.take(2 * 1024 * 1024)).map_err(err)?
}
fn launchctl(action: &str, plist: &Path) -> Result<()> {
    let domain = format!("gui/{}", unsafe { libc::getuid() });
    let mut cmd = Command::new("/bin/launchctl");
    if action == "bootout" {
        // A stale or malformed plist cannot identify the running job.
        cmd.args([action, &format!("{domain}/{LABEL}")]);
    } else {
        cmd.args([action, &domain]).arg(plist);
    }
    let status = cmd.status().map_err(err)?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("launchctl {action} failed ({status})"))
    }
}
fn unload(home: &Path) -> Result<()> {
    let path = plist_path(home);
    let root = dir(home);
    // Never remove management state while a job can still restart.
    if let Err(error) = launchctl("bootout", &path) {
        let label = format!("gui/{}/{LABEL}", unsafe { libc::getuid() });
        if Command::new("/bin/launchctl")
            .args(["print", &label])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(err)?
            .success()
            || UnixStream::connect(root.join("ctl.sock")).is_ok()
        {
            return Err(error);
        }
    }
    Ok(())
}

fn disable(home: &Path) -> Result<Value> {
    unload(home)?;
    cleanup(home)
}

fn cleanup(home: &Path) -> Result<Value> {
    let root = dir(home);
    // Keep the login item until the private files are gone so Stop can retry
    // a failed cleanup. A removed options file prevents a subsequent startup.
    for name in ["options.json", "devices.json", "ctl.sock", "error.txt"] {
        let p = root.join(name);
        if let Err(e) = fs::remove_file(p) {
            if e.kind() != std::io::ErrorKind::NotFound {
                return Err(err(e));
            }
        }
    }
    if let Err(e) = fs::remove_file(plist_path(home)) {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err(err(e));
        }
    }
    Ok(json!({"running":false,"stopping":false}))
}
pub(super) fn control(home: &Path, msg: Value) -> Result<Option<Value>> {
    let root = dir(home);
    if !plist_path(home).is_file()
        && !root.join("options.json").exists()
        && !root.join("devices.json").exists()
    {
        return Ok(None);
    }
    private(&root)?;
    if msg["action"] == "stop" {
        return disable(home).map(Some);
    }
    if msg["action"] == "repair" {
        return repair(home).map(Some);
    }
    if msg["action"] == "busy" {
        return Err("请先关闭原生后台服务".into());
    }
    match exchange(&root, &msg) {
        Ok(mut v) => {
            if msg["action"] == "status" {
                let current = identity()?;
                v["repairable"] =
                    json!(v["agentIdentity"] != current || !plist_path(home).is_file());
                if let Some(fields) = v.as_object_mut() {
                    fields.remove("agentIdentity");
                }
            }
            Ok(Some(v))
        }
        Err(_) if msg["action"] == "status" => {
            // Remain manageable even if a previous upgrade left a broken
            // configuration. Never start a second gateway over a stale job.
            let options = options(&root);
            let warning = if options.is_err() {
                "后台配置损坏，请关闭服务后重新配置".to_owned()
            } else {
                fs::read_to_string(root.join("error.txt"))
                    .unwrap_or_else(|_| "后台暂时不可用，请稍后重试或修复后台".into())
            };
            let repairable = options.is_ok();
            let settings = options.map(|o| json!(o)).unwrap_or_else(|_| {
                json!({
                    "mode":"public","login":true,"native":true,"port":47831,
                    "origin":"","ip":"","cert":"","key":"","codex":"","frpc":"","frpcConfig":""
                })
            });
            Ok(Some(
                json!({"running":true,"stopping":false,"options":settings,"repairable":repairable,"error":warning}),
            ))
        }
        Err(e) => Err(e),
    }
}
pub(super) fn enable(home: &Path, o: Options) -> Result<Value> {
    if o.mode != Mode::Public || o.port == 0 {
        return Err("登录启动仅适用于公网 HTTPS".into());
    }
    origin(&o.origin)?;
    let root = dir(home);
    private(&root)?;
    let path = plist_path(home);
    fs::create_dir_all(path.parent().unwrap()).map_err(err)?;
    if path.exists() {
        return Err("登录项已存在".into());
    }
    let file = job_file(&path)?;
    // A missing plist may be left by an interrupted uninstall. Never
    // overwrite or reactivate the previous device grants for a fresh setup.
    if root.join("devices.json").exists() {
        let old = fs::read(root.join("devices.json")).map_err(err)?;
        if !serde_json::from_slice::<Vec<Device>>(&old)
            .map_err(err)?
            .is_empty()
        {
            return Err("检测到未完成的后台移除，原配对仍保留，请先恢复登录项".into());
        }
    }
    save(&root.join("options.json"), &o)?;
    save(&root.join("devices.json"), &Vec::<Device>::new())?;
    file.persist_noclobber(&path).map_err(err)?;
    match bootstrap(home) {
        Ok(status) => Ok(status),
        Err(e) => {
            disable(home)?;
            Err(e)
        }
    }
}

fn options(root: &Path) -> Result<Options> {
    let o: Options =
        serde_json::from_slice(&fs::read(root.join("options.json")).map_err(err)?).map_err(err)?;
    if !o.login || !o.native || o.mode != Mode::Public || o.port == 0 {
        return Err("无效后台配置".into());
    }
    origin(&o.origin)?;
    Ok(o)
}

// Snapshot at agent startup, not on each request. A bundle replacement at
// the very same path must be distinguishable from the still-running process.
fn identity() -> Result<String> {
    let m = std::env::current_exe()
        .and_then(fs::metadata)
        .map_err(err)?;
    Ok(format!(
        "{}-{}-{}-{}",
        m.dev(),
        m.ino(),
        m.mtime(),
        m.mtime_nsec()
    ))
}
fn job_file(path: &Path) -> Result<tempfile::NamedTempFile> {
    let mut file = tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(err)?;
    let exe = std::env::current_exe().map_err(err)?;
    let config = json!({"Label":LABEL,"ProgramArguments":[exe,"--native-phone-agent"],"RunAtLoad":true,"KeepAlive":true,"ThrottleInterval":10});
    plist::to_writer_xml(&mut file, &config).map_err(err)?;
    file.as_file().sync_all().map_err(err)?;
    Ok(file)
}

fn bootstrap(home: &Path) -> Result<Value> {
    let root = dir(home);
    let _ = fs::remove_file(root.join("error.txt"));
    launchctl("bootstrap", &plist_path(home))?;
    let deadline = std::time::Instant::now() + Duration::from_secs(6);
    while std::time::Instant::now() < deadline {
        if let Ok(status) = exchange(&root, &json!({"action":"status"})) {
            if status["running"] == true && status["options"]["login"] == true {
                return Ok(status);
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(fs::read_to_string(root.join("error.txt"))
        .unwrap_or_else(|_| "后台未能启动，请检查登录项权限".into()))
}

fn repair(home: &Path) -> Result<Value> {
    let root = dir(home);
    options(&root)?;
    let path = plist_path(home);
    fs::create_dir_all(path.parent().unwrap()).map_err(err)?;
    let next = job_file(&path)?;
    if !path.exists() {
        unload(home)?;
        next.persist_noclobber(&path).map_err(err)?;
        return bootstrap(home).map_err(|e| format!("登录项已重建，配对已保留，但后台未启动：{e}"));
    }
    replace_job(&path, next, || unload(home), || bootstrap(home))
}

// Stage both files before stopping a running service. Swapping a job never
// touches options or device grants, including when launchd refuses a restart.
fn replace_job(
    path: &Path,
    next: tempfile::NamedTempFile,
    mut stop: impl FnMut() -> Result<()>,
    mut start: impl FnMut() -> Result<Value>,
) -> Result<Value> {
    let mut backup = tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(err)?;
    backup
        .write_all(&fs::read(path).map_err(err)?)
        .map_err(err)?;
    backup.as_file().sync_all().map_err(err)?;
    stop()?;
    let result = next.persist(path).map_err(err).and_then(|_| start());
    match result {
        Ok(value) => Ok(value),
        Err(cause) => {
            stop().map_err(|e| format!("修复失败，未能停止新服务，尚未回退：{e}"))?;
            backup
                .persist(path)
                .map_err(|e| format!("修复失败，未能恢复原登录项：{e}"))?;
            match start() {
                Ok(_) => Err(format!(
                    "修复失败，已恢复原登录项并重新启动，配对已保留：{cause}"
                )),
                Err(e) => Err(format!("已恢复原登录项并保留配对，但后台仍无法启动：{e}")),
            }
        }
    }
}
pub(crate) fn agent() {
    let Some(home) = std::env::home_dir() else {
        return;
    };
    let root = dir(&home);
    if !plist_path(&home).is_file() || private(&root).is_err() {
        return;
    }
    if let Err(e) = run(&root) {
        let _ = fs::write(root.join("error.txt"), e);
    }
}
fn run(root: &Path) -> Result<()> {
    let options = options(root)?;
    let version = identity()?;
    let mut server = Server::launch(options, Some(root.join("devices.json")))?;
    let socket = root.join("ctl.sock");
    if socket.exists() {
        fs::remove_file(&socket).map_err(err)?
    }
    let listener = UnixListener::bind(socket).map_err(err)?;
    let _ = fs::remove_file(root.join("error.txt"));
    for mut stream in listener.incoming().flatten() {
        let timeout = Some(Duration::from_secs(3));
        if stream.set_read_timeout(timeout).is_err() || stream.set_write_timeout(timeout).is_err() {
            continue;
        }
        let mut line = String::new();
        if BufReader::new((&stream).take(65536))
            .read_line(&mut line)
            .is_err()
        {
            continue;
        }
        if let Ok(msg) = serde_json::from_str::<Value>(&line) {
            let status = msg["action"] == "status";
            let mut response = server.control(msg);
            if status {
                if let Ok(value) = &mut response {
                    value["agentIdentity"] = json!(version);
                }
            }
            let _ = serde_json::to_writer(&mut stream, &response);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn setup() -> tempfile::TempDir {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let plist = plist_path(home);
        fs::create_dir_all(plist.parent().unwrap()).unwrap();
        fs::write(plist, b"previous job").unwrap();
        let root = dir(home);
        private(&root).unwrap();
        fs::write(root.join("devices.json"), b"paired").unwrap();
        save(&root.join("options.json"),&json!({"mode":"public","port":47831,"native":true,"login":true,"origin":"https://example.invalid","ip":"","cert":"","key":"","codex":"","frpc":"","frpcConfig":""})).unwrap();
        temp
    }

    #[test]
    fn damaged_config_does_not_hide_stop_or_clear_grants() {
        let temp = setup();
        let home = temp.path();
        let root = dir(home);
        let status = || control(home, json!({"action":"status"})).unwrap().unwrap();
        assert_eq!(status()["repairable"], true);
        fs::write(root.join("options.json"), b"{").unwrap();
        let state = status();
        assert_eq!(state["running"], true);
        assert_eq!(state["options"]["login"], true);
        assert_eq!(state["repairable"], false);
        assert_eq!(fs::read(root.join("devices.json")).unwrap(), b"paired");
        cleanup(home).unwrap();
        assert!(!root.join("devices.json").exists());
        assert!(control(home, json!({"action":"status"})).unwrap().is_none());
    }

    #[test]
    fn failed_upgrade_restores_previous_job_and_preserves_pairings() {
        let temp = setup();
        let home = temp.path();
        let path = plist_path(home);
        let mut starts = 0;
        let error = replace_job(
            &path,
            job_file(&path).unwrap(),
            || Ok(()),
            || {
                starts += 1;
                if starts == 1 {
                    let plist = plist::Value::from_file(&path).unwrap();
                    assert_eq!(
                        plist.as_dictionary().unwrap()["Label"].as_string(),
                        Some(LABEL)
                    );
                    return Err("fixture launch failure".into());
                }
                assert_eq!(fs::read(&path).unwrap(), b"previous job");
                Ok(json!({"running":true}))
            },
        )
        .unwrap_err();
        assert_eq!(starts, 2);
        assert!(error.contains("已恢复原登录项并重新启动"));
        assert_eq!(fs::read(dir(home).join("devices.json")).unwrap(), b"paired");
    }
    #[test]
    fn failed_recovery_reports_offline_and_keeps_previous_job() {
        let temp = setup();
        let path = plist_path(temp.path());
        let error = replace_job(
            &path,
            job_file(&path).unwrap(),
            || Ok(()),
            || Err("offline".into()),
        )
        .unwrap_err();
        assert!(error.contains("后台仍无法启动"));
        assert_eq!(fs::read(path).unwrap(), b"previous job");
    }
}
