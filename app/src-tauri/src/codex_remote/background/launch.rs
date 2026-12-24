//! Manage only this user's remote-office login item. Updates leave the
//! previous installation intact until the replacement has answered over IPC.
use super::{request_state, CONTROL, PLIST};
use crate::codex_remote::{office_store::OfficeStore, portal, server};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    future::Future,
    io::{Cursor, ErrorKind, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::Path,
    process::{ExitStatus, Stdio},
    time::Duration,
};
use tempfile::NamedTempFile;
use tokio::{
    process::Command,
    sync::Mutex,
    time::{sleep, timeout, Instant},
};

const LABEL: &str = "com.yisheng.devlauncher.codex-remote-public";
const CONFLICT: &str = "已有同名登录项，无法确认归属，未修改它";
const BUSY: &str = "请等待手机任务、待审批操作和远控连接结束后再更新";
const FAILED: &str = "无法读写登录项，请检查当前用户的目录权限";
static MANAGEMENT: Mutex<()> = Mutex::const_new(());

fn user() -> u32 {
    // SAFETY: getuid has no preconditions.
    unsafe { libc::getuid() }
}

fn plist(exe: &Path, base: &Path) -> Result<Vec<u8>, String> {
    let job = json!({
        "Label":LABEL,
        "ProgramArguments":[exe.to_str().ok_or(FAILED)?,"--office-agent"],
        "WorkingDirectory":base.to_str().ok_or(FAILED)?,
        "EnvironmentVariables":{"PATH":"/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"},
        "RunAtLoad":true,"KeepAlive":true,"ThrottleInterval":15,"ExitTimeOut":8,"Umask":63
    });
    let mut bytes = Vec::new();
    plist::to_writer_xml(&mut bytes, &job).map_err(|_| FAILED)?;
    Ok(bytes)
}

struct Previous {
    bytes: Vec<u8>,
    executable: std::path::PathBuf,
    native: bool,
}

fn previous(path: &Path, root: &Path) -> Result<Option<Previous>, String> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(f) => f,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(CONFLICT.into()),
    };
    let m = file.metadata().map_err(|_| CONFLICT)?;
    if !m.is_file()
        || m.uid() != user()
        || m.nlink() != 1
        || m.mode() & 0o022 != 0
        || m.len() > 65536
    {
        return Err(CONFLICT.into());
    }
    let mut bytes = Vec::new();
    file.take(65537)
        .read_to_end(&mut bytes)
        .map_err(|_| CONFLICT)?;
    let info: Value = plist::from_reader(Cursor::new(&bytes)).map_err(|_| CONFLICT)?;
    let args = info["ProgramArguments"].as_array().ok_or(CONFLICT)?;
    if info["Label"] != LABEL
        || info.get("Program").is_some()
        || !args
            .first()
            .and_then(Value::as_str)
            .is_some_and(|p| Path::new(p).is_absolute())
    {
        return Err(CONFLICT.into());
    }
    let native = args.len() == 2 && args[1] == "--office-agent";
    let legacy = args.len() == 3
        && args[1].as_str() == root.join("agent/console.mjs").to_str()
        && args[2] == "agent"
        && info["WorkingDirectory"].as_str() == root.to_str();
    if !native && !legacy {
        return Err(CONFLICT.into());
    }
    Ok(Some(Previous {
        bytes,
        native,
        executable: args[0].as_str().ok_or(CONFLICT)?.into(),
    }))
}

fn stage(path: &Path, bytes: &[u8]) -> Result<NamedTempFile, String> {
    let mut file = NamedTempFile::new_in(path.parent().ok_or(FAILED)?).map_err(|_| FAILED)?;
    file.write_all(bytes).map_err(|_| FAILED)?;
    file.as_file().sync_all().map_err(|_| FAILED)?;
    Ok(file)
}

