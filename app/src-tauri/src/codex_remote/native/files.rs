//! Phone file access. The network side only handles opaque references. Revalidate
//! the current grant, file identity and FileHub privacy flags on every open.
pub(crate) use crate::codex_remote::file_policy::needs_archive_copy;
pub(in crate::codex_remote) use crate::codex_remote::file_policy::{fold, lookup, sensitive};
use rusqlite::{Connection, OpenFlags};
use rustix::fs::{linkat, openat, unlinkat, AtFlags, Mode, OFlags};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    fs::{self, File, Metadata},
    io::{self, Read},
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Component, Path, PathBuf},
    sync::Mutex,
};

const GONE: &str = "文件不存在、已变化或未授权，请刷新列表";
const INDEX: &str = "暂时无法读取文件库，请在 Mac 上检查文件库";
const STORAGE: &str = "无法写入专用收件夹，请检查 Mac 上的目录权限和磁盘空间";
const FOLDER_DENIED: &str =
    "Mac 拒绝访问文件夹，请更新远程办公后台并检查系统设置中的「文件与文件夹」权限";
const PAGE: usize = 60;
type Result<T> = std::result::Result<T, String>;

fn owned(m: &Metadata) -> bool {
    // SAFETY: getuid has no preconditions.
    m.uid() == unsafe { libc::getuid() }
}
pub(in crate::codex_remote) fn info(path: &Path) -> Option<Metadata> {
    if !path.is_absolute() || fs::canonicalize(path).ok()?.as_os_str() != path.as_os_str() {
        return None;
    }
    let m = fs::symlink_metadata(path).ok()?;
    (owned(&m) && (m.is_dir() || (m.is_file() && m.nlink() == 1))).then_some(m)
}

// Pin each ancestor while descending, even if another process renames it.
fn open_path(path: &Path, dir: bool) -> Result<File> {
    let mut components = path.components().peekable();
    if components.next() != Some(Component::RootDir) {
        return Err(GONE.into());
    }
    let mut file = File::open("/").map_err(|_| GONE)?;
    while let Some(part) = components.next() {
        let Component::Normal(name) = part else {
            return Err(GONE.into());
        };
        let mut flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        if dir || components.peek().is_some() {
            flags |= OFlags::DIRECTORY;
        }
        file = openat(&file, name, flags, Mode::empty())
            .map_err(|e| match e {
                _ if io::Error::from(e).kind() == io::ErrorKind::PermissionDenied => FOLDER_DENIED,
                _ => GONE,
            })?
            .into();
    }
    Ok(file)
}

#[derive(Clone, PartialEq)]
struct Entry {
    path: PathBuf,
    index: Option<i64>,
    stamp: MetadataStamp,
}
#[derive(Clone, PartialEq)]
struct MetadataStamp {
    dev: u64,
    ino: u64,
    // Directory contents may change while a folder view is open.
    file: Option<(u64, i64, i64, i64, i64)>,
}
impl MetadataStamp {
    fn new(m: &Metadata) -> Self {
        Self {
            dev: m.dev(),
            ino: m.ino(),
            file: m.is_file().then(|| {
                (
                    m.len(),
                    m.mtime(),
                    m.mtime_nsec(),
                    m.ctime(),
                    m.ctime_nsec(),
                )
            }),
        }
    }
}

struct Reference {
    key: String,
    policy: [u8; 32],
    entry: Entry,
}
static REFS: Mutex<VecDeque<Reference>> = Mutex::new(VecDeque::new());
fn remember(entry: Entry, policy: [u8; 32]) -> String {
    let mut refs = REFS.lock().unwrap_or_else(|e| e.into_inner());
    // Repeated reads of an open library must not evict active downloads.
    // Only reuse references for the same grant, index row and filesystem stamp.
    if let Some(i) = refs
        .iter()
        .rposition(|r| r.policy == policy && r.entry == entry)
    {
        let reference = refs.remove(i).unwrap();
        let key = reference.key.clone();
        refs.push_back(reference);
        return key;
    }
    let key = format!("{:032x}", rand::random::<u128>());
    if refs.len() >= 4096 {
        refs.pop_front();
    }
    refs.push_back(Reference {
        key: key.clone(),
        policy,
        entry,
    });
    key
}
fn resolve(key: &str, policy: [u8; 32], dir: bool) -> Result<Entry> {
    let e = REFS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .rev()
        .find(|r| r.key == key && r.policy == policy)
        .map(|r| r.entry.clone())
        .ok_or(GONE)?;
    let m = info(&e.path).ok_or(GONE)?;
    if m.is_dir() != dir || MetadataStamp::new(&m) != e.stamp {
        return Err(GONE.into());
    }
    Ok(e)
}

