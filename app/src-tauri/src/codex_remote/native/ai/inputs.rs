use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

const INVALID: &str = "附件格式无效";
const LIMIT: usize = 8 * 1024 * 1024;
const TOO_LARGE: &str = "附件为空或总大小超过 8 MB";

pub(super) fn projects(rows: &[(String, String, String)]) -> Vec<(String, String)> {
    let mut projects = vec![];
    for (_, _, cwd) in rows {
        let path = Path::new(cwd);
        if !path.is_absolute()
            || path.file_name().is_none()
            || !path.is_dir()
            || projects.iter().any(|(_, p): &(String, String)| p == cwd)
        {
            continue;
        }
        let id = format!("{:x}", Sha256::digest(cwd.as_bytes()));
        projects.push((id, cwd.clone()));
    }
    projects
}

fn mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

#[cfg(unix)]
mod staging {
    use super::*;
    // Keep a lease open for as long as a CLI may still need its staged files.
    // After a crash the OS releases the lock, even if another agent is running.
    pub(super) const LEASE: &str = ".devlauncher-phone-v1";
    pub(in super::super) fn root() -> PathBuf {
        env::temp_dir().join(format!("com.yisheng.devlauncher.attachments-{}", unsafe {
            libc::geteuid()
        }))
    }

    fn private(meta: &fs::Metadata) -> bool {
        meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o077 == 0
    }

    fn private_dir(path: &Path) -> bool {
        path.symlink_metadata()
            .is_ok_and(|m| m.is_dir() && private(&m))
    }

    pub(super) struct Staged {
        pub(super) directory: tempfile::TempDir,
        pub(super) lease: fs::File,
    }

    impl Staged {
        pub(super) fn new(root: &Path) -> std::io::Result<Self> {
            if let Err(e) = fs::DirBuilder::new().mode(0o700).create(root) {
                if e.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(e);
                }
            }
            if !private_dir(root) {
                return Err(std::io::ErrorKind::PermissionDenied.into());
            }
            let directory = tempfile::Builder::new()
                .prefix("batch-")
                .rand_bytes(16)
                .permissions(fs::Permissions::from_mode(0o700))
                .tempdir_in(root)?;
            let mut lease = OpenOptions::new()
                .mode(0o600)
                .write(true)
                .create_new(true)
                .open(directory.path().join(LEASE))?;
            lease.try_lock().map_err(std::io::Error::from)?;
            writeln!(
                lease,
                "{}",
                directory.path().file_name().unwrap().to_string_lossy()
            )?;
            Ok(Self { directory, lease })
        }
        pub(super) fn write(&mut self, name: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
            let path = self.path().join(name);
            let mut file = OpenOptions::new()
                .mode(0o600)
                .write(true)
                .create_new(true)
                .open(&path)?;
            writeln!(self.lease, "{} {name}", file.metadata()?.ino())?;
            file.write_all(bytes)?;
            Ok(path)
        }
        pub(super) fn path(&self) -> &Path {
            self.directory.path()
        }
    }

    pub(in super::super) fn recover(root: &Path) {
        if !private_dir(root) {
            return;
        }
        let Ok(entries) = fs::read_dir(root) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if !name.starts_with("batch-") || name.len() != 22 || !private_dir(&path) {
                continue;
            }
            let marker = path.join(LEASE);
            let Ok(mut lease) = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&marker)
            else {
                continue;
            };
            let mut label = String::new();
            if !lease
                .metadata()
                .is_ok_and(|m| m.is_file() && m.nlink() == 1 && private(&m) && m.len() <= 4096)
                || lease.try_lock().is_err()
                || lease.read_to_string(&mut label).is_err()
                || label.lines().next() != Some(name)
            {
                continue;
            }
            // Never recursively remove a directory discovered on disk. Leave
            // unfamiliar entries, links and directories alone.
            for item in label.lines().skip(1).take(10) {
                let Some((ino, file)) = item.split_once(' ') else {
                    continue;
                };
                if Path::new(file).file_name().and_then(|f| f.to_str()) != Some(file) {
                    continue;
                }
                let path = path.join(file);
                if path.symlink_metadata().is_ok_and(|m| {
                    m.is_file()
                        && m.nlink() == 1
                        && private(&m)
                        && ino.parse::<u64>() == Ok(m.ino())
                }) {
                    let _ = fs::remove_file(path);
                }
            }
            let _ = fs::remove_file(marker);
            let _ = fs::remove_dir(path);
        }
    }
}
#[cfg(unix)]
use staging::Staged;
#[cfg(unix)]
pub(super) use staging::{recover, root};