async fn launch(action: &str, path: &Path) -> Result<ExitStatus, String> {
    let domain = format!("gui/{}", user());
    let mut cmd = Command::new("/bin/launchctl");
    cmd.arg(action)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if action == "bootstrap" {
        cmd.arg(domain).arg(path);
    } else {
        cmd.arg(format!("{domain}/{LABEL}"));
    }
    timeout(Duration::from_secs(10), cmd.status())
        .await
        .map_err(|_| "登录项管理超时")?
        .map_err(|_| "无法访问系统登录项管理服务".into())
}

async fn loaded(path: &Path) -> Result<bool, String> {
    let status = launch("print", path).await?;
    match status.code() {
        Some(0) => Ok(true),
        Some(3 | 113) => Ok(false),
        _ => Err("无法确认当前用户的登录项状态".into()),
    }
}

async fn state(socket: &Path) -> Result<Option<Value>, String> {
    timeout(
        Duration::from_secs(3),
        request_state(socket, json!({"action":"status"})),
    )
    .await
    .map_err(|_| "后台服务未响应，请稍后再试")?
}

fn idle(current: &Value, disabling: bool) -> Result<(), String> {
    if current["background"] != true {
        return Err("请先关闭独立运行的远程办公服务".into());
    }
    if current["activeTasks"] != 0 {
        return Err("请等待手机任务和待审批操作结束".into());
    }
    if !disabling
        && current["devices"].as_array().is_some_and(|rows| {
            rows.iter()
                .any(|d| d["desktopConnected"] == true || d["delivery"]["status"] == "transferring")
        })
    {
        return Err(BUSY.into());
    }
    Ok(())
}

async fn unload(path: &Path, socket: &Path) -> Result<(), String> {
    if loaded(path).await? && !launch("bootout", path).await?.success() && loaded(path).await? {
        return Err("无法关闭后台登录项".into());
    }
    let end = Instant::now() + Duration::from_secs(10);
    while Instant::now() < end {
        if !loaded(path).await? && matches!(state(socket).await, Ok(None)) {
            return Ok(());
        }
        sleep(Duration::from_millis(150)).await;
    }
    Err("旧后台尚未退出，已保留配对和登录项".into())
}

fn ready(status: &Value, previous: Option<&Value>, native: bool) -> bool {
    if status["background"] != true || (status["native"] == true) != native {
        return false;
    }
    if native && status["url"] != portal() {
        return false;
    }
    let Some(before) = previous else {
        return true;
    };
    let Some(rows) = status["devices"].as_array() else {
        return false;
    };
    let now = chrono::Utc::now().timestamp_millis();
    let paired = before["devices"].as_array().into_iter().flatten().all(|d| {
        d["createdAt"]
            .as_i64()
            .is_some_and(|t| t <= now - 7 * 86_400_000)
            || rows.iter().any(|r| {
                r["id"] == d["id"]
                    && [
                        "readOnly",
                        "projects",
                        "guest",
                        "desktopOnly",
                        "groupBinding",
                        "desktopTrusted",
                        "createdAt",
                    ]
                    .iter()
                    .all(|key| r[*key] == d[*key])
                    && ["library", "folders", "upload"]
                        .iter()
                        .all(|key| r["files"][*key] == d["files"][*key])
            })
    });
    let origin = |s: &Value| {
        s["storeOrigin"]
            .as_str()
            .or_else(|| s["url"].as_str())
            .map(str::to_owned)
    };
    paired
        && origin(before) == origin(status)
        && (before["connect"]["online"] != true || status["connect"]["online"] == true)
        && (!before["connect"]["routes"].is_object() || status["connect"]["routes"].is_object())
        && (before["portalOrigin"] != portal() || status["portalOrigin"] == portal())
}

async fn start(
    path: &Path,
    socket: &Path,
    previous: Option<&Value>,
    native: bool,
) -> Result<(), String> {
    if !launch("bootstrap", path).await?.success() {
        return Err("无法加载登录项，请确认当前 Mac 用户已登录并允许后台运行".into());
    }
    let end = Instant::now() + Duration::from_secs(33);
    while Instant::now() < end {
        if let Ok(Some(s)) = state(socket).await {
            if ready(&s, previous, native) {
                return Ok(());
            }
        }
        sleep(Duration::from_millis(250)).await;
    }
    Err("登录项未能恢复原有服务或设备连接，请检查登录项权限及云端连接".into())
}

