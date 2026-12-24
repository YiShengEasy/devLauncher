mod analysis;
mod drag;
pub(crate) mod island;
mod preview;
mod projects;
mod query;
mod search;
mod store;
mod worker;

pub use preview::Preview;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};
use store::File;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Default, Serialize, Deserialize, Clone, PartialEq)]
struct Folder {
    path: String,
    source: String,
    project: String,
}
#[derive(Default, Serialize, Deserialize, Clone)]
struct Collection {
    name: String,
    filter: String,
}
#[derive(Default, Serialize, Deserialize, Clone)]
pub struct Settings {
    root: String,
    folders: Vec<Folder>,
    collections: Vec<Collection>,
    content: bool,
    ai: bool,
    ocr: bool,
}
#[derive(Serialize)]
pub struct State {
    settings: Settings,
    projects: Vec<String>,
    busy: bool,
    message: String,
}
#[derive(Serialize, Default)]
pub struct Imported {
    ids: Vec<i64>,
    errors: Vec<String>,
    undo: String,
    message: String,
}

#[derive(Clone)]
struct Hub {
    db: PathBuf,
    root: PathBuf,
    inbox: Option<Arc<worker::Inbox>>,
    sender: mpsc::Sender<Job>,
    status: Arc<Mutex<(bool, String)>>,
    undos: Arc<Mutex<std::collections::VecDeque<(String, Vec<store::Undo>)>>>,
    writes: Arc<Mutex<()>>,
}
enum Job {
    Refresh,
    Index,
    Generated(String, String),
    Changed(Vec<PathBuf>),
}
impl Hub {
    fn connect(&self) -> Res<Connection> {
        let db = Connection::open(&self.db)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch("PRAGMA secure_delete=ON; PRAGMA synchronous=NORMAL;")?;
        Ok(db)
    }
    fn settings(&self, db: &Connection) -> Res<Settings> {
        store::settings(db, &self.root)
    }
    fn send(&self, job: Job) -> Res<()> {
        self.sender.send(job).map_err(|_| "索引服务未启动")?;
        Ok(())
    }
    fn create(dir: PathBuf, root: PathBuf) -> Res<(Self, mpsc::Receiver<Job>)> {
        fs::create_dir_all(&dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
        }
        let (sender, rx) = mpsc::channel();
        let hub = Self {
            db: dir.join("index.sqlite"),
            root,
            inbox: None,
            sender,
            status: Default::default(),
            undos: Default::default(),
            writes: Default::default(),
        };
        store::init(&hub.connect()?)?;
        Ok((hub, rx))
    }
}
pub fn setup(app: &AppHandle) {
    let start = || -> Res<()> {
        let (mut hub, rx) = Hub::create(
            app.path().app_local_data_dir()?.join("filehub"),
            app.path().document_dir()?.join("DevLauncher"),
        )?;
        if cfg!(any(target_os = "macos", windows)) {
            if let Ok(home) = app.path().home_dir() {
                hub.inbox = Some(Arc::new(worker::Inbox::new(
                    home.join("Downloads").join("DevLauncher 收件夹"),
                )));
            }
        }
        let handle = app.clone();
        app.manage(hub.clone());
        hub.send(Job::Refresh)?;
        std::thread::Builder::new()
            .name("filehub-index".into())
            .spawn(move || worker::run(hub, handle, rx))?;
        Ok(())
    };
    if let Err(e) = start() {
        eprintln!("文件库初始化失败 {e}");
    }
}
pub fn generated(app: &AppHandle, path: &str, source: &str) {
    if let Some(h) = app.try_state::<Hub>() {
        let _ = h.send(Job::Generated(path.into(), source.into()));
    }
}
fn changed(app: &AppHandle) {
    let _ = app.emit_to("filehub", "hub-changed", ());
    let _ = app.emit_to("island", "hub-changed", ());
}
async fn run<T: Send + 'static>(
    window: &WebviewWindow,
    labels: &[&str],
    work: impl FnOnce(Hub, Connection) -> Res<T> + Send + 'static,
) -> Result<T, String> {
    if !labels.contains(&window.label()) {
        return Err("此窗口无权访问文件库".into());
    }
    let h = window
        .try_state::<Hub>()
        .ok_or("文件库未就绪")?
        .inner()
        .clone();
    tauri::async_runtime::spawn_blocking(move || {
        let db = h.connect()?;
        work(h, db)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}
pub(crate) fn show(app: &AppHandle, section: Option<String>) -> Result<(), String> {
    let section = section.unwrap_or_default();
    let win = if let Some(w) = app.get_webview_window("filehub") {
        if !section.is_empty() {
            w.emit_to("filehub", "hub-view", section)
                .map_err(|e| e.to_string())?;
        }
        w
    } else {
        let param: String = tauri::Url::parse("https://localhost/")
            .unwrap()
            .query_pairs_mut()
            .append_pair("section", &section)
            .finish()
            .query()
            .unwrap_or_default()
            .into();
        tauri::WebviewWindowBuilder::new(
            app,
            "filehub",
            tauri::WebviewUrl::App(format!("index.html?view=filehub&{param}").into()),
        )
        .title("文件库")
        .inner_size(1060., 698.)
        .min_inner_size(760., 500.)
        .center()
        .decorations(false)
        .transparent(true)
        .build()
        .map_err(|e| e.to_string())?
    };
    win.show()
        .and_then(|_| win.unminimize())
        .and_then(|_| win.set_focus())
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn show_filehub_window(app: AppHandle, view: Option<String>) -> Result<(), String> {
    show(&app, view)
}
#[tauri::command]
pub async fn toggle_filehub_window(app: AppHandle) -> Result<(), String> {
    show(&app, None)
}

#[tauri::command]
pub async fn hub_state(window: WebviewWindow) -> Result<State, String> {
    let mut state = run(&window, &["filehub", "island"], |h, db| {
        let settings = h.settings(&db)?;
        let (busy, message) = h.status.lock().unwrap().clone();
        Ok(State {
            projects: projects::names(&db, &settings)?,
            settings,
            busy,
            message,
        })
    })
    .await?;
    if let Ok(desktop) = crate::operations::operations_load(window.app_handle().clone()).await {
        state
            .projects
            .splice(..0, desktop.projects.into_iter().map(|p| p.name));
    }
    let mut seen = std::collections::HashSet::new();
    state.projects.retain_mut(|name| {
        *name = name.trim().to_owned();
        !name.is_empty() && seen.insert(name.clone())
    });
    Ok(state)
}
#[tauri::command]
pub async fn hub_search(
    window: WebviewWindow,
    query: String,
    recent: Option<bool>,
) -> Result<Vec<File>, String> {
    let quick = window.label() == "search";
    run(&window, &["filehub", "search"], move |h, db| {
        // An upload can finish just before the user opens the launcher.
        if worker::sync_inbox(&h, &db, false).unwrap_or(false) {
            let _ = h.send(Job::Index);
        }
        if quick && recent == Some(true) {
            search::recent(&db, &query)
        } else {
            search::find(&db, &query, quick)
        }
    })
    .await
}
#[tauri::command]
pub async fn hub_settings(window: WebviewWindow, settings: Settings) -> Result<(), String> {
    run(&window, &["filehub"], move |h, db| {
        worker::configure(&h, &db, settings)
    })
    .await?;
    changed(window.app_handle());
    Ok(())
}
#[tauri::command]
pub async fn hub_scan(window: WebviewWindow) -> Result<(), String> {
    run(&window, &["filehub"], |h, _| h.send(Job::Refresh)).await
}
#[tauri::command]
pub async fn hub_update(window: WebviewWindow, id: i64, patch: store::Patch) -> Result<(), String> {
    let from_island = window.label() == "island";
    let from_search = window.label() == "search";
    run(&window, &["filehub", "island", "search"], move |h, db| {
        let _lock = h.writes.lock().unwrap();
        if from_island || from_search {
            if !patch.favorite_only() {
                return Err("Only favorite updates are allowed".into());
            }
            if from_island {
                island::check(&store::get(&db, id)?)?;
            }
        }
        store::update(&db, id, patch)
    })
    .await?;
    changed(window.app_handle());
    Ok(())
}
#[cfg(test)]
fn import_many(
    h: &Hub,
    db: &Connection,
    paths: Vec<String>,
    mode: &str,
    project: &str,
) -> Res<Imported> {
    import_many_from(
        h,
        db,
        paths,
        mode,
        project,
        store::ImportSource::Manual(&[]),
    )
}

fn import_many_from(
    h: &Hub,
    db: &Connection,
    paths: Vec<String>,
    mode: &str,
    project: &str,
    source: store::ImportSource<'_>,
) -> Res<Imported> {
    let _lock = h.writes.lock().unwrap();
    let settings = h.settings(db)?;
    let mut out = Imported::default();
    let mut steps = vec![];
    let mut detected = Vec::new();
    let mut references = 0;
    for path in paths {
        match store::import_from(db, &settings, Path::new(&path), mode, project, source) {
            Ok(step) => {
                if !out.ids.contains(&step.id()) {
                    out.ids.push(step.id());
                    references += usize::from(step.referenced());
                }
                if matches!(source, store::ImportSource::Manual(roots) if !roots.is_empty())
                    && !step.project().is_empty()
                    && !detected.contains(&step.project().to_owned())
                {
                    detected.push(step.project().to_owned());
                }
                steps.push(step);
            }
            Err(e) => out.errors.push(format!(
                "{} · {e}",
                Path::new(&path)
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
            )),
        }
    }
    if !steps.is_empty() {
        if source != store::ImportSource::ClipboardImage {
            out.undo = format!("{:032x}", rand::random::<u128>());
            let mut undos = h.undos.lock().unwrap();
            if undos.len() >= 16 {
                undos.pop_front();
            }
            undos.push_back((out.undo.clone(), steps));
        }
        let label = match mode {
            "favorite" => "已收藏",
            "temporary" => "已暂存",
            _ => "已归档",
        };
        out.message = format!("{label} {} 个文件", out.ids.len());
        if mode == "reference" {
            let copies = out.ids.len() - references;
            out.message = match (references, copies) {
                (0, n) => format!("已归档 {n} 个副本"),
                (n, 0) => format!("已引用 {n} 个文件"),
                (n, m) => format!("已引用 {n} 个文件 · 归档 {m} 个副本"),
            };
        }
        if !detected.is_empty() {
            out.message.push_str(&format!(" · {}", detected.join("、")));
        }
        h.send(Job::Index)?;
    }
    Ok(out)
}

fn import_clipboard(
    h: &Hub,
    db: &Connection,
    entry: crate::types::ClipboardEntry,
) -> Res<Imported> {
    use crate::types::ClipboardEntry;
    use store::ImportSource;
    match entry {
        ClipboardEntry::Files { paths, .. } => {
            import_many_from(h, db, paths, "archive", "", ImportSource::ClipboardFile)
        }
        ClipboardEntry::Text { content, .. } => {
            let paths: Vec<_> = content
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .map(str::to_owned)
                .collect();
            if paths.is_empty() || paths.iter().any(|p| !Path::new(p).is_absolute()) {
                return Err("请选择完整的本地文件路径".into());
            }
            import_many_from(h, db, paths, "archive", "", ImportSource::ClipboardFile)
        }
        ClipboardEntry::Image { data, .. } => {
            use base64::{engine::general_purpose::STANDARD, Engine};
            let bytes = STANDARD.decode(data).map_err(|_| "剪贴板图片已损坏")?;
            if image::guess_format(&bytes).ok() != Some(image::ImageFormat::Jpeg) {
                return Err("剪贴板图片格式无效".into());
            }
            let dir = tempfile::tempdir()?;
            let file = dir.path().join(format!(
                "剪贴板-{}.jpg",
                chrono::Local::now().format("%Y%m%d-%H%M%S")
            ));
            fs::write(&file, bytes)?;
            import_many_from(
                h,
                db,
                vec![store::display(&file)?],
                "archive",
                "",
                ImportSource::ClipboardImage,
            )
        }
    }
}

fn stage_screenshot(h: &Hub, db: &Connection, data: &str) -> Res<()> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::io::Write;
    let bytes = STANDARD.decode(data).map_err(|_| "截图数据无效")?;
    let image =
        image::ImageReader::with_format(std::io::Cursor::new(&bytes), image::ImageFormat::Png);
    image.into_dimensions().map_err(|_| "截图格式无效")?;
    let _guard = h.writes.lock().unwrap();
    let dir = PathBuf::from(h.settings(db)?.root).join("Temporary");
    fs::create_dir_all(&dir)?;
    if !fs::symlink_metadata(&dir)?.is_dir() {
        return Err("暂存目录不可用".into());
    }
    let mut png = tempfile::Builder::new()
        .prefix(&format!(
            "截图-{}-",
            chrono::Local::now().format("%Y%m%d-%H%M%S")
        ))
        .suffix(".png")
        .tempfile_in(dir.canonicalize()?)?;
    png.write_all(&bytes)?;
    png.as_file().sync_all()?;
    let tx = db.unchecked_transaction()?;
    let (mut file, _) = store::record(&tx, png.path(), "截图", "", "")?;
    file.temporary = true;
    store::save(&tx, &file)?;
    // Keep the PNG only if its library record can be committed.
    let (_, path) = png.keep()?;
    if let Err(error) = tx.commit() {
        let _ = fs::remove_file(path);
        return Err(error.into());
    }
    let _ = h.send(Job::Index);
    Ok(())
}

#[tauri::command]
pub async fn hub_stage_screenshot(window: WebviewWindow, data: String) -> Result<(), String> {
    run(&window, &["screenshot"], move |h, db| {
        stage_screenshot(&h, &db, &data)
    })
    .await?;
    changed(window.app_handle());
    Ok(())
}

#[tauri::command]
pub async fn hub_import_clipboard(window: WebviewWindow, id: String) -> Result<Imported, String> {
    let clipboard = window.clone();
    let out = run(&window, &["clipboard"], move |h, db| {
        let entry = crate::builtins::clipboard::find_entry(&clipboard, &id)?;
        import_clipboard(&h, &db, entry)
    })
    .await?;
    if !out.ids.is_empty() {
        changed(window.app_handle());
    }
    Ok(out)
}
#[tauri::command]
pub async fn hub_import(
    window: WebviewWindow,
    paths: Vec<String>,
    mode: String,
    project: String,
) -> Result<Imported, String> {
    let auto = window.label() == "island" && project.trim().is_empty() && mode != "project";
    let mut folders = Vec::new();
    if auto {
        if let Ok(desktop) = crate::operations::operations_load(window.app_handle().clone()).await {
            folders.extend(desktop.projects.into_iter().map(|p| Folder {
                path: p.local_directory,
                project: p.name,
                ..Folder::default()
            }));
        }
    }
    let out = run(&window, &["filehub", "island"], move |h, db| {
        if auto {
            folders.extend(h.settings(&db)?.folders);
        }
        let roots = projects::roots(&folders);
        import_many_from(
            &h,
            &db,
            paths,
            &mode,
            project.trim(),
            store::ImportSource::Manual(&roots),
        )
    })
    .await?;
    changed(window.app_handle());
    Ok(out)
}
#[tauri::command]
pub async fn hub_undo(window: WebviewWindow, token: String) -> Result<(), String> {
    let result = run(
        &window,
        &["filehub", "island", "clipboard"],
        move |h, db| {
            let _lock = h.writes.lock().unwrap();
            let mut undos = h.undos.lock().unwrap();
            let i = undos
                .iter()
                .position(|(t, _)| t == &token)
                .ok_or("撤销已过期")?;
            let (_, steps) = undos.remove(i).unwrap();
            let errors: Vec<_> = steps
                .iter()
                .rev()
                .filter_map(|s| store::undo(&db, s).err().map(|e| e.to_string()))
                .collect();
            if !errors.is_empty() {
                return Err(errors.join("、").into());
            }
            Ok(())
        },
    )
    .await;
    changed(window.app_handle());
    result
}

fn native_action(window: &WebviewWindow, action: &str, paths: Vec<String>) -> Res<()> {
    let path = &paths[0];
    match action {
        "copy" => drag::copy(paths)?,
        "drag" => drag::start(window, paths)?,
        "path" => arboard::Clipboard::new()?.set_text(paths.join("\n"))?,
        "open" => {
            match Path::new(path)
                .extension()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase()
                .as_str()
            {
                "command" | "exe" | "bat" | "cmd" | "app" | "sh" | "desktop" | "lnk" | "ps1"
                | "vbs" | "scpt" | "url" | "workflow" | "js" | "jar" | "msi" | "pkg" => {
                    return Err("可执行文件请在文件管理器中检查后打开".into())
                }
                _ => (),
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if fs::metadata(path)?.permissions().mode() & 0o111 != 0 {
                    return Err("可执行文件请在文件管理器中检查后打开".into());
                }
            }
            open::that(path)?;
        }
        #[cfg(target_os = "macos")]
        "preview" => {
            let mut child = std::process::Command::new("/usr/bin/qlmanage")
                .arg("-p")
                .args(paths)
                .stdout(std::process::Stdio::null())
                .spawn()?;
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
        #[cfg(target_os = "macos")]
        "reveal" => {
            if !std::process::Command::new("/usr/bin/open")
                .arg("-R")
                .arg(path)
                .status()?
                .success()
            {
                return Err("无法在 Finder 中定位".into());
            }
        }
        #[cfg(not(target_os = "macos"))]
        "reveal" => open::that(Path::new(path).parent().ok_or("位置无效")?)?,
        _ => return Err("当前平台不支持此操作".into()),
    }
    Ok(())
}
#[tauri::command]
pub async fn hub_action(
    window: WebviewWindow,
    ids: Vec<i64>,
    action: String,
) -> Result<(), String> {
    if ids.is_empty() {
        return Err("请先选择文件".into());
    }
    if window.label() == "search"
        && !matches!(
            action.as_str(),
            "open" | "copy" | "path" | "preview" | "reveal" | "drag"
        )
    {
        return Err("此操作需要在文件库执行".into());
    }
    let from_island = window.label() == "island";
    if from_island && (ids.len() != 1 || !matches!(action.as_str(), "copy" | "preview" | "drag")) {
        return Err("Unsupported island action".into());
    }
    let owner = window.clone();
    let result = run(&window, &["filehub", "search", "island"], move |h, db| {
        if action == "forget" || action == "analyze" {
            let _lock = h.writes.lock().unwrap();
            let tx = db.unchecked_transaction()?;
            for id in ids {
                if action == "forget" {
                    store::forget(&tx, id, true)?;
                } else {
                    let f = store::get(&tx, id)?;
                    if !h.settings(&tx)?.content || f.sensitive {
                        return Err("请开启内容索引并选择非敏感文件".into());
                    }
                    tx.execute("UPDATE files SET done=0 WHERE id=?", [id])?;
                }
            }
            tx.commit()?;
            return h.send(Job::Index);
        }
        let mut paths = vec![];
        for &id in &ids {
            let file = store::get(&db, id)?;
            if from_island {
                island::check(&file)?;
            }
            paths.push(store::display(&store::checked(&file)?)?);
        }
        native_action(&owner, &action, paths)?;
        let _lock = h.writes.lock().unwrap();
        let tx = db.unchecked_transaction()?;
        for id in ids {
            let mut f = store::get(&tx, id)?;
            f.used = now();
            f.uses += 1;
            store::save(&tx, &f)?;
        }
        tx.commit()?;
        Ok(())
    })
    .await;
    changed(window.app_handle());
    result
}

#[tauri::command]
pub async fn hub_thumbnail(window: WebviewWindow, id: i64) -> Result<String, String> {
    // A grid can request dozens of thumbnails at once. Leave a separate slot
    // for the selected file so that it does not wait behind the whole grid.
    static GRID: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let _permit = GRID.acquire().await.map_err(|e| e.to_string())?;
    let from_island = window.label() == "island";
    run(&window, &["filehub", "island"], move |h, db| {
        if from_island {
            island::check(&store::get(&db, id)?)?;
        }
        Ok(preview::load(&h, &db, id, preview::Size::Grid)?.image)
    })
    .await
}

#[tauri::command]
pub async fn hub_preview(window: WebviewWindow, id: i64) -> Result<Preview, String> {
    static DETAIL: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _permit = DETAIL.acquire().await.map_err(|e| e.to_string())?;
    run(&window, &["filehub"], move |h, db| {
        preview::load(&h, &db, id, preview::Size::Detail)
    })
    .await
}

pub(crate) async fn action_file(
    window: &WebviewWindow,
    id: i64,
) -> Result<std::path::PathBuf, String> {
    action_files(window, vec![id])
        .await?
        .pop()
        .ok_or_else(|| "Missing file".into())
}

pub(crate) async fn action_files(
    window: &WebviewWindow,
    ids: Vec<i64>,
) -> Result<Vec<PathBuf>, String> {
    let from_island = window.label() == "island";
    if ids.is_empty() || ids.len() > 100 || (ids.len() > 1 && window.label() != "filehub") {
        return Err("Invalid file selection".into());
    }
    run(window, &["search", "filehub", "island"], move |_, db| {
        let mut seen = std::collections::HashSet::new();
        ids.into_iter()
            .map(|id| {
                if !seen.insert(id) {
                    return Err("Duplicate file".into());
                }
                let file = store::get(&db, id)?;
                if file.sensitive || file.missing {
                    return Err("File unavailable for this action".into());
                }
                if from_island {
                    island::check(&file)?;
                }
                store::checked(&file)
            })
            .collect()
    })
    .await
}

pub(crate) use action_file as phone_file;
