use super::*;
use notify::{RecursiveMode, Watcher};
use rusqlite::params;
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

mod inbox;
pub(super) use inbox::{sync_inbox, Inbox};

fn rows(db: &Connection) -> Res<Vec<(File, String)>> {
    let mut q = db.prepare("SELECT meta,origin FROM files")?;
    let mut rows = q.query([])?;
    let mut result = vec![];
    while let Some(row) = rows.next()? {
        result.push((
            serde_json::from_str(row.get_ref(0)?.as_str()?)?,
            row.get(1)?,
        ));
    }
    Ok(result)
}
fn reset_text(db: &Connection, f: &mut File) -> Res<()> {
    store::clear(db, f.id)?;
    f.summary.clear();
    f.indexed = false;
    store::save(db, f)
}

pub fn configure(h: &Hub, db: &Connection, mut settings: Settings) -> Res<()> {
    let root = Path::new(&settings.root);
    if !root.is_absolute() || (root.exists() && !root.is_dir()) {
        return Err("请选择有效的归档目录".into());
    }
    let mut seen = HashSet::new();
    for folder in &mut settings.folders {
        let path = Path::new(&folder.path);
        if !path.is_absolute() || !path.is_dir() {
            return Err("监听目录不存在或未授权".into());
        }
        let path = path.canonicalize()?;
        if path.parent().is_none() || path.starts_with(h.db.parent().unwrap()) {
            return Err("请选择具体的工作目录".into());
        }
        folder.path = store::display(&path)?;
        if !seen.insert(folder.path.clone()) {
            return Err("监听目录重复".into());
        }
    }
    settings.ai &= settings.content;
    settings.ocr &= settings.content;
    let _guard = h.writes.lock().unwrap();
    let old = h.settings(db)?;
    let reindex = (old.content, old.ocr, old.ai) != (settings.content, settings.ocr, settings.ai);
    let refresh = reindex || old.folders != settings.folders;
    let tx = db.unchecked_transaction()?;
    if refresh {
        for (mut f, origin) in rows(&tx)? {
            if !origin.is_empty() {
                if let Some(folder) = settings.folders.iter().find(|d| d.path == origin) {
                    f.source = source(folder);
                    f.project = folder.project.clone();
                    store::save(&tx, &f)?;
                } else {
                    store::forget(&tx, f.id, false)?;
                    continue;
                }
            }
            if reindex {
                reset_text(&tx, &mut f)?;
            }
        }
    }
    tx.execute(
        "INSERT OR REPLACE INTO config VALUES(1,?)",
        [serde_json::to_string(&settings)?],
    )?;
    tx.commit()?;
    if refresh {
        h.send(Job::Refresh)?;
    }
    Ok(())
}
fn source(folder: &Folder) -> String {
    if !folder.source.trim().is_empty() {
        return folder.source.trim().into();
    }
    let name = folder.path.to_lowercase();
    if name.contains("xwechat") || name.contains("wechat") {
        "微信"
    } else if name.contains("codex") {
        "Codex"
    } else if name.ends_with("/downloads") {
        "下载"
    } else if name.ends_with("/desktop") {
        "桌面"
    } else {
        "目录发现"
    }
    .into()
}
fn skipped(path: &Path, base: &Path) -> bool {
    let Ok(rel) = path.strip_prefix(base) else {
        return true;
    };
    rel.components().any(|p| {
        let name = p.as_os_str().to_string_lossy();
        name.starts_with('.')
            || name.starts_with("~$")
            || matches!(
                name.as_ref(),
                "node_modules"
                    | "target"
                    | "__pycache__"
                    | "Caches"
                    | "DerivedData"
                    | "vendor"
                    | "Library"
            )
            || [
                ".part",
                ".download",
                ".crdownload",
                ".tmp",
                ".app",
                ".photoslibrary",
            ]
            .iter()
            .any(|ext| name.ends_with(ext))
    })
}
fn ignored(db: &Connection, path: &Path) -> Res<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM ignored WHERE path=?)",
        [store::display(path)?],
        |row| row.get(0),
    )?)
}
fn discover(h: &Hub, db: &Connection, folder: &Folder, path: &Path) -> Res<usize> {
    let base = Path::new(&folder.path);
    if skipped(path, base) || path.starts_with(h.db.parent().unwrap()) || !path.exists() {
        return Ok(0);
    }
    let meta = fs::symlink_metadata(path)?;
    if meta.is_symlink() || !path.canonicalize()?.starts_with(base) {
        return Ok(0);
    }
    if meta.is_dir() {
        let mut missed = 0;
        for entry in fs::read_dir(path)? {
            missed += entry
                .ok()
                .and_then(|e| discover(h, db, folder, &e.path()).ok())
                .unwrap_or(1);
        }
        return Ok(missed);
    }
    if !meta.is_file() || analysis::sensitive(path) {
        return Ok(0);
    }
    let _guard = h.writes.lock().unwrap();
    if !h.settings(db)?.folders.contains(folder) || ignored(db, path)? {
        return Ok(0);
    }
    let tx = db.unchecked_transaction()?;
    store::record(&tx, path, &source(folder), &folder.project, &folder.path)?;
    tx.commit()?;
    Ok(0)
}
fn reconcile(h: &Hub, db: &Connection, paths: Option<&HashSet<PathBuf>>) -> Res<()> {
    for (file, _) in rows(db)? {
        let path = Path::new(&file.path);
        if paths.is_some_and(|ps| !ps.iter().any(|p| path.starts_with(p))) {
            continue;
        }
        let _guard = h.writes.lock().unwrap();
        let tx = db.unchecked_transaction()?;
        if let Ok(mut f) = store::get(&tx, file.id) {
            if store::checked(&f).is_ok() {
                store::record(&tx, path, "", "", "")?;
            } else if !f.missing {
                f.missing = true;
                reset_text(&tx, &mut f)?;
                tx.execute("UPDATE files SET hash='',done=1 WHERE id=?", [f.id])?;
            }
        }
        tx.commit()?;
    }
    Ok(())
}
fn index(h: &Hub, db: &Connection, id: i64) -> Res<()> {
    let settings = h.settings(db)?;
    let f = store::get(db, id)?;
    let path = store::checked(&f)?;
    let signature = store::stamp(&fs::metadata(&path)?)?;
    let mut hash: String = db.query_row("SELECT hash FROM files WHERE id=?", [id], |r| r.get(0))?;
    if hash.is_empty() && !f.sensitive {
        hash = store::hash(&path)?;
    }
    let mut blocked = false;
    let text = if settings.content && !f.sensitive {
        match analysis::extract(&path, settings.ocr) {
            Ok(s) => s,
            Err(e) => {
                blocked = e.contains("敏感");
                String::new()
            }
        }
    } else {
        String::new()
    };
    let (summary, labels) = if settings.ai && !blocked && !f.sensitive && !text.is_empty() {
        analysis::analyze(&f.name, &text)
    } else {
        Default::default()
    };
    let _guard = h.writes.lock().unwrap();
    let tx = db.unchecked_transaction()?;
    let current = h.settings(&tx)?;
    // Recheck consent and file identity after expensive extraction outside the lock.
    if (settings.content, settings.ai, settings.ocr) != (current.content, current.ai, current.ocr) {
        return Ok(());
    }
    let mut fresh = store::get(&tx, id)?;
    if fresh.missing || fresh.path != f.path || signature != store::stamp(&fs::metadata(&path)?)? {
        return Ok(());
    }
    store::clear(&tx, id)?;
    fresh.indexed = !text.is_empty();
    fresh.sensitive |= blocked;
    fresh.summary = summary;
    if fresh.indexed {
        tx.execute(
            "INSERT INTO contents(rowid,body) VALUES(?,?)",
            params![id, text.nfkc().collect::<String>().to_lowercase()],
        )?;
    }
    store::save(&tx, &fresh)?;
    tx.execute(
        "UPDATE files SET hash=?,labels=?,excerpt=?,done=1 WHERE id=?",
        params![
            hash,
            serde_json::to_string(&labels)?,
            text.chars().take(1200).collect::<String>(),
            id
        ],
    )?;
    tx.commit()?;
    Ok(())
}

