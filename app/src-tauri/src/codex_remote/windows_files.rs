//! Windows backend for the same grant, list and chunk protocol as macOS.
//! Resolve every component under the local profile, reject links and retain
//! non-delete-shared handles while opening a child or publishing an upload.
use super::{file_policy, office_store::uuid};
pub(super) use file_policy::fold;
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read},
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::{Component, Path, PathBuf, Prefix},
    sync::Mutex,
};
use windows_sys::Win32::Storage::FileSystem::*;

type Result<T> = std::result::Result<T, String>;
const GONE: &str = "文件已变化或未授权，请刷新列表";
const STORAGE: &str = "无法写入收件夹，请检查目录和磁盘空间";
const INDEX: &str = "暂时无法读取文件库";

fn normal(path: &Path) -> Option<PathBuf> {
    let s = path.to_str()?;
    let path = Path::new(s.strip_prefix(r"\\?\").unwrap_or(s));
    if !path.is_absolute()
        || !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(),Prefix::Disk(_)))
    {
        return None;
    }
    Some(path.to_path_buf())
}
pub(super) fn sensitive(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    name.is_empty()
        || name.ends_with([' ', '.'])
        || name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
        || file_policy::sensitive(name)
        || matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        || (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem[3..]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_digit() || "¹²³".contains(c))
        || matches!(
            name.rsplit('.')
                .next()
                .unwrap_or("")
                .to_ascii_lowercase()
                .as_str(),
            "lnk"
                | "url"
                | "scf"
                | "exe"
                | "cmd"
                | "com"
                | "bat"
                | "dll"
                | "ps1"
                | "vbs"
                | "msi"
                | "scr"
                | "hta"
                | "reg"
                | "pif"
        )
}

#[derive(Clone, Copy, PartialEq)]
struct Stamp {
    volume: u64,
    index: u64,
    file: Option<(u64, u64)>,
}
fn stamp(file: &File) -> Option<Stamp> {
    let mut st = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file owns the handle, st is initialized and writable.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut st) } == 0
        || st.dwFileAttributes
            & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_OFFLINE)
            != 0
    {
        return None;
    }
    let dir = st.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    if !dir && st.nNumberOfLinks != 1 {
        return None;
    }
    let combine = |hi: u32, lo: u32| (u64::from(hi) << 32) | u64::from(lo);
    Some(Stamp {
        volume: st.dwVolumeSerialNumber.into(),
        index: combine(st.nFileIndexHigh, st.nFileIndexLow),
        file: (!dir).then(|| {
            (
                combine(st.nFileSizeHigh, st.nFileSizeLow),
                combine(
                    st.ftLastWriteTime.dwHighDateTime,
                    st.ftLastWriteTime.dwLowDateTime,
                ),
            )
        }),
    })
}
pub(super) fn single(f: &File) -> bool {
    stamp(f).is_some_and(|s| s.file.is_some())
}

fn handles(path: &Path) -> Option<Vec<File>> {
    let path = normal(path)?;
    let home = normal(&std::env::home_dir()?)?;
    if !path.starts_with(&home) {
        return None;
    }
    let mut pinned = Vec::new();
    let mut cursor = PathBuf::new();
    for part in path.components() {
        cursor.push(part);
        match part {
            Component::Prefix(_) | Component::RootDir => continue,
            Component::Normal(name) if !name.to_str()?.contains(':') => (),
            _ => return None,
        }
        let file = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(&cursor)
            .ok()?;
        let st = stamp(&file)?;
        if cursor != path && st.file.is_some() {
            return None;
        }
        pinned.push(file);
    }
    if normal(&path.canonicalize().ok()?)? != path {
        return None;
    }
    Some(pinned)
}
pub(super) fn open_image(path: &Path) -> Option<File> {
    let file = handles(path)?.pop()?;
    (single(&file) && file.metadata().ok()?.len() <= 12 << 20).then_some(file)
}

pub(crate) fn info(path: &Path) -> Option<Metadata> {
    handles(path)?.last()?.metadata().ok()
}
pub(super) fn lookup(db: Option<&Connection>, path: &Path) -> Result<Option<Option<i64>>> {
    let canonical = path.canonicalize().map_err(|_| GONE)?;
    file_policy::lookup(db, &canonical)
}