pub(in crate::codex_remote) struct Access<'a> {
    grant: &'a Value,
    home: PathBuf,
    pub(in crate::codex_remote) inbox: PathBuf,
    policy: [u8; 32],
}
impl<'a> Access<'a> {
    pub(in crate::codex_remote) fn new(grant: &'a Value, home: PathBuf) -> Result<Self> {
        if !home.is_absolute()
            || grant["guest"] == true
            || grant["revoked"] == true
            || grant["projects"].as_array().is_some_and(|p| !p.is_empty())
            || !(grant["library"] == true
                || grant["upload"] == true
                || grant["folders"].as_array().is_some_and(|v| !v.is_empty()))
        {
            return Err("未授权文件访问".into());
        }
        Ok(Self {
            grant,
            inbox: home.join("Downloads/DevLauncher 收件夹"),
            policy: Sha256::digest(json!([grant, home]).to_string()).into(),
            home,
        })
    }

    fn can_upload(&self) -> bool {
        self.grant["upload"] == true && self.grant["readOnly"] != true
    }

    pub(in crate::codex_remote) fn index(&self) -> Result<Option<Connection>> {
        let file = self
            .home
            .join("Library/Application Support/com.yisheng.app/filehub/index.sqlite");
        match fs::symlink_metadata(&file) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Ok(_) if info(&file).is_some_and(|m| m.is_file()) => {}
            _ => return Err(INDEX.into()),
        }
        let db = Connection::open_with_flags(
            file,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(|_| INDEX)?;
        db.execute_batch(
            "PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=100; BEGIN",
        )
        .map_err(|_| INDEX)?;
        Ok(Some(db))
    }

    pub(in crate::codex_remote) fn allowed(&self, path: &Path) -> bool {
        path != self.home
            && path.parent().is_some()
            && path.to_str().is_some_and(|s| !sensitive(s))
            && (!path.starts_with(&self.inbox) || self.can_upload())
    }