#[cfg(windows)]
struct Staged(tempfile::TempDir);
#[cfg(windows)]
fn root() -> PathBuf {
    std::env::temp_dir()
}
#[cfg(windows)]
impl Staged {
    fn new(root: &Path) -> std::io::Result<Self> {
        tempfile::Builder::new()
            .prefix("office-input-")
            .tempdir_in(root)
            .map(Self)
    }
    fn write(&mut self, name: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
        let path = self.0.path().join(name);
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        f.write_all(bytes)?;
        Ok(path)
    }
}
static QUEUE: Mutex<Option<mpsc::Sender<Staged>>> = Mutex::new(None);

pub(super) fn shutdown() {
    if let Ok(mut sender) = QUEUE.lock() {
        sender.take();
    }
}

pub(super) struct Input {
    pub(super) items: Vec<Value>,
    pub(super) title: String,
    directory: Option<Staged>,
}
impl Input {
    pub(super) fn parse(p: &Value) -> Result<Self> {
        let mut text = match p.get("text") {
            None => String::new(),
            Some(Value::String(t)) if t.len() <= 32000 => t.trim().to_string(),
            _ => return Err("消息无效".into()),
        };
        let title = if text.is_empty() {
            "手机附件".into()
        } else {
            text.chars().take(80).collect()
        };
        let attachments: &[Value] = match p.get("attachments") {
            None => &[],
            Some(Value::Array(a)) if a.len() <= 10 => a,
            _ => return Err("一次最多上传 10 个附件".into()),
        };
        if attachments.is_empty() && text.is_empty() {
            return Err("消息不能为空".into());
        }
        let mut directory = None;
        let mut total = 0;
        let mut items = vec![];
        for (i, a) in attachments.iter().enumerate() {
            if !a
                .as_object()
                .is_some_and(|o| o.keys().all(|k| matches!(k.as_str(), "name" | "data")))
            {
                return Err(INVALID.into());
            }
            let name = a["name"]
                .as_str()
                .filter(|n| {
                    !n.is_empty()
                        && n.len() <= 255
                        && !n.contains(['/', '\\', ':'])
                        && !n.contains(char::is_control)
                        && *n != "."
                        && *n != ".."
                })
                .ok_or(INVALID)?;
            let data = a["data"].as_str().ok_or(INVALID)?;
            let encoded = if data.starts_with("data:") {
                data.split_once(";base64,").ok_or(INVALID)?.1
            } else {
                data
            };
            if encoded.len() > (LIMIT - total).div_ceil(3) * 4 {
                return Err(TOO_LARGE.into());
            }
            let bytes = STANDARD.decode(encoded).map_err(|_| INVALID)?;
            total += bytes.len();
            if bytes.is_empty() || total > LIMIT {
                return Err(TOO_LARGE.into());
            }
            if let Some(kind) = mime(&bytes) {
                items.push(json!({"type":"image","url":format!("data:{kind};base64,{encoded}")}));
            } else {
                if directory.is_none() {
                    directory = Some(Staged::new(&root()).map_err(|_| INVALID)?);
                }
                let clean: String = name
                    .chars()
                    .rev()
                    .take(60)
                    .map(|c| {
                        if c.is_alphanumeric() || matches!(c, '.' | '-' | '_') {
                            c
                        } else {
                            '_'
                        }
                    })
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                let path = directory
                    .as_mut()
                    .unwrap()
                    .write(&format!("{i}-{clean}"), &bytes)
                    .map_err(|_| INVALID)?;
                text.push_str(&format!("\n手机附件（临时文件） {}", path.display()));
            }
        }
        if !text.is_empty() {
            items.insert(
                0,
                json!({"type":"text","text":text.trim(),"text_elements":[]}),
            );
        }
        Ok(Self {
            items,
            title,
            directory,
        })
    }
    pub(super) fn retain(&mut self) {
        if let Some(dir) = self.directory.take() {
            // Keep staged files available after the originating turn completes.
            let Ok(mut queue) = QUEUE.lock() else { return };
            let sender = queue.get_or_insert_with(|| {
                let (tx, rx) = mpsc::channel();
                std::thread::spawn(move || {
                    let mut due = std::collections::VecDeque::<(Instant, Staged)>::new();
                    loop {
                        let wait = due
                            .front()
                            .map(|(end, _)| end.saturating_duration_since(Instant::now()))
                            .unwrap_or(Duration::from_secs(3600));
                        match rx.recv_timeout(wait) {
                            Ok(dir) => {
                                due.push_back((Instant::now() + Duration::from_secs(3600), dir))
                            }
                            Err(mpsc::RecvTimeoutError::Disconnected) => break,
                            Err(_) => {}
                        }
                        while due.front().is_some_and(|(end, _)| *end <= Instant::now()) {
                            due.pop_front();
                        }
                    }
                });
                tx
            });
            let _ = sender.send(dir);
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    #[test]
    fn private_attachments() {
        let input=Input::parse(&json!({"attachments":[{"name":"photo","data":"iVBORw0KGgo="},{"name":"示例.md","data":"YWJj"}]})).unwrap();
        assert_eq!(input.items[1]["type"], "image");
        let file = input.directory.as_ref().unwrap().path().join("1-示例.md");
        assert_eq!(fs::read(&file).unwrap(), b"abc");
        assert_eq!(file.metadata().unwrap().mode() & 0o077, 0);
        drop(input);
        assert!(!file.exists());
    }
    #[test]
    fn recover_only_orphaned_files() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("batches");
        recover(&root);
        assert!(!root.exists());
        let mut live = Staged::new(&root).unwrap();
        let active = live.write("0-live", b"abc").unwrap();
        let mut orphan = Staged::new(&root).unwrap();
        let stale = orphan.write("0-stale", b"abc").unwrap();
        let dir = orphan.directory.keep();
        drop(orphan.lease);
        recover(&root);
        assert!(active.is_file());
        assert!(!stale.exists());
        assert!(!dir.exists());
    }

    #[test]
    fn refuses_unknown_directories_and_replaced_files() {
        #[cfg(unix)]
        use std::os::unix::fs::symlink;
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("batches");
        let mut orphan = Staged::new(&root).unwrap();
        let old = orphan.write("0-item", b"old").unwrap();
        let dir = orphan.directory.keep();
        drop(orphan.lease);
        let saved = dir.join("1-unrelated");
        fs::rename(&old, &saved).unwrap();
        symlink(&saved, &old).unwrap();
        let unknown = root.join("batch-0000000000000000");
        fs::DirBuilder::new().mode(0o700).create(&unknown).unwrap();
        fs::write(unknown.join("0-item"), b"untouched").unwrap();
        let alias = home.path().join("alias");
        symlink(&root, &alias).unwrap();
        assert!(Staged::new(&alias).is_err());
        recover(&alias);
        assert!(dir.join(staging::LEASE).exists());
        recover(&root);
        assert!(old.is_symlink());
        assert_eq!(fs::read(saved).unwrap(), b"old");
        assert_eq!(fs::read(unknown.join("0-item")).unwrap(), b"untouched");
    }

    #[test]
    fn rejects_paths_and_limits() {
        for name in ["/tmp/path", "../x", "a\nb", "..", "c:\\download"] {
            assert!(Input::parse(&json!({"attachments":[{"name":name,"data":"YWJj"}]})).is_err());
        }
        let a = json!({"name":"a","data":"YWJj"});
        assert!(Input::parse(&json!({"attachments":vec![a;11]})).is_err());
        assert!(
            Input::parse(&json!({"attachments":[{"name":"a","data":"YWJj","path":"/tmp/a"}]}))
                .is_err()
        );
        assert!(Input::parse(
            &json!({"attachments":[{"name":"a","data":"A".repeat(LIMIT.div_ceil(3)*4+4)}]})
        )
        .is_err());
    }
}