#[derive(Clone, PartialEq)]
struct Entry {
    path: PathBuf,
    stamp: Stamp,
    policy: String,
    index: Option<i64>,
}
static REFS: Mutex<VecDeque<(String, Entry)>> = Mutex::new(VecDeque::new());
pub(super) struct Access<'a> {
    grant: &'a Value,
    home: PathBuf,
    pub(super) inbox: PathBuf,
    policy: String,
}
impl<'a> Access<'a> {
    pub(super) fn new(grant: &'a Value, home: PathBuf) -> Result<Self> {
        let home = normal(&home).ok_or(GONE)?;
        let inbox = home.join("Downloads").join("DevLauncher 收件夹");
        Ok(Self {
            grant,
            home,
            inbox,
            policy: json!([grant["device"], grant["version"]]).to_string(),
        })
    }
    pub(super) fn index(&self) -> Result<Option<Connection>> {
        let file = PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or(INDEX)?)
            .join("com.yisheng.app")
            .join("filehub")
            .join("index.sqlite");
        if !file.try_exists().map_err(|_| INDEX)? {
            return Ok(None);
        }
        let _pinned = handles(&file).ok_or(INDEX)?;
        let db = Connection::open_with_flags(
            &file,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(|_| INDEX)?;
        db.execute_batch(
            "PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=100; BEGIN",
        )
        .map_err(|_| INDEX)?;
        Ok(Some(db))
    }
    pub(super) fn allowed(&self, path: &Path) -> bool {
        let Some(path) = normal(path) else {
            return false;
        };
        let Ok(relative) = path.strip_prefix(&self.home) else {
            return false;
        };
        !relative.as_os_str().is_empty()
            && relative.components().all(|c| {
                matches!(c,Component::Normal(n)
            if n.to_str().is_some_and(|s| !s.eq_ignore_ascii_case("AppData") && !sensitive(s)))
            })
            && (!path.starts_with(&self.inbox) || self.grant["upload"] == true)
    }
    pub(super) fn reference(&self, path: PathBuf, index: Option<i64>, _: &Metadata) -> String {
        let Some(stamp) = handles(&path).and_then(|p| stamp(p.last()?)) else {
            return String::new();
        };
        let e = Entry {
            path,
            index,
            stamp,
            policy: self.policy.clone(),
        };
        let mut refs = REFS.lock().unwrap_or_else(|e| e.into_inner());
        let key = refs
            .iter()
            .position(|(_, v)| v == &e)
            .and_then(|i| refs.remove(i))
            .map(|v| v.0)
            .unwrap_or_else(uuid);
        if refs.len() >= 4096 {
            refs.pop_front();
        }
        refs.push_back((key.clone(), e));
        key
    }
    fn resolve(&self, id: &str, dir: bool) -> Result<(File, Entry)> {
        let e = REFS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|(k, e)| k == id && e.policy == self.policy)
            .map(|(_, e)| e.clone())
            .ok_or(GONE)?;
        let mut files = handles(&e.path).ok_or(GONE)?;
        let f = files.pop().ok_or(GONE)?;
        if !self.allowed(&e.path) || stamp(&f) != Some(e.stamp) || dir != e.stamp.file.is_none() {
            return Err(GONE.into());
        }
        if !dir && lookup(self.index()?.as_ref(), &e.path)? != Some(e.index) {
            return Err(GONE.into());
        }
        Ok((f, e))
    }
    pub(super) fn folder(&self, id: &str) -> Result<PathBuf> {
        Ok(self.resolve(id, true)?.1.path)
    }
    pub(super) fn download(&self, id: &str) -> Result<(File, String)> {
        let (f, e) = self.resolve(id, false)?;
        if e.stamp.file.ok_or(GONE)?.0 > 512 * 1024 * 1024 {
            return Err("单个文件最多下载 512 MB".into());
        }
        Ok((
            f,
            e.path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or(GONE)?
                .into(),
        ))
    }
    pub(super) fn prepare_inbox(&self) -> Result<(u64, u64)> {
        if self.grant["upload"] != true || self.grant["readOnly"] == true {
            return Err(GONE.into());
        }
        let _parents = handles(self.inbox.parent().ok_or(STORAGE)?).ok_or(STORAGE)?;
        if let Err(e) = fs::create_dir(&self.inbox) {
            if e.kind() != io::ErrorKind::AlreadyExists {
                return Err(STORAGE.into());
            }
        }
        let st = handles(&self.inbox)
            .and_then(|p| stamp(p.last()?))
            .filter(|s| s.file.is_none())
            .ok_or(STORAGE)?;
        Ok((st.volume, st.index))
    }
    pub(super) fn receive_named<G>(
        &self,
        name: &str,
        body: &mut dyn Read,
        size: u64,
        authorize: impl FnOnce() -> Result<G>,
        _: bool,
    ) -> Result<()> {
        if sensitive(name) || name.len() > 240 || size > 256 * 1024 * 1024 {
            return Err(GONE.into());
        }
        let _pins = handles(&self.inbox).ok_or(STORAGE)?;
        let mut tmp = tempfile::Builder::new()
            .prefix(".upload-")
            .tempfile_in(&self.inbox)
            .map_err(|_| STORAGE)?;
        if io::copy(&mut body.take(size + 1), &mut tmp).map_err(|_| STORAGE)? != size
            || !single(tmp.as_file())
        {
            return Err(STORAGE.into());
        }
        tmp.as_file().sync_all().map_err(|_| STORAGE)?;
        let _grant = authorize()?;
        tmp.persist_noclobber(self.inbox.join(name))
            .map_err(|_| STORAGE)?;
        Ok(())
    }
}