    fn list(&self, query: &Value) -> Result<Value> {
        if !query.is_object()
            || query.get("folder").is_some_and(|v| !v.is_string())
            || query.get("offset").is_some_and(|v| !v.is_u64())
            || query.get("q").is_some_and(|v| !v.is_string())
        {
            return Err("无效的文件筛选条件".into());
        }
        let folder = query["folder"].as_str().unwrap_or_default();
        let archive = query["view"] == "archive";
        let q = fold(query["q"].as_str().unwrap_or_default());
        if q.len() > 1024 {
            return Err("无效的文件筛选条件".into());
        }
        let mut skip = query["offset"].as_u64().unwrap_or_default();
        let db = self.index()?;
        let mut items = Vec::new();
        let mut add = |path: PathBuf, dir: bool, indexed: Option<i64>| -> Result<bool> {
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                return Ok(false);
            };
            let key = fold(name);
            if !q.split_whitespace().all(|t| key.contains(t)) || !self.allowed(&path) {
                return Ok(false);
            }
            let Some(m) = info(&path).filter(|m| m.is_dir() == dir) else {
                return Ok(false);
            };
            let index = if dir {
                None
            } else {
                let Some(id) = lookup(db.as_ref(), &path)? else {
                    return Ok(false);
                };
                if indexed.is_some() && id != indexed {
                    return Ok(false);
                }
                id
            };
            if skip > 0 {
                skip -= 1;
                return Ok(false);
            }
            if items.len() == PAGE {
                return Ok(true);
            }
            let id = remember(
                Entry {
                    path: path.clone(),
                    index,
                    stamp: MetadataStamp::new(&m),
                },
                self.policy,
            );
            items.push(json!({"name":name,"id":id,"folder":dir,"size":if dir {0} else {m.len()}}));
            Ok(false)
        };
        let mut more = false;
        if !folder.is_empty() {
            let root = resolve(folder, self.policy, true)?;
            let mut children = Vec::new();
            for e in fs::read_dir(&root.path).map_err(|_| GONE)?.flatten() {
                let Ok(t) = e.file_type() else { continue };
                if t.is_dir() || t.is_file() {
                    children.push((!t.is_dir(), e.path()));
                }
            }
            children.sort_unstable();
            for (file, path) in children {
                if add(path, !file, None)? {
                    more = true;
                    break;
                }
            }
            if info(&root.path).map(|m| MetadataStamp::new(&m)) != Some(root.stamp) {
                return Err(GONE.into());
            }
        } else {
            let mut roots: Vec<PathBuf> = self.grant["folders"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .take(8)
                .map(PathBuf::from)
                .collect();
            if self.can_upload() && !roots.contains(&self.inbox) {
                roots.push(self.inbox.clone());
            }
            if !archive {
                for root in roots {
                    add(root, true, None)?;
                }
            }
            if let Some(db) = db.as_ref().filter(|_| self.grant["library"] == true) {
                let mut stmt = db.prepare("SELECT id,path FROM files WHERE json_valid(meta)
                    AND (NOT ?1 OR json_type(meta,'$.archived')='true' OR json_type(meta,'$.referenced')='true')
                    ORDER BY max(coalesce(json_extract(meta,'$.used'),0),coalesce(json_extract(meta,'$.modified'),0),
                    coalesce(json_extract(meta,'$.added'),0)) DESC,id DESC").map_err(|_| INDEX)?;
                let rows = stmt
                    .query_map([archive], |row| {
                        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
                    })
                    .map_err(|_| INDEX)?;
                for row in rows {
                    let (id, path) = row.map_err(|_| INDEX)?;
                    if add(path.into(), false, Some(id))? {
                        more = true;
                        break;
                    }
                }
            }
        }
        Ok(json!({"items":items,"more":more}))
    }

    pub(in crate::codex_remote) fn download(&self, id: &str) -> Result<(File, String)> {
        let e = resolve(id, self.policy, false)?;
        let f = open_path(&e.path, false)?;
        let m = f.metadata().map_err(|_| GONE)?;
        if !owned(&m)
            || m.nlink() != 1
            || MetadataStamp::new(&m) != e.stamp
            || lookup(self.index()?.as_ref(), &e.path)? != Some(e.index)
        {
            return Err(GONE.into());
        }
        if m.len() > 512 * 1024 * 1024 {
            return Err("单个文件最多下载 512 MB".into());
        }
        Ok((
            f,
            e.path
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or(GONE)?
                .to_owned(),
        ))
    }

    pub(in crate::codex_remote) fn prepare_inbox(&self) -> Result<File> {
        let downloads = self.inbox.parent().ok_or(STORAGE)?;
        if !info(downloads).is_some_and(|m| m.is_dir()) {
            return Err(STORAGE.into());
        }
        // Reuse the private directory without requesting creation rights on
        // Downloads on every chunk. open_path still rejects symlink races.
        match fs::symlink_metadata(&self.inbox) {
            Ok(m) if m.is_dir() => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if let Err(e) = fs::DirBuilder::new().mode(0o700).create(&self.inbox) {
                    match e.kind() {
                        io::ErrorKind::AlreadyExists => {}
                        io::ErrorKind::PermissionDenied => return Err(FOLDER_DENIED.into()),
                        _ => return Err(STORAGE.into()),
                    }
                }
            }
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
                return Err(FOLDER_DENIED.into())
            }
            _ => return Err(STORAGE.into()),
        }
        let dir = open_path(&self.inbox, true)?;
        let m = dir.metadata().map_err(|_| STORAGE)?;
        if !owned(&m) || m.mode() & 0o022 != 0 {
            return Err(STORAGE.into());
        }
        Ok(dir)
    }

    pub(in crate::codex_remote) fn folder(&self, id: &str) -> Result<PathBuf> {
        Ok(resolve(id, self.policy, true)?.path)
    }

    pub(in crate::codex_remote) fn reference(
        &self,
        path: PathBuf,
        index: Option<i64>,
        m: &Metadata,
    ) -> String {
        remember(
            Entry {
                path,
                index,
                stamp: MetadataStamp::new(m),
            },
            self.policy,
        )
    }

    #[cfg(test)]
    fn upload(&self, name: &str, body: &mut dyn Read, size: u64) -> Result<Value> {
        self.receive(name, body, size, || Ok(()))
    }
    fn receive<G>(
        &self,
        name: &str,
        body: &mut dyn Read,
        size: u64,
        authorize: impl FnOnce() -> Result<G>,
    ) -> Result<Value> {
        self.receive_named(name, body, size, authorize, false)
    }

    pub(in crate::codex_remote) fn receive_named<G>(
        &self,
        name: &str,
        body: &mut dyn Read,
        size: u64,
        authorize: impl FnOnce() -> Result<G>,
        staged: bool,
    ) -> Result<Value> {
        if !self.can_upload() {
            return Err("未授权上传".into());
        }
        if size > 256 * 1024 * 1024 {
            return Err("单个文件最多上传 256 MB".into());
        }
        if name.len() > 240
            || name.trim() != name
            || name.contains(['/', ':'])
            || sensitive(name)
            || (!staged && name.starts_with("手机截图-"))
        {
            return Err("文件名无效或属于敏感文件".into());
        }
        let dir = self.prepare_inbox()?;
        let valid = || {
            let m = dir.metadata().map_err(|_| STORAGE)?;
            let current = info(&self.inbox).ok_or(STORAGE)?;
            if m.mode() & 0o022 != 0 || MetadataStamp::new(&m) != MetadataStamp::new(&current) {
                return Err(STORAGE);
            }
            Ok(())
        };
        valid()?;
        let tmp = format!(".upload-{:032x}", rand::random::<u128>());
        let mut file = File::from(
            openat(
                &dir,
                tmp.as_str(),
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::RUSR | Mode::WUSR,
            )
            .map_err(|_| STORAGE)?,
        );
        let result = (|| -> Result<Value> {
            if io::copy(&mut body.take(size), &mut file).map_err(|_| STORAGE)? != size {
                return Err("上传中断".into());
            }
            file.sync_all().map_err(|_| STORAGE)?;
            valid()?;
            let m = file.metadata().map_err(|_| STORAGE)?;
            let named = info(&self.inbox.join(&tmp)).ok_or(STORAGE)?;
            if m.len() != size
                || m.nlink() != 1
                || MetadataStamp::new(&m) != MetadataStamp::new(&named)
            {
                return Err(STORAGE.into());
            }
            let _grant = authorize()?;
            linkat(&dir, tmp.as_str(), &dir, name, AtFlags::empty()).map_err(|e| {
                if e == rustix::io::Errno::EXIST {
                    "收件夹已有同名文件，请重命名后上传"
                } else {
                    STORAGE
                }
            })?;
            Ok(json!({"name":name,"size":size,"done":true}))
        })();
        let _ = unlinkat(&dir, tmp.as_str(), AtFlags::empty());
        result
    }
}