// Stage both versions before unloading. Never use disable as an upgrade
// path: only an explicit disable should revoke paired devices.
async fn replace_job<S, F>(
    path: &Path,
    next: NamedTempFile,
    backup: Option<NamedTempFile>,
    was_loaded: bool,
    mut stop: impl FnMut() -> S,
    mut boot: impl FnMut(bool) -> F,
) -> Result<(), String>
where
    S: Future<Output = Result<(), String>>,
    F: Future<Output = Result<(), String>>,
{
    if was_loaded {
        stop().await?;
    }
    let installed = if backup.is_some() {
        next.persist(path)
    } else {
        next.persist_noclobber(path)
    };
    if installed.is_err() {
        if was_loaded {
            boot(false)
                .await
                .map_err(|e| format!("未能替换登录项，原服务重启失败，{e}"))?;
        }
        return Err(FAILED.into());
    }
    let Err(reason) = boot(true).await else {
        return Ok(());
    };
    stop()
        .await
        .map_err(|e| format!("未能停止新服务，尚未回退，{e}"))?;
    if let Some(backup) = backup {
        backup
            .persist(path)
            .map_err(|_| "无法恢复原登录项，请检查目录权限")?;
        if was_loaded {
            boot(false)
                .await
                .map_err(|e| format!("已恢复原登录项并保留配对，原服务重启失败，{e}"))?;
        }
        return Err(format!("登录项更新失败，已恢复原配置并保留配对，{reason}"));
    }
    fs::remove_file(path).map_err(|_| FAILED)?;
    Err(reason)
}

fn preserve_origin(root: &Path, current: &Value) -> Result<(), String> {
    if current["storeOrigin"] != OfficeStore::open(root)?.origin()
        || current["serverProfile"] != server::current().ok_or(server::UNCONFIGURED)?.profile
    {
        return Err("服务器配置已变更，请先停用旧后台再启用新后台".into());
    }
    Ok(())
}

fn disable(path: &Path, root: &Path, profile: Option<&str>) -> Result<(), String> {
    let mode = root.join("pairing-mode");
    stage(&mode, b"off")?.persist(&mode).map_err(|_| FAILED)?;
    if let Some(id) =
        profile.filter(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        let dir = root.join(id);
        if let Ok(meta) = fs::symlink_metadata(&dir) {
            if !meta.is_dir() || meta.uid() != user() || meta.mode() & 0o077 != 0 {
                return Err(CONFLICT.into());
            }
        }
        if let Err(e) = fs::remove_file(dir.join("devices.json")) {
            if e.kind() != ErrorKind::NotFound {
                return Err("后台已停止，但未能清除原有配对，请检查目录权限".into());
            }
        }
    }
    fs::remove_file(path).map_err(|_| FAILED.to_owned())
}

