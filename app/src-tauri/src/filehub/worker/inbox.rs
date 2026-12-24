use super::*;
use std::sync::LazyLock;
use std::time::SystemTime;

// FileTransfers reserves this name for an explicit phone screenshot upload.
static STAGED_SCREENSHOT: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"^手机截图-[0-9]{8}-[0-9]{6}-[a-f0-9]{12}\.(?:png|jpe?g|webp|heic|heif)$")
        .unwrap()
});

pub(in crate::filehub) struct Inbox {
    path: PathBuf,
    scanned: Mutex<Option<SystemTime>>,
}

impl Inbox {
    pub(in crate::filehub) fn new(path: PathBuf) -> Self {
        Self {
            path,
            scanned: Mutex::new(None),
        }
    }

    fn modified(&self) -> Option<SystemTime> {
        let meta = fs::symlink_metadata(&self.path).ok()?;
        if !meta.is_dir() {
            return None;
        }
        meta.modified().ok()
    }
}

// The remote service creates this directory lazily. Check its timestamp
// without creating it or watching the rest of Downloads.
pub(super) fn next_job(h: &Hub, rx: &mpsc::Receiver<Job>) -> Option<Job> {
    let Some(inbox) = &h.inbox else {
        return rx.recv().ok();
    };
    loop {
        match rx.recv_timeout(Duration::from_secs(3)) {
            Ok(job) => return Some(job),
            Err(mpsc::RecvTimeoutError::Disconnected) => return None,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if *inbox.scanned.lock().unwrap() != inbox.modified() {
                    return Some(Job::Index);
                }
            }
        }
    }
}

pub(in crate::filehub) fn sync_inbox(h: &Hub, db: &Connection, force: bool) -> Res<bool> {
    let Some(inbox) = &h.inbox else {
        return Ok(false);
    };
    let mut scanned = inbox.scanned.lock().unwrap();
    let stamp = inbox.modified();
    if !force && *scanned == stamp {
        return Ok(false);
    }
    #[cfg(windows)]
    let canonical = crate::codex_remote::windows_files::info(&inbox.path)
        .filter(|m| m.is_dir())
        .and_then(|_| inbox.path.canonicalize().ok());
    #[cfg(windows)]
    let Some(dir) = canonical.as_ref() else {
        *scanned = stamp;
        return Ok(false);
    };
    #[cfg(not(windows))]
    let dir = &inbox.path;
    if stamp.is_none() || dir.canonicalize()? != *dir {
        *scanned = stamp;
        return Ok(false);
    }
    #[cfg(unix)]
    let owner = {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(dir)?;
        if meta.uid() != fs::metadata(&h.db)?.uid() || meta.mode() & 0o022 != 0 {
            *scanned = stamp;
            return Ok(false);
        }
        meta.uid()
    };
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) => {
            // Do not wake the UI continuously when Downloads access is denied.
            *scanned = stamp;
            return Err(e.into());
        }
    };
    let _guard = h.writes.lock().unwrap();
    let tx = db.unchecked_transaction()?;
    let mut added = false;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.to_str().is_none() || skipped(&path, dir) || analysis::sensitive(&path) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        #[cfg(windows)]
        if crate::codex_remote::windows_files::info(&path).is_none() {
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        // FileTransfers publishes via an exclusive hard link, then unlinks
        // the hidden temporary file. Only accept the completed upload.
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if meta.nlink() != 1 || meta.uid() != owner {
                continue;
            }
        }
        if ignored(&tx, &path)? || store::safe_path(&path).as_ref().ok() != Some(&path) {
            continue;
        }
        // Only the first import sets temporary. Refreshes must respect removal
        // from the tray, archiving and user edits, even if the file changes.
        let stage = STAGED_SCREENSHOT.is_match(&entry.file_name().to_string_lossy())
            && !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM files WHERE path=?)",
                [store::display(&path)?],
                |row| row.get::<_, bool>(0),
            )?;
        let (mut file, changed) = store::record(&tx, &path, "手机上传", "", "")?;
        if stage {
            file.temporary = true;
            store::save(&tx, &file)?;
        }
        added |= changed;
    }
    tx.commit()?;
    *scanned = stamp;
    Ok(added)
}