fn access(grant: &Value) -> Result<Access<'_>> {
    Access::new(grant, std::env::var_os("HOME").ok_or(GONE)?.into())
}
pub(super) fn list(grant: &Value, query: &Value) -> Result<Value> {
    access(grant)?.list(query)
}
// A private reference namespace, never passed to listing or upload routes.
#[derive(Clone)]
pub(in crate::codex_remote) struct Offer {
    home: PathBuf,
    expires: u64,
    file_id: i64,
    sent: u64,
    status: &'static str,
    grant: Value,
    pub(in crate::codex_remote) modified: i64,
    pub(in crate::codex_remote) item: Value,
    created: std::time::Instant,
}
impl Offer {
    pub(in crate::codex_remote) fn live(&self) -> bool {
        !matches!(self.status, "received" | "revoked")
            && super::now() < self.expires
            && self.created.elapsed().as_secs() < 600
    }
    pub(in crate::codex_remote) fn matches(&self, id: &str) -> bool {
        self.live() && self.item["id"] == id
    }
    pub(in crate::codex_remote) fn summary(&self) -> Value {
        let status = if !self.live() && !matches!(self.status, "received" | "revoked") {
            "expired"
        } else {
            self.status
        };
        json!({"fileId":self.file_id,"ref":self.item["id"],"expires":self.expires,"status":status,"sent":self.sent,"size":self.item["size"]})
    }
    pub(in crate::codex_remote) fn progress(&mut self, id: &str, bytes: u64) -> Result<()> {
        if !self.matches(id) {
            return Err(GONE.into());
        }
        self.sent = self.sent.max(bytes);
        self.status = if self.item["size"] == self.sent {
            "sent"
        } else {
            "transferring"
        };
        Ok(())
    }
    pub(in crate::codex_remote) fn finish(&mut self, id: &str, received: bool) -> Result<()> {
        if !self.matches(id) || (received && self.status != "sent") {
            return Err(GONE.into());
        }
        self.status = if received { "received" } else { "revoked" };
        Ok(())
    }
    pub(in crate::codex_remote) fn receive(&self, id: &str) -> Result<(File, String)> {
        if !self.matches(id) {
            return Err(GONE.into());
        }
        Access::new(&self.grant, self.home.clone())?.download(id)
    }
}
pub(super) fn offer(msg: &Value) -> Result<Offer> {
    offer_in(msg, std::env::var_os("HOME").ok_or(GONE)?.into())
}
pub(in crate::codex_remote) fn offer_in(msg: &Value, home: PathBuf) -> Result<Offer> {
    let grant = json!({"library":true,"version":super::random()});
    let a = Access::new(&grant, home.clone())?;
    let path = PathBuf::from(msg["path"].as_str().ok_or(GONE)?);
    let index = msg["fileId"].as_i64().ok_or(GONE)?;
    let m = info(&path).ok_or(GONE)?;
    if !m.is_file() || !a.allowed(&path) || lookup(a.index()?.as_ref(), &path)? != Some(Some(index))
    {
        return Err(GONE.into());
    }
    if m.len() > 512 * 1024 * 1024 {
        return Err("单个文件最多下载 512 MB".into());
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or(GONE)?
        .to_owned();
    let id = remember(
        Entry {
            path,
            index: Some(index),
            stamp: MetadataStamp::new(&m),
        },
        a.policy,
    );
    Ok(Offer {
        file_id: index,
        modified: m.mtime() * 1000 + m.mtime_nsec() / 1_000_000,
        sent: 0,
        status: "waiting",
        home,
        expires: super::now() + 600000,
        grant,
        item: json!({"name":name,"id":id,"size":m.len()}),
        created: std::time::Instant::now(),
    })
}
pub(super) fn download(grant: &Value, id: &str) -> Result<(File, String)> {
    access(grant)?.download(id)
}
pub(super) fn upload<G>(
    grant: &Value,
    name: &str,
    body: &mut dyn Read,
    size: u64,
    authorize: impl FnOnce() -> Result<G>,
) -> Result<Value> {
    access(grant)?.receive(name, body, size, authorize)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn fixture() -> (tempfile::TempDir, PathBuf) {
        let temp = tempfile::Builder::new()
            .prefix("phone-files-")
            .tempdir()
            .unwrap();
        let home = temp.path().canonicalize().unwrap();
        fs::create_dir(home.join("Downloads")).unwrap();
        (temp, home)
    }

    #[test]
    fn private_inbox_no_replace_or_partial_uploads() {
        let (_temp, home) = fixture();
        let grant = json!({"folders":[],"upload":true});
        let a = Access::new(&grant, home.clone()).unwrap();
        for name in [
            "",
            "../x",
            ".ignore",
            "pw/hello",
            "X.PEM",
            "code.env",
            "api-key.txt",
            "账号密码.txt",
            "x\u{202e}.txt",
        ] {
            assert!(a.upload(name, &mut io::empty(), 0).is_err(), "{name}");
        }
        assert!(a
            .upload("a.txt", &mut io::empty(), 256 * 1024 * 1024 + 1)
            .is_err());
        assert!(a.upload("a.txt", &mut io::empty(), 1).is_err());
        assert_eq!(fs::read_dir(&a.inbox).unwrap().count(), 0);
        a.upload("a.txt", &mut b"ok".as_slice(), 2).unwrap();
        assert!(a.upload("a.txt", &mut io::empty(), 0).is_err());
        assert_eq!(fs::read(a.inbox.join("a.txt")).unwrap(), b"ok");
        assert!(a
            .receive("cancelled.txt", &mut b"ok".as_slice(), 2, || Err::<(), _>(
                "revoked".to_owned()
            ))
            .is_err());
        assert!(!a.inbox.join("cancelled.txt").exists());
        a.upload("empty.txt", &mut io::empty(), 0).unwrap();
        assert_eq!(fs::read_dir(&a.inbox).unwrap().count(), 2);
        let ro = json!({"upload":true,"readOnly":true});
        assert!(Access::new(&ro, home)
            .unwrap()
            .upload("b.txt", &mut io::empty(), 0)
            .is_err());
    }

    #[test]
    fn opaque_references_bound_to_grant_and_file() {
        let (_temp, home) = fixture();
        let folder = home.join("Downloads");
        let path = folder.join("report.txt");
        fs::write(&path, "one").unwrap();
        fs::write(folder.join("settings.json"), "hidden").unwrap();
        symlink(&path, folder.join("alias")).unwrap();
        let grant = json!({"folders":[folder],"version":1});
        let a = Access::new(&grant, home.clone()).unwrap();
        let root = a.list(&json!({})).unwrap();
        let query = json!({"folder":root["items"][0]["id"]});
        let children = a.list(&query).unwrap();
        assert_eq!(children["items"].as_array().unwrap().len(), 1);
        assert!(!children.to_string().contains(home.to_str().unwrap()));
        let id = children["items"][0]["id"].as_str().unwrap();
        assert_eq!(a.list(&query).unwrap()["items"][0]["id"], id);
        assert_eq!(a.download(id).unwrap().1, "report.txt");
        let changed = json!({"folders":[folder],"version":2});
        assert!(Access::new(&changed, home).unwrap().download(id).is_err());
        fs::write(&path, "changed").unwrap();
        assert!(a.download(id).is_err());
        assert_ne!(a.list(&query).unwrap()["items"][0]["id"], id);
        fs::hard_link(&path, folder.join("hard")).unwrap();
        assert_eq!(a.list(&query).unwrap()["items"], json!([]));
    }

    #[test]
    fn island_references_use_the_original_in_recent_and_archive() {
        let (_temp, home) = fixture();
        let hub = home.join("Library/Application Support/com.yisheng.app/filehub");
        fs::create_dir_all(&hub).unwrap();
        let db = Connection::open(hub.join("index.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE files(id INTEGER PRIMARY KEY,path TEXT UNIQUE,meta TEXT NOT NULL)",
        )
        .unwrap();
        for (id, name, archived, referenced) in [
            (1, "original.txt", false, true),
            (2, "scanned.txt", false, false),
            (3, "copy.txt", true, false),
            (4, "settings.json", false, true),
        ] {
            let path = home.join("Downloads").join(name);
            fs::write(&path, name).unwrap();
            let meta = json!({"path":path,"id":id,"sensitive":false,"original":path,
                              "archived":archived,"referenced":referenced});
            db.execute(
                "INSERT INTO files VALUES (?,?,?)",
                rusqlite::params![id, path.to_str().unwrap(), meta.to_string()],
            )
            .unwrap();
        }
        let grant = json!({"library":true});
        let access = Access::new(&grant, home.clone()).unwrap();
        for (view, count) in [("recent", 3), ("archive", 2)] {
            let page = access.list(&json!({"view":view})).unwrap();
            let items = page["items"].as_array().unwrap();
            assert_eq!(items.len(), count);
            assert_eq!(items[0]["name"], "copy.txt");
            assert_eq!(items.last().unwrap()["name"], "original.txt");
            assert!(!page.to_string().contains(home.to_str().unwrap()));
        }
        let query = json!({"view":"archive","q":"original"});
        let page = access.list(&query).unwrap();
        let id = page["items"][0]["id"].as_str().unwrap();
        let path = home.join("Downloads/original.txt");
        let (file, _) = access.download(id).unwrap();
        assert_eq!(
            file.metadata().unwrap().ino(),
            fs::metadata(&path).unwrap().ino()
        );
        fs::write(&path, "latest").unwrap();
        assert!(access.download(id).is_err());
        let fresh = access.list(&query).unwrap();
        let id = fresh["items"][0]["id"].as_str().unwrap();
        let (mut file, _) = access.download(id).unwrap();
        let mut body = String::new();
        file.read_to_string(&mut body).unwrap();
        assert_eq!(body, "latest");
        db.execute("DELETE FROM files WHERE id=1", []).unwrap();
        assert!(access.download(id).is_err());
        assert_eq!(access.list(&query).unwrap()["items"], json!([]));
    }

    #[test]
    fn archived_build_download_checks_the_copy_and_source_privacy() {
        let (_temp, home) = fixture();
        let path = home.join("Downloads/Setup.exe");
        fs::write(&path, "archive").unwrap();
        let hub = home.join("Library/Application Support/com.yisheng.app/filehub");
        fs::create_dir_all(&hub).unwrap();
        let db = Connection::open(hub.join("index.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE files(id INTEGER PRIMARY KEY,path TEXT UNIQUE,meta TEXT NOT NULL)",
        )
        .unwrap();
        let source = home.join("target/release/Setup.exe");
        assert!(needs_archive_copy(source.to_str().unwrap()));
        assert!(!needs_archive_copy("target/release/secret.txt"));
        assert!(!needs_archive_copy(path.to_str().unwrap()));
        let meta = json!({"path":path,"id":1,"sensitive":false,"archived":true,"original":source});
        db.execute(
            "INSERT INTO files VALUES (1,?,?)",
            [path.to_str().unwrap(), &meta.to_string()],
        )
        .unwrap();
        let grant = json!({"library":true});
        let access = Access::new(&grant, home.clone()).unwrap();
        assert!(!access.allowed(&source));
        let page = access.list(&json!({"q":"setup.exe"})).unwrap();
        let item = &page["items"][0];
        assert_eq!(item["name"], "Setup.exe");
        let id = item["id"].as_str().unwrap();
        let (mut file, _) = access.download(id).unwrap();
        let mut data = String::new();
        file.read_to_string(&mut data).unwrap();
        assert_eq!(data, "archive");
        for change in [
            json!({"archived":false}),
            json!({"sensitive":true}),
            json!({"missing":true}),
            json!({"original":home.join("target/secret.txt")}),
            json!({"original":home.join("target/.hidden/Setup.exe")}),
            json!({"original":home.join("target/file.pem")}),
        ] {
            db.execute(
                "UPDATE files SET meta=json_patch(?,?)",
                [meta.to_string(), change.to_string()],
            )
            .unwrap();
            assert!(access.download(id).is_err());
            assert_eq!(access.list(&json!({})).unwrap()["items"], json!([]));
        }
    }

    #[test]
    fn index_privacy_checked_again_when_opening_from_folder() {
        let (_temp, home) = fixture();
        let folder = home.join("Downloads");
        let path = folder.join("sample.txt");
        fs::write(&path, "sample").unwrap();
        let hub = home.join("Library/Application Support/com.yisheng.app/filehub");
        fs::create_dir_all(&hub).unwrap();
        let db = Connection::open(hub.join("index.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE files(id INTEGER PRIMARY KEY,path TEXT UNIQUE,meta TEXT NOT NULL)",
        )
        .unwrap();
        let meta = json!({"path":path,"id":1,"sensitive":false,"missing":false});
        db.execute(
            "INSERT INTO files VALUES (1,?,?)",
            [path.to_str().unwrap(), &meta.to_string()],
        )
        .unwrap();
        let msg = json!({"fileId":1,"path":path});
        let offer = offer_in(&msg, home.clone()).unwrap();
        let id = offer.item["id"].as_str().unwrap();
        let mut expired = offer.clone();
        expired.expires = 0;
        assert!(expired.receive(id).is_err());
        assert_eq!(expired.summary()["status"], "expired");
        let mut receipt = offer.clone();
        assert!(receipt.finish(id, true).is_err());
        receipt.progress(id, 1).unwrap();
        assert_eq!(receipt.summary()["status"], "transferring");
        assert!(receipt.finish(id, true).is_err());
        receipt.progress(id, 6).unwrap();
        assert_eq!(receipt.summary()["status"], "sent");
        assert!(receipt.finish("stale", true).is_err());
        receipt.finish(id, true).unwrap();
        assert_eq!(receipt.summary()["status"], "received");
        assert!(receipt.receive(id).is_err());
        let mut withdrawn = offer.clone();
        withdrawn.finish(id, false).unwrap();
        assert_eq!(withdrawn.summary()["status"], "revoked");
        assert!(withdrawn.progress(id, 1).is_err());
        assert!(withdrawn.receive(id).is_err());
        assert!(offer.receive(id).is_ok());
        assert!(offer_in(&msg, home.clone()).unwrap().receive(id).is_err());
        assert!(offer_in(&json!({"fileId":2,"path":path}), home.clone()).is_err());
        let grant = json!({"library":true,"folders":[folder]});
        let a = Access::new(&grant, home).unwrap();
        assert!(a.download(id).is_err());
        let root = a.list(&json!({})).unwrap();
        let query = json!({"folder":root["items"][0]["id"]});
        let page = a.list(&query).unwrap();
        for item in [&page["items"][0], &root["items"][1]] {
            assert!(a.download(item["id"].as_str().unwrap()).is_ok());
        }
        db.execute_batch("UPDATE files SET meta=json_set(meta,'$.sensitive',json('true'))")
            .unwrap();
        for item in [&page["items"][0], &root["items"][1]] {
            assert!(a.download(item["id"].as_str().unwrap()).is_err());
        }
        assert!(offer.receive(id).is_err());
        assert_eq!(a.list(&query).unwrap()["items"], json!([]));
    }

    #[test]
    fn paginated_search_and_symlink_inbox() {
        let (_temp, home) = fixture();
        let folder = home.join("Downloads");
        symlink(&home, folder.join("DevLauncher 收件夹")).unwrap();
        let grant = json!({"upload":true,"folders":[folder]});
        let a = Access::new(&grant, home).unwrap();
        assert!(a.upload("x", &mut io::empty(), 0).is_err());
        for i in 0..=PAGE {
            fs::write(folder.join(format!("Test-{i}.txt")), "a").unwrap();
        }
        let root = a.list(&json!({})).unwrap();
        let mut q = json!({"folder":root["items"][0]["id"],"q":"test"});
        let first = a.list(&q).unwrap();
        assert_eq!(first["more"], true);
        assert_eq!(first["items"].as_array().unwrap().len(), PAGE);
        q["offset"] = json!(PAGE);
        let next = a.list(&q).unwrap();
        assert_eq!(next["more"], false);
        assert_eq!(next["items"].as_array().unwrap().len(), 1);
    }
}