struct Observation {
    _watcher: Box<dyn Watcher>,
    polling: bool,
}
fn observe(h: &Hub, settings: &Settings) -> Res<Observation> {
    let handler = || {
        let sender = h.sender.clone();
        let dir = h.db.parent().unwrap().to_owned();
        let roots: Vec<PathBuf> = settings
            .folders
            .iter()
            .map(|d| PathBuf::from(&d.path))
            .collect();
        move |event: notify::Result<notify::Event>| {
            if let Ok(event) = event {
                if matches!(event.kind, notify::EventKind::Access(_)) {
                    return;
                }
                let paths: Vec<_> = event
                    .paths
                    .into_iter()
                    .filter(|p| !p.starts_with(&dir) && roots.iter().any(|root| !skipped(p, root)))
                    .collect();
                if !paths.is_empty() {
                    let _ = sender.send(Job::Changed(paths));
                }
            }
        }
    };
    let start = |mut watcher: Box<dyn Watcher>, polling| -> Res<Observation> {
        let mut count = 0;
        for folder in &settings.folders {
            if Path::new(&folder.path).is_dir() {
                watcher.watch(Path::new(&folder.path), RecursiveMode::Recursive)?;
                count += 1;
            }
        }
        if count == 0 {
            return Err("暂无可访问的目录".into());
        }
        Ok(Observation {
            _watcher: watcher,
            polling,
        })
    };
    let config = notify::Config::default().with_follow_symlinks(false);
    if let Ok(watcher) = notify::RecommendedWatcher::new(handler(), config) {
        if let Ok(native) = start(Box::new(watcher), false) {
            return Ok(native);
        }
    }
    // Sandboxed systems and some mounted volumes may not expose a native event stream.
    let polling = config.with_poll_interval(Duration::from_secs(if cfg!(test) { 1 } else { 30 }));
    start(
        Box::new(notify::PollWatcher::new(handler(), polling)?),
        true,
    )
}
fn batch(
    h: &Hub,
    db: &Connection,
    app: &AppHandle,
    jobs: Vec<Job>,
    watcher: &mut Option<Observation>,
    rx: &mpsc::Receiver<Job>,
) -> Res<String> {
    let mut refresh = false;
    let mut paths = HashSet::new();
    let mut missed = 0;
    let settings = h.settings(db)?;
    for job in jobs {
        match job {
            Job::Generated(path, source) => {
                let _guard = h.writes.lock().unwrap();
                if let Ok(path) = store::safe_path(Path::new(&path)) {
                    let tx = db.unchecked_transaction()?;
                    let (mut f, _) = store::record(&tx, &path, &source, "", "")?;
                    f.source = source;
                    store::save(&tx, &f)?;
                    tx.execute("UPDATE files SET origin='' WHERE id=?", [f.id])?;
                    tx.commit()?;
                }
            }
            Job::Refresh => refresh = true,
            Job::Changed(batch) => paths.extend(batch),
            Job::Index => (),
        }
    }
    if sync_inbox(h, db, refresh).is_err() {
        missed += 1;
    }
    if refresh {
        *watcher = if settings.folders.is_empty() {
            None
        } else {
            observe(h, &settings).ok()
        };
        for folder in &settings.folders {
            let base = Path::new(&folder.path);
            if base.is_dir() {
                missed += discover(h, db, folder, base).unwrap_or(1);
            } else {
                missed += 1;
            }
        }
        reconcile(h, db, None)?;
    } else if !paths.is_empty() {
        paths.retain(|p| {
            settings
                .folders
                .iter()
                .any(|d| !skipped(p, Path::new(&d.path)))
        });
        for path in &paths {
            if let Some(folder) = settings
                .folders
                .iter()
                .filter(|d| path.starts_with(&d.path))
                .max_by_key(|d| d.path.len())
            {
                missed += discover(h, db, folder, path).unwrap_or(1);
            }
        }
        if !paths.is_empty() {
            reconcile(h, db, Some(&paths))?;
        }
    }
    let mut q = db.prepare("SELECT id FROM files WHERE done=0 ORDER BY id DESC")?;
    let ids = q
        .query_map([], |r| r.get::<_, i64>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    if !ids.is_empty() {
        changed(app);
    }
    let mut last = std::time::Instant::now();
    for id in ids {
        if index(h, db, id).is_err() {
            missed += 1;
        }
        // A new screenshot or a settings change should not wait for the entire OCR queue.
        if let Ok(job) = rx.try_recv() {
            h.send(job)?;
            break;
        }
        if last.elapsed() > Duration::from_secs(2) {
            changed(app);
            last = std::time::Instant::now();
        }
    }
    Ok(if !settings.folders.is_empty() && watcher.is_none() {
        "目录监听未启动，请检查权限后刷新".into()
    } else if missed > 0 {
        format!("有 {missed} 项未能读取，请检查位置及权限")
    } else if watcher.as_ref().is_some_and(|w| w.polling) {
        "已使用定时扫描，每 30 秒检查一次".into()
    } else {
        String::new()
    })
}
pub fn run(h: Hub, app: AppHandle, rx: mpsc::Receiver<Job>) {
    let mut watcher = None;
    while let Some(first) = inbox::next_job(&h, &rx) {
        if matches!(first, Job::Changed(_)) {
            std::thread::sleep(Duration::from_millis(350));
        }
        let jobs = std::iter::once(first).chain(rx.try_iter()).collect();
        *h.status.lock().unwrap() = (true, String::new());
        changed(&app);
        let result = h
            .connect()
            .and_then(|db| batch(&h, &db, &app, jobs, &mut watcher, &rx));
        *h.status.lock().unwrap() = (false, result.unwrap_or_else(|e| e.to_string()));
        changed(&app);
    }
}

#[cfg(test)]
mod tests;