pub(crate) async fn configure(home: &Path, base: &Path, action: &str) -> Result<(), String> {
    let _guard = MANAGEMENT.lock().await;
    if !matches!(action, "update" | "enable" | "disable" | "migrate") {
        return Err("不支持的登录项操作".into());
    }
    if matches!(action, "update" | "enable") {
        server::current().ok_or(server::UNCONFIGURED)?;
    }
    let path = home.join(PLIST);
    let socket = home.join(CONTROL);
    let root = socket.parent().ok_or(FAILED)?;
    let parent = path.parent().ok_or(FAILED)?;
    if action == "enable" {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)
            .map_err(|_| FAILED)?;
    }
    if !parent.try_exists().map_err(|_| FAILED)? && action == "migrate" {
        return Ok(());
    }
    let dir = fs::symlink_metadata(parent).map_err(|_| FAILED)?;
    if !dir.is_dir() || dir.uid() != user() || dir.mode() & 0o022 != 0 {
        return Err(CONFLICT.into());
    }
    let prior = previous(&path, root)?;
    if action == "migrate" {
        let Some(job) = prior.as_ref() else {
            return Ok(());
        };
        // A dev build must not take over a release installation, or vice versa.
        if job.native && job.executable != std::env::current_exe().map_err(|_| FAILED)? {
            return Ok(());
        }
    }
    if action != "enable" && prior.is_none() {
        return Err("请先开启后台服务".into());
    }
    let running = loaded(&path).await?;
    if running && prior.is_none() {
        return Err(CONFLICT.into());
    }
    // A damaged origin marker must not prevent a deliberate shutdown.
    if action == "disable" {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(root)
            .map_err(|_| FAILED)?;
        let meta = fs::symlink_metadata(root).map_err(|_| FAILED)?;
        if !meta.is_dir() || meta.uid() != user() || meta.mode() & 0o077 != 0 {
            return Err(CONFLICT.into());
        }
    }
    let current = state(&socket).await?;
    if action == "migrate" && prior.as_ref().is_some_and(|j| j.native) {
        // Keep an unloaded login item stopped and let launchd finish a pending start.
        let Some(snapshot) = current.as_ref() else {
            return Ok(());
        };
        if !running || snapshot["agentImage"] == json!(super::image_id()?) {
            return Ok(());
        }
    }
    if let Some(s) = current.as_ref() {
        if !running {
            return Err("请先关闭独立运行的远程办公服务".into());
        }
        if action == "enable" && s["native"] == true && s["background"] == true {
            return Ok(());
        }
        idle(s, action == "disable")?;
    }
    if action == "disable" {
        unload(&path, &socket).await?;
        return disable(
            &path,
            root,
            current
                .as_ref()
                .and_then(|s| s["serverProfile"].as_str())
                .or_else(|| server::current().map(|c| c.profile.as_str())),
        );
    }
    let store = OfficeStore::open(root)?;
    if !base.is_dir() {
        return Err("缺少远程办公资源目录，请检查应用安装".into());
    }
    if let Some(s) = current.as_ref() {
        preserve_origin(root, s)?;
    } else if prior.is_none() {
        let snapshot = store.load_devices()?;
        if ["devices", "guests"].iter().any(|key| {
            snapshot[*key]
                .as_array()
                .is_some_and(|rows| !rows.is_empty())
        }) {
            return Err("检测到未完成的登录项移除，请先恢复原服务".into());
        }
    }
    // Check the prior database and login keychain before interrupting a healthy agent.
    if prior.is_some() {
        let existing = OfficeStore::open(root)?;
        existing.load_devices()?;
        let saved = existing.load_connect()?;
        if current
            .as_ref()
            .is_some_and(|s| s["connect"]["enabled"] == true)
            && saved.is_null()
        {
            return Err("设备组未恢复，已保留原后台".into());
        }
    }
    let exe = std::env::current_exe().map_err(|_| FAILED)?;
    let next = stage(&path, &plist(&exe, base)?)?;
    let backup = prior.as_ref().map(|p| stage(&path, &p.bytes)).transpose()?;
    let was_native = prior.as_ref().is_some_and(|p| p.native);
    // Recheck the live service and disk ownership after staging, immediately
    // before bootout, including newly started tasks or desktop sessions.
    let check = state(&socket).await?;
    if let Some(s) = &check {
        idle(s, false)?;
    }
    if check.as_ref().map(|s| {
        (
            &s["url"],
            &s["storeOrigin"],
            &s["portalOrigin"],
            &s["native"],
        )
    }) != current.as_ref().map(|s| {
        (
            &s["url"],
            &s["storeOrigin"],
            &s["portalOrigin"],
            &s["native"],
        )
    }) || previous(&path, root)?.as_ref().map(|p| &p.bytes) != prior.as_ref().map(|p| &p.bytes)
    {
        return Err("后台服务状态已变化，已取消更新".into());
    }
    replace_job(
        &path,
        next,
        backup,
        running,
        || unload(&path, &socket),
        |candidate| start(&path, &socket, check.as_ref(), candidate || was_native),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::ready as immediate;

    #[tokio::test]
    async fn migration_does_not_switch_another_installation() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(PLIST);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let bytes = plist(
            &temp.path().join("other.app/Contents/MacOS/app"),
            temp.path(),
        )
        .unwrap();
        stage(&path, &bytes).unwrap().persist(&path).unwrap();
        configure(temp.path(), temp.path(), "migrate")
            .await
            .unwrap();
        assert_eq!(fs::read(path).unwrap(), bytes);
    }

    #[tokio::test]
    async fn migration_does_not_enable_an_unconfigured_service() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        configure(home, home, "migrate").await.unwrap();
        assert!(fs::read_dir(home).unwrap().next().is_none());
    }

    #[test]
    fn login_items_require_ownership_and_exact_arguments() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let path = root.join("job.plist");
        let exe = root.join("Test & Demo.app/Contents/MacOS/demo");
        let bytes = plist(&exe, root).unwrap();
        stage(&path, &bytes).unwrap().persist(&path).unwrap();
        assert!(previous(&path, root).unwrap().unwrap().native);
        let mut item: Value = plist::from_bytes(&bytes).unwrap();
        assert_eq!(item["ProgramArguments"], json!([exe, "--office-agent"]));
        item["ProgramArguments"] =
            json!(["/old/interpreter", root.join("agent/console.mjs"), "agent"]);
        plist::to_file_xml(&path, &item).unwrap();
        assert!(!previous(&path, root).unwrap().unwrap().native);
        item["ProgramArguments"][1] = json!("unrelated");
        plist::to_file_xml(&path, &item).unwrap();
        assert!(previous(&path, root).is_err());
        let link = root.join("link");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert!(previous(&link, root).is_err());
    }

    #[tokio::test]
    async fn failed_upgrade_restores_job_without_revoking_devices() {
        let temp = tempfile::tempdir().unwrap();
        let root = &temp.path().join("state");
        let profile = &server::current().unwrap().profile;
        let paired = OfficeStore::open(root).unwrap();
        let path = root.join("job.plist");
        fs::write(&path, b"initial").unwrap();
        let devices = root.join(profile).join("devices.json");
        assert!(paired.load_devices().is_ok());
        fs::write(&devices, b"paired").unwrap();
        let backup = stage(&path, b"initial").unwrap();
        let next = stage(&path, b"candidate").unwrap();
        let mut starts = 0;
        let result = replace_job(
            &path,
            next,
            Some(backup),
            true,
            || immediate(Ok(())),
            |candidate| {
                starts += 1;
                let bytes = fs::read(&path).unwrap();
                if candidate {
                    assert_eq!(bytes, b"candidate");
                    immediate(Err("offline".into()))
                } else {
                    assert_eq!(bytes, b"initial");
                    immediate(Ok(()))
                }
            },
        )
        .await;
        assert!(result.unwrap_err().contains("已恢复原配置"));
        assert_eq!(starts, 2);
        assert_eq!(fs::read(&devices).unwrap(), b"paired");
        fs::write(root.join("connect-test.bin"), b"group").unwrap();
        disable(&path, root, Some(profile)).unwrap();
        assert!(!path.exists() && !devices.exists());
        assert_eq!(fs::read(root.join("pairing-mode")).unwrap(), b"off");
        assert_eq!(fs::read(root.join("connect-test.bin")).unwrap(), b"group");
    }

    #[test]
    fn readiness_checks_origin_devices_and_portal() {
        let legacy = json!({"background":true,"url":"https://codex-remote.fixture.test","activeTasks":0,
            "portalOrigin":portal(),"devices":[{"id":"preserved"}]});
        let mut candidate = json!({"background":true,"url":portal(),"native":true,"activeTasks":0,
            "devices":[{"id":"preserved"}],"storeOrigin":legacy["url"]});
        assert!(!ready(&candidate, Some(&legacy), true));
        candidate["portalOrigin"] = json!(portal());
        assert!(ready(&candidate, Some(&legacy), true));
        candidate["devices"][0]["desktopConnected"] = json!(true);
        assert!(idle(&candidate, false).is_err());
        candidate["devices"] = json!([]);
        assert!(!ready(&candidate, Some(&legacy), true));
        candidate["activeTasks"] = json!(1);
        assert!(idle(&candidate, true).is_err());
    }
}
