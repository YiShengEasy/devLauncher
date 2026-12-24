use super::*;
use chrono::{Datelike, Local};
use rusqlite::{params, OptionalExtension};
use sha2::{Digest, Sha256};
use std::io::{self, Write};
use std::time::SystemTime;

#[derive(Default, Clone, Serialize, Deserialize, Debug)]
#[serde(default)]
pub struct File {
    pub id: i64,
    pub path: String,
    pub original: String,
    pub name: String,
    pub kind: String,
    pub source: String,
    pub project: String,
    #[serde(rename = "relatedProjects")]
    pub related_projects: Vec<String>,
    pub tags: Vec<String>,
    pub note: String,
    pub summary: String,
    pub created: i64,
    pub modified: i64,
    pub added: i64,
    pub used: i64,
    pub uses: u64,
    pub size: u64,
    pub favorite: bool,
    pub temporary: bool,
    pub archived: bool,
    pub referenced: bool,
    pub duplicate: bool,
    pub version: String,
    pub missing: bool,
    pub indexed: bool,
    pub sensitive: bool,
    pub score: f32,
}
#[derive(Default, Deserialize)]
pub struct Patch {
    favorite: Option<bool>,
    temporary: Option<bool>,
    tags: Option<Vec<String>>,
    project: Option<String>,
    note: Option<String>,
    source: Option<String>,
    version: Option<String>,
}
impl Patch {
    pub(super) fn favorite_only(&self) -> bool {
        self.favorite.is_some()
            && self.temporary.is_none()
            && self.tags.is_none()
            && self.project.is_none()
            && self.note.is_none()
            && self.source.is_none()
            && self.version.is_none()
    }
}
pub fn update(db: &Connection, id: i64, p: Patch) -> Res<()> {
    let tx = db.unchecked_transaction()?;
    let mut f = get(&tx, id)?;
    if let Some(x) = p.favorite {
        f.favorite = x;
    }
    if let Some(x) = p.temporary {
        f.temporary = x;
    }
    if let Some(x) = p.project {
        f.project = x.trim().into();
        if f.project.is_empty() {
            f.related_projects.clear();
        } else {
            f.related_projects.retain(|name| name != &f.project);
        }
    }
    if let Some(x) = p.note {
        f.note = x;
    }
    if let Some(x) = p.source {
        f.source = x;
    }
    if let Some(x) = p.version {
        f.version = x;
    }
    if let Some(x) = p.tags {
        f.tags = x
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
    }
    save(&tx, &f)?;
    tx.execute("UPDATE files SET origin='' WHERE id=?", [id])?;
    tx.commit()?;
    Ok(())
}
pub fn init(db: &Connection) -> Res<()> {
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS files (
          id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT UNIQUE NOT NULL, meta TEXT NOT NULL, lookup TEXT NOT NULL DEFAULT '',
          hash TEXT NOT NULL DEFAULT '', origin TEXT NOT NULL DEFAULT '', stamp TEXT NOT NULL DEFAULT '',
          done INTEGER NOT NULL DEFAULT 0, labels TEXT NOT NULL DEFAULT '[]', excerpt TEXT NOT NULL DEFAULT '');
        CREATE INDEX IF NOT EXISTS fingerprint ON files(hash);
        CREATE VIRTUAL TABLE IF NOT EXISTS contents USING fts5(body,tokenize='trigram');
        CREATE TABLE IF NOT EXISTS ignored (path TEXT PRIMARY KEY);")?;
    if db
        .prepare("SELECT * FROM files LIMIT 0")?
        .column_names()
        .contains(&"vector")
    {
        let tx = db.unchecked_transaction()?;
        tx.execute_batch("ALTER TABLE files DROP COLUMN vector;")?;
        // Keep the order of saved filter keys for the UI's serialized comparison.
        let mut settings = settings(&tx, Path::new(""))?;
        for item in &mut settings.collections {
            item.filter = tx.query_row(
                "SELECT CASE WHEN json_valid(?1) THEN json_remove(?1, '$.semantic') ELSE ?1 END",
                [&item.filter],
                |row| row.get(0),
            )?;
        }
        if !settings.collections.is_empty() {
            tx.execute(
                "UPDATE config SET value=? WHERE id=1",
                [serde_json::to_string(&settings)?],
            )?;
        }
        tx.commit()?;
    }
    if !db
        .prepare("SELECT * FROM files LIMIT 0")?
        .column_names()
        .contains(&"excerpt")
    {
        // FTS bodies have lost their original casing. Backfill in the normal index queue.
        let tx = db.unchecked_transaction()?;
        tx.execute_batch(
            "ALTER TABLE files ADD COLUMN excerpt TEXT NOT NULL DEFAULT '';
             UPDATE files SET done=0 WHERE id IN (SELECT rowid FROM contents);",
        )?;
        tx.commit()?;
    }
    Ok(())
}
pub fn settings(db: &Connection, root: &Path) -> Res<Settings> {
    let value: Option<String> = db
        .query_row("SELECT value FROM config WHERE id=1", [], |r| r.get(0))
        .optional()?;
    Ok(match value {
        Some(s) => serde_json::from_str(&s)?,
        None => Settings {
            root: display(root)?,
            ..Settings::default()
        },
    })
}
pub fn get(db: &Connection, id: i64) -> Res<File> {
    let meta: String = db.query_row("SELECT meta FROM files WHERE id=?", [id], |r| r.get(0))?;
    Ok(serde_json::from_str(&meta)?)
}
pub fn save(db: &Connection, f: &File) -> Res<()> {
    db.execute(
        "UPDATE files SET meta=?,lookup=? WHERE id=?",
        params![serde_json::to_string(f)?, search::lookup(f), f.id],
    )?;
    Ok(())
}
pub fn clear(db: &Connection, id: i64) -> Res<()> {
    db.execute("DELETE FROM contents WHERE rowid=?", [id])?;
    db.execute(
        "UPDATE files SET done=0,labels='[]',excerpt='' WHERE id=?",
        [id],
    )?;
    Ok(())
}
pub fn forget(db: &Connection, id: i64, ignore: bool) -> Res<()> {
    if ignore {
        db.execute(
            "INSERT OR IGNORE INTO ignored SELECT path FROM files WHERE id=?",
            [id],
        )?;
    }
    clear(db, id)?;
    db.execute("DELETE FROM files WHERE id=?", [id])?;
    Ok(())
}
pub fn display(path: &Path) -> Res<String> {
    Ok(path.to_str().ok_or("文件路径编码无效")?.to_string())
}
pub fn kind(path: &Path) -> (&'static str, &'static str) {
    match path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase()
        .as_str()
    {
        "pdf" | "txt" | "doc" | "docx" | "ppt" | "pptx" | "md" | "rtf" | "pages" | "key"
        | "odt" => ("文档", "Documents"),
        "xls" | "xlsx" | "csv" | "numbers" | "tsv" | "ods" => ("表格", "Data"),
        "png" | "jpg" | "jpeg" | "webp" | "heic" | "avif" | "tif" | "gif" | "bmp" | "svg" => {
            ("图片", "Images")
        }
        "mp4" | "mov" | "mkv" | "avi" | "webm" | "m4v" => ("视频", "Videos"),
        "mp3" | "wav" | "aac" | "flac" | "m4a" => ("音频", "Audio"),
        "zip" | "tar" | "gz" | "rar" | "7z" | "dmg" | "apk" | "pkg" | "jar" => {
            ("压缩包", "Archives")
        }
        "rs" | "py" | "c" | "js" | "jsx" | "ts" | "tsx" | "java" | "json" | "yml" | "yaml"
        | "sql" | "xml" | "html" | "css" | "sh" | "toml" | "go" | "swift" => ("代码", "Code"),
        _ => ("其他", "Others"),
    }
}
fn millis(t: SystemTime) -> i64 {
    t.duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
pub fn stamp(meta: &fs::Metadata) -> Res<String> {
    Ok(format!("{}:{:?}", meta.len(), meta.modified()?))
}
pub(super) fn open_local(path: &Path) -> Res<fs::File> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use rustix::fs::OFlags;
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32);
    }
    let file = opts.open(path)?;
    if !file.metadata()?.is_file() {
        return Err("仅支持普通文件".into());
    }
    Ok(file)
}
pub fn hash(path: &Path) -> Res<String> {
    let mut digest = Sha256::new();
    io::copy(&mut open_local(path)?, &mut digest)?;
    Ok(format!("{:x}", digest.finalize()))
}
pub fn safe_path(path: &Path) -> Res<PathBuf> {
    if !path.is_absolute() || !fs::symlink_metadata(path)?.is_file() {
        return Err("仅支持本地普通文件".into());
    }
    Ok(path.canonicalize()?)
}
pub fn checked(f: &File) -> Res<PathBuf> {
    let path = safe_path(Path::new(&f.path))?;
    if path != Path::new(&f.path) {
        return Err("路径已改变，请重新收录".into());
    }
    Ok(path)
}
pub fn record(
    db: &Connection,
    path: &Path,
    source: &str,
    project: &str,
    origin: &str,
) -> Res<(File, bool)> {
    let meta = fs::metadata(path)?;
    let key = display(path)?;
    let signature = stamp(&meta)?;
    let mut file = if let Some((data, old)) = db
        .query_row("SELECT meta,stamp FROM files WHERE path=?", [&key], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .optional()?
    {
        let f: File = serde_json::from_str(&data)?;
        if old == signature && !f.missing {
            return Ok((f, false));
        }
        clear(db, f.id)?;
        f
    } else {
        db.execute(
            "INSERT INTO files(path,meta,origin) VALUES(?,'{}',?)",
            params![key, origin],
        )?;
        File {
            id: db.last_insert_rowid(),
            path: key.clone(),
            original: key,
            name: display(Path::new(path.file_name().ok_or("文件名无效")?))?,
            kind: kind(path).0.into(),
            added: now(),
            source: source.into(),
            project: project.into(),
            ..File::default()
        }
    };
    file.size = meta.len();
    file.modified = millis(meta.modified()?);
    file.created = meta.created().map(millis).unwrap_or(file.modified);
    file.sensitive = analysis::sensitive(path) || analysis::sensitive(Path::new(&file.original));
    file.missing = false;
    file.indexed = false;
    file.summary.clear();
    db.execute(
        "UPDATE files SET stamp=?,hash='' WHERE id=?",
        params![signature, file.id],
    )?;
    save(db, &file)?;
    Ok((file, true))
}
fn archive_dir(root: &Path, path: &Path, project: &str) -> Res<PathBuf> {
    let date = Local::now();
    let dir = if project.is_empty() {
        root.join("Archive")
            .join(date.year().to_string())
            .join(format!("{:02}", date.month()))
            .join(kind(path).1)
    } else {
        root.join("Projects").join(project).join(kind(path).1)
    };
    fs::create_dir_all(root)?;
    let base = root.canonicalize()?;
    let mut current = base.clone();
    for part in dir.strip_prefix(root)?.components() {
        current.push(part);
        if let Err(e) = fs::create_dir(&current) {
            if e.kind() != io::ErrorKind::AlreadyExists {
                return Err(e.into());
            }
        }
        if !fs::symlink_metadata(&current)?.is_dir() {
            return Err("归档目录不是普通文件夹".into());
        }
    }
    Ok(current)
}
// Write in the destination directory, publish atomically without overwriting names.
fn copy_new(path: &Path, dir: &Path, digest: &str) -> Res<PathBuf> {
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    let original = open_local(path)?;
    io::copy(&mut &original, &mut tmp)?;
    #[cfg(target_os = "macos")]
    {
        // Preserve quarantine and other Finder attributes on the private, non-executable copy.
        use std::os::fd::AsRawFd;
        extern "C" {
            fn fcopyfile(from: i32, to: i32, state: *mut std::ffi::c_void, flags: u32) -> i32;
        }
        const COPYFILE_XATTR: u32 = 1 << 2;
        // Both descriptors stay open for this synchronous operation, no state object is retained.
        if unsafe {
            fcopyfile(
                original.as_raw_fd(),
                tmp.as_file().as_raw_fd(),
                std::ptr::null_mut(),
                COPYFILE_XATTR,
            )
        } != 0
        {
            return Err(io::Error::last_os_error().into());
        }
    }
    tmp.flush()?;
    if hash(tmp.path())? != digest {
        return Err("文件正在变化，请稍后重试".into());
    }
    let stem = path.file_stem().ok_or("文件名无效")?.to_string_lossy();
    let ext = path
        .extension()
        .map(|s| format!(".{}", s.to_string_lossy()))
        .unwrap_or_default();
    for i in 0..10000 {
        let name = if i == 0 {
            format!("{stem}{ext}")
        } else {
            format!("{stem} ({i}){ext}")
        };
        let dest = dir.join(name);
        match tmp.persist_noclobber(&dest) {
            Ok(_) => return Ok(dest),
            Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => tmp = e.file,
            Err(e) => return Err(e.error.into()),
        }
    }
    Err("文件名冲突过多".into())
}
pub struct Undo {
    before: Option<File>,
    after: File,
    origin: String,
    copied: Option<String>,
}
impl Undo {
    pub(super) fn referenced(&self) -> bool {
        self.after.referenced
    }
    pub(super) fn project(&self) -> &str {
        &self.after.project
    }
}
pub fn undo(db: &Connection, step: &Undo) -> Res<()> {
    let tx = db.unchecked_transaction()?;
    let f = get(&tx, step.after.id)?;
    let mut expected = step.after.clone();
    expected.indexed = f.indexed;
    expected.summary.clone_from(&f.summary);
    if serde_json::to_string(&f)? != serde_json::to_string(&expected)? {
        return Err("文件记录已变更，已保留".into());
    }
    if let Some(digest) = &step.copied {
        let path = checked(&f)?;
        let original = safe_path(Path::new(&f.original)).ok();
        if original
            .as_ref()
            .is_none_or(|p| p == &path || hash(p).ok().as_ref() != Some(digest))
            || hash(&path)? != *digest
        {
            return Err("原文件或副本发生变化，已保留归档".into());
        }
        fs::remove_file(path)?;
    }
    if let Some(old) = &step.before {
        let mut restored = old.clone();
        restored.indexed = f.indexed;
        restored.summary = f.summary;
        save(&tx, &restored)?;
        tx.execute(
            "UPDATE files SET origin=? WHERE id=?",
            params![step.origin, f.id],
        )?;
    } else {
        forget(&tx, f.id, false)?;
    }
    tx.commit()?;
    Ok(())
}
#[derive(Clone, Copy, PartialEq)]
pub enum ImportSource<'a> {
    Manual(&'a [(PathBuf, String)]),
    ClipboardFile,
    ClipboardImage,
}

#[cfg(test)]
pub fn import(
    db: &Connection,
    settings: &Settings,
    input: &Path,
    mode: &str,
    project: &str,
) -> Res<Undo> {
    import_from(
        db,
        settings,
        input,
        mode,
        project,
        ImportSource::Manual(&[]),
    )
}
pub fn import_from(
    db: &Connection,
    settings: &Settings,
    input: &Path,
    mode: &str,
    project: &str,
    source: ImportSource<'_>,
) -> Res<Undo> {
    let input = safe_path(input)?;
    let original = display(&input)?;
    // The gateway can serve an archived build, but cannot open its build tree.
    #[cfg(target_os = "macos")]
    let fallback =
        mode == "reference" && crate::codex_remote::native::needs_archive_copy(&original);
    #[cfg(not(target_os = "macos"))]
    let fallback = false;
    let archive = matches!(mode, "archive" | "project") || fallback;
    if mode == "project" && project.trim().is_empty() {
        return Err("请先选择项目".into());
    }
    if !matches!(
        mode,
        "archive" | "project" | "favorite" | "temporary" | "reference"
    ) {
        return Err("收纳方式无效".into());
    }
    if !project.is_empty()
        && (project == "." || project == ".." || project.contains(['/', '\\', ':']))
    {
        return Err("项目名不能包含路径分隔符".into());
    }
    let mut copied = None;
    let mut target = input.clone();
    if archive {
        let digest = hash(&input)?;
        let mut stmt = db
            .prepare("SELECT meta FROM files WHERE hash=? AND json_extract(meta,'$.archived')=1")?;
        let existing = stmt
            .query_map([&digest], |r| r.get::<_, String>(0))?
            .filter_map(|r| serde_json::from_str::<File>(&r.ok()?).ok())
            .find(|f| checked(f).and_then(|p| hash(&p)).ok().as_ref() == Some(&digest));
        if let Some(f) = existing {
            target = f.path.into();
        } else {
            let dir = archive_dir(Path::new(&settings.root), &input, project)?;
            target = copy_new(&input, &dir, &digest)?;
            copied = Some(digest);
        }
    }
    let result = (|| -> Res<Undo> {
        let tx = db.unchecked_transaction()?;
        let key = display(&target)?;
        let previous: Option<String> = tx
            .query_row("SELECT origin FROM files WHERE path=?", [&key], |r| {
                r.get(0)
            })
            .optional()?;
        let label = if matches!(source, ImportSource::Manual(_)) {
            "手动拖入"
        } else {
            "剪贴板"
        };
        let (mut f, _) = record(&tx, &target, label, project, "")?;
        if copied.is_some() {
            if let Some(data) = tx
                .query_row("SELECT meta FROM files WHERE path=?", [&original], |r| {
                    r.get::<_, String>(0)
                })
                .optional()?
            {
                let source: File = serde_json::from_str(&data)?;
                f.tags = source.tags;
                f.note = source.note;
                f.source = source.source;
                f.sensitive |= source.sensitive;
                f.project = source.project;
                f.related_projects = source.related_projects;
            }
        }
        let before = previous.as_ref().map(|_| f.clone());
        if copied.is_some() && source != ImportSource::ClipboardImage {
            f.original = original;
            f.sensitive |= analysis::sensitive(&input);
            f.created = fs::metadata(&input)?
                .created()
                .map(millis)
                .unwrap_or(f.created);
        }
        f.favorite |= mode == "favorite";
        f.temporary = mode == "temporary" || (!archive && f.temporary);
        f.archived |= archive;
        if mode == "reference" {
            f.referenced = !f.archived;
            f.added = now();
        }
        // Inferred labels are metadata only. Never use them as directory names.
        let project = match source {
            ImportSource::Manual(roots) if project.is_empty() => {
                projects::infer(&input, roots).unwrap_or("")
            }
            _ => project,
        };
        if !project.is_empty() && project != f.project {
            if f.project.is_empty() {
                f.project = project.into();
            } else if !f.related_projects.iter().any(|p| p == project) {
                f.related_projects.push(project.into());
            }
        }
        save(&tx, &f)?;
        tx.execute("DELETE FROM ignored WHERE path=?", [&key])?;
        tx.execute(
            "UPDATE files SET origin='', hash=coalesce(?,hash) WHERE id=?",
            params![copied, f.id],
        )?;
        tx.commit()?;
        Ok(Undo {
            before,
            after: f,
            origin: previous.unwrap_or_default(),
            copied: copied.clone(),
        })
    })();
    if result.is_err() && copied.is_some() && hash(&target).ok() == copied {
        let _ = fs::remove_file(&target);
    }
    result
}
impl Undo {
    pub fn id(&self) -> i64 {
        self.after.id
    }
}
