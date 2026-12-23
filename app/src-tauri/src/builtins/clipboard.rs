use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use image::RgbaImage;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize};

use crate::types::{generate_id, ClipboardEntry};
use crate::utils::image::encode_image_jpeg;
use crate::window_pinning;

#[cfg(target_os = "macos")]
mod preview;

// -----------------------------------------------
// Favorites persistence helpers
// -----------------------------------------------

pub(crate) fn favorites_path(app: &tauri::AppHandle) -> PathBuf {
    let data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."));
    data_dir.join("clipboard_favorites.json")
}

pub(crate) fn favorites_images_dir(app: &tauri::AppHandle) -> PathBuf {
    let data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."));
    data_dir.join("clipboard_images")
}

// A note belongs to the saved item, never to the clipboard payload.
#[derive(Clone, serde::Serialize)]
pub struct ClipboardFavorite {
    #[serde(flatten)]
    entry: ClipboardEntry,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    #[serde(skip)]
    image_file: Option<String>,
    #[serde(skip)]
    preview: Arc<std::sync::OnceLock<String>>,
}

// The index references images by filename. Updating a note must not rewrite JPEGs.
fn save_favorites(path: &Path, favorites: &[ClipboardFavorite]) -> Result<(), String> {
    let records: Vec<_> = favorites
        .iter()
        .map(|favorite| {
            let mut record = match &favorite.entry {
                ClipboardEntry::Image {
                    id, width, height, ..
                } => serde_json::json!({
                    "kind": "image", "id": id, "file": favorite.image_file,
                    "width": width, "height": height,
                }),
                entry => serde_json::json!(entry),
            };
            if let Some(note) = &favorite.note {
                record["note"] = serde_json::json!(note);
            }
            record
        })
        .collect();
    let json = serde_json::to_vec_pretty(&records).map_err(|e| e.to_string())?;
    crate::config::atomic_write(path, &json)
}

fn load_favorites(path: &Path, img_dir: &Path) -> Result<Vec<ClipboardFavorite>, String> {
    if !path.exists() {
        return Ok(vec![]);
    }
    let content = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let values: Vec<serde_json::Value> =
        serde_json::from_str(&content).map_err(|e| e.to_string())?;
    Ok(values
        .into_iter()
        .filter_map(|mut record| {
            let note = record["note"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let image_file = if record["kind"] == "image" {
                let file = record["file"].as_str()?.to_owned();
                if Path::new(&file).file_name()?.to_str()? != file {
                    return None;
                }
                let data = BASE64.encode(fs::read(img_dir.join(&file)).ok()?);
                record["data"] = data.into();
                Some(file)
            } else {
                None
            };
            Some(ClipboardFavorite {
                entry: serde_json::from_value(record).ok()?,
                note,
                image_file,
                preview: Default::default(),
            })
        })
        .collect())
}

fn update_note(
    path: &Path,
    favorites: &mut [ClipboardFavorite],
    id: &str,
    note: &str,
) -> Result<(), String> {
    let note = note.trim();
    if note.chars().count() > 200 {
        return Err("备注最多 200 个字符".into());
    }
    let index = favorites
        .iter()
        .position(|f| f.entry.id() == id)
        .ok_or("收藏已移除，请刷新后重试")?;
    let next = (!note.is_empty()).then(|| note.to_owned());
    let previous = std::mem::replace(&mut favorites[index].note, next);
    if let Err(error) = save_favorites(path, favorites) {
        favorites[index].note = previous;
        return Err(error);
    }
    Ok(())
}

// -----------------------------------------------
// State
// -----------------------------------------------

#[derive(Default)]
struct History {
    entries: Vec<ClipboardEntry>,
    previews: std::collections::HashMap<String, String>,
}

impl History {
    fn prune(&mut self) {
        self.previews
            .retain(|id, _| self.entries.iter().any(|item| item.id() == id));
    }

    fn list(&self, previews: bool) -> Vec<ClipboardEntry> {
        self.entries
            .iter()
            .map(|entry| {
                if let ClipboardEntry::Image {
                    id, width, height, ..
                } = entry
                {
                    if let Some(data) = self.previews.get(id).filter(|_| previews) {
                        return ClipboardEntry::Image {
                            id: id.clone(),
                            data: data.clone(),
                            width: *width,
                            height: *height,
                        };
                    }
                }
                entry.clone()
            })
            .collect()
    }
}

// Called once on the clipboard worker, outside the history lock.
fn thumbnail(rgba: &RgbaImage) -> Option<String> {
    let edge = rgba.width().max(rgba.height());
    if edge <= 384 {
        return None;
    }
    let scale = |n: u32| (n as u64 * 384 / edge as u64).max(1) as u32;
    let (w, h) = (scale(rgba.width()), scale(rgba.height()));
    // Direct nearest sampling avoids a source-width RGBA32F scratch image.
    let center =
        |n: u32, src: u32, dst: u32| ((2 * n as u64 + 1) * src as u64 / (2 * dst as u64)) as u32;
    let small = RgbaImage::from_fn(w, h, |x, y| {
        *rgba.get_pixel(center(x, rgba.width(), w), center(y, rgba.height(), h))
    });
    encode_image_jpeg(&small, 384, 75).ok().map(|v| v.0)
}

pub struct ClipboardState {
    history: Arc<Mutex<History>>,
    pub suppressed_text: Arc<Mutex<Option<String>>>,
    pub suppressed_image_fp: Arc<Mutex<Option<Vec<u8>>>>,
}

pub struct ClipboardFavoritesState {
    favorites: Mutex<Vec<ClipboardFavorite>>,
}

pub(crate) fn find_entry(
    window: &tauri::WebviewWindow,
    id: &str,
) -> Result<ClipboardEntry, String> {
    if window.label() != "clipboard" {
        return Err("请从剪贴板窗口操作".into());
    }
    lookup_entry(window, id)
}

fn lookup_entry(window: &tauri::WebviewWindow, id: &str) -> Result<ClipboardEntry, String> {
    let history = window.state::<ClipboardState>();
    let current = history
        .history
        .lock()
        .unwrap()
        .entries
        .iter()
        .find(|entry| entry.id() == id)
        .cloned();
    current
        .or_else(|| {
            window
                .state::<ClipboardFavoritesState>()
                .favorites
                .lock()
                .unwrap()
                .iter()
                .find(|f| f.entry.id() == id)
                .map(|f| f.entry.clone())
        })
        .ok_or_else(|| "剪贴板记录已过期，请重新复制".into())
}

#[tauri::command]
pub async fn island_drag_clipboard_files(
    window: tauri::WebviewWindow,
    id: String,
) -> Result<(), String> {
    if window.label() != "island" || !window.is_visible().unwrap_or(false) {
        return Err("Island unavailable".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        // Resolve the original entry, including favorites no longer in history.
        // Never use paths supplied by the webview as the source of a drag.
        let ClipboardEntry::Files { paths, .. } = lookup_entry(&window, &id)? else {
            return Err("请选择文件记录".into());
        };
        crate::filehub::island::drag_clipboard_files(&window, paths)
    })
    .await
    .map_err(|_| "无法拖出剪贴板文件".to_string())?
}

#[tauri::command]
pub async fn copy_clipboard_files(window: tauri::WebviewWindow, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ClipboardEntry::Files { paths, .. } = find_entry(&window, &id)? else {
            return Err("请选择文件记录".into());
        };
        copy_files(&paths)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn copy_files(paths: &[String]) -> Result<(), String> {
    if paths.is_empty() || paths.iter().any(|p| !std::path::Path::new(p).exists()) {
        return Err("文件已移动或无法访问，请检查原路径".into());
    }
    arboard::Clipboard::new()
        .and_then(|mut cb| cb.set().file_list(paths))
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
pub struct ClipboardMatch {
    id: String,
    title: String,
    kind: &'static str,
    favorite: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
}

fn search_entries(
    history: &[ClipboardEntry],
    favorites: &[ClipboardFavorite],
    query: &str,
    favorites_only: bool,
) -> Vec<ClipboardMatch> {
    use std::collections::{HashMap, HashSet};
    let saved: HashMap<_, _> = favorites
        .iter()
        .map(|f| (f.entry.id(), f.note.as_deref()))
        .collect();
    let mut seen = HashSet::new();
    let query = query.to_lowercase();
    let terms: Vec<_> = query.split_whitespace().collect();
    let history = if favorites_only { &[][..] } else { history };
    history
        .iter()
        .chain(favorites.iter().map(|f| &f.entry))
        .filter_map(|entry| {
            let id = entry.id();
            if id.is_empty() || !seen.insert(id) {
                return None;
            }
            let note = saved.get(id).copied().flatten();
            let note_lower = note.unwrap_or_default().to_lowercase();
            let (kind, preview) = match entry {
                ClipboardEntry::Text { content, .. } => {
                    if !terms.is_empty() {
                        let lower = content.to_lowercase();
                        if !terms.iter().all(|t| {
                            matches!(*t, "文本" | "text")
                                || lower.contains(t)
                                || note_lower.contains(t)
                        }) {
                            return None;
                        }
                    }
                    ("文本", content.trim().chars().take(80).collect::<String>())
                }
                ClipboardEntry::Image { width, height, .. } => {
                    let size = format!("{width} × {height}");
                    if !terms.iter().all(|t| {
                        matches!(*t, "图片" | "image") || size.contains(t) || note_lower.contains(t)
                    }) {
                        return None;
                    }
                    ("图片", format!("图片 {size}"))
                }
                ClipboardEntry::Files { paths, .. } => {
                    let path = paths.iter().find(|p| {
                        if terms.is_empty() {
                            return true;
                        }
                        let lower = p.to_lowercase();
                        terms.iter().all(|t| {
                            matches!(*t, "文件" | "file")
                                || lower.contains(t)
                                || note_lower.contains(t)
                        })
                    })?;
                    let file = path
                        .rsplit(['/', '\\'])
                        .next()?
                        .chars()
                        .take(80)
                        .collect::<String>();
                    (
                        "文件",
                        if paths.len() > 1 {
                            format!("{file} 等 {} 项", paths.len())
                        } else {
                            file
                        },
                    )
                }
            };
            Some(ClipboardMatch {
                id: id.to_owned(),
                title: preview.split_whitespace().collect::<Vec<_>>().join(" "),
                kind,
                favorite: saved.contains_key(id),
                note: note.map(str::to_owned),
            })
        })
        .take(40)
        .collect()
}

fn require_search_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "search" || !window.is_visible().unwrap_or(false) {
        return Err("请先打开搜索窗口".into());
    }
    Ok(())
}

// Search summaries contain neither image bytes nor full file paths. Selection
// resolves the original ID again so an expired result never copies the next item.
#[tauri::command]
pub async fn search_clipboard_entries(
    window: tauri::WebviewWindow,
    query: String,
    favorites_only: bool,
) -> Result<Vec<ClipboardMatch>, String> {
    require_search_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let entries = window.state::<ClipboardState>();
        let favorites = window.state::<ClipboardFavoritesState>();
        let history = entries.history.lock().map_err(|_| "无法读取剪贴记录")?;
        let saved = favorites.favorites.lock().map_err(|_| "无法读取收藏")?;
        Ok(search_entries(
            &history.entries,
            &saved,
            &query,
            favorites_only,
        ))
    })
    .await
    .map_err(|_| "无法搜索剪贴记录".to_string())?
}

#[tauri::command]
pub async fn clipboard_action_text(
    window: tauri::WebviewWindow,
    id: String,
    previous: Option<bool>,
) -> Result<Option<String>, String> {
    require_search_window(&window)?;
    fn text(entry: &ClipboardEntry) -> Option<String> {
        match entry {
            ClipboardEntry::Text { content, .. } if content.len() <= 256 * 1024 => {
                Some(content.clone())
            }
            _ => None,
        }
    }
    let older = previous.unwrap_or_default();
    {
        let state = window.state::<ClipboardState>();
        let history = state.history.lock().map_err(|_| "Clipboard unavailable")?;
        if let Some(index) = history.entries.iter().position(|e| e.id() == id) {
            return Ok(history
                .entries
                .get(index + usize::from(older))
                .and_then(text));
        }
    }
    if older {
        return Ok(None);
    }
    let state = window.state::<ClipboardFavoritesState>();
    let saved = state
        .favorites
        .lock()
        .map_err(|_| "Favorites unavailable")?;
    let entry = saved
        .iter()
        .find(|e| e.entry.id() == id)
        .ok_or("Entry expired")?;
    Ok(text(&entry.entry))
}

// Resolve the original image only after a click. Cards may contain thumbnails.
#[tauri::command]
pub async fn copy_clipboard_image_text(
    window: tauri::WebviewWindow,
    id: String,
) -> Result<(), String> {
    static OCR: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _permit = OCR.try_acquire().map_err(|_| "OCR busy")?;
    tauri::async_runtime::spawn_blocking(move || {
        let ClipboardEntry::Image {
            data,
            width,
            height,
            ..
        } = find_entry(&window, &id)?
        else {
            return Err("Image unavailable".into());
        };
        if width.saturating_mul(height) > 32_000_000 || data.len() > 24 * 1024 * 1024 {
            return Err("Image too large".into());
        }
        let text = crate::ocr::ocr_recognize_image(data)?;
        set_clipboard_text(window.state(), text, Some(true))
    })
    .await
    .map_err(|_| "OCR failed".to_string())?
}

#[tauri::command]
pub async fn copy_clipboard_entry(window: tauri::WebviewWindow, id: String) -> Result<(), String> {
    if window.label() == "island" {
        if !window.is_visible().unwrap_or(false) {
            return Err("Island unavailable".into());
        }
    } else if window.label() != "clipboard" {
        require_search_window(&window)?;
    }
    tauri::async_runtime::spawn_blocking(move || match lookup_entry(&window, &id)? {
        ClipboardEntry::Text { content, .. } => {
            set_clipboard_text(window.state(), content, Some(true))
        }
        ClipboardEntry::Image { data, .. } => set_clipboard_image(window.state(), data, Some(true)),
        ClipboardEntry::Files { paths, .. } => copy_files(&paths),
    })
    .await
    .map_err(|_| "无法复制剪贴记录".to_string())?
}

fn remember_files(hist: &mut Vec<ClipboardEntry>, paths: Vec<String>) {
    let previous = hist.iter().position(
        |entry| matches!(entry, ClipboardEntry::Files { paths: old, .. } if *old == paths),
    );
    let entry = previous
        .map(|i| hist.remove(i))
        .unwrap_or_else(|| ClipboardEntry::Files {
            id: generate_id(),
            paths,
        });
    hist.insert(0, entry);
    hist.truncate(30);
}

fn apply_pin_state(app: &tauri::AppHandle, label: &str) {
    let _ = window_pinning::apply_window_pin_state(app, label);
}

const CLIPBOARD_DOCK_HEIGHT: u32 = 620;
const CLIPBOARD_DOCK_BOTTOM_MARGIN: i32 = 0;

fn image_fingerprint(width: usize, height: usize, bytes: &[u8]) -> Vec<u8> {
    let mut fp = Vec::new();
    fp.extend_from_slice(&width.to_le_bytes());
    fp.extend_from_slice(&height.to_le_bytes());
    if bytes.len() > 64 {
        fp.extend_from_slice(&bytes[..64]);
    } else {
        fp.extend_from_slice(bytes);
    }
    fp
}

fn should_suppress_text(suppressed: &Arc<Mutex<Option<String>>>, text: &str) -> bool {
    let mut pending = suppressed.lock().unwrap();
    if pending.as_deref() == Some(text) {
        *pending = None;
        return true;
    }
    false
}

fn should_suppress_image(suppressed: &Arc<Mutex<Option<Vec<u8>>>>, fp: &[u8]) -> bool {
    let mut pending = suppressed.lock().unwrap();
    if pending.as_deref() == Some(fp) {
        *pending = None;
        return true;
    }
    false
}

fn bottom_dock_position(
    work_area_position: PhysicalPosition<i32>,
    work_area_size: PhysicalSize<u32>,
    window_size: PhysicalSize<u32>,
    bottom_margin: i32,
) -> PhysicalPosition<i32> {
    let x = work_area_position.x
        + ((work_area_size.width as i32 - window_size.width as i32) / 2).max(0);
    let y = work_area_position.y + work_area_size.height as i32
        - window_size.height as i32
        - bottom_margin;
    PhysicalPosition::new(x, y.max(work_area_position.y))
}

fn position_clipboard_dock(
    app: &tauri::AppHandle,
    win: &tauri::WebviewWindow,
) -> Result<(), String> {
    let monitor = win
        .current_monitor()
        .map_err(|e| e.to_string())?
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return Ok(());
    };
    let area = monitor.work_area();
    let window_size = PhysicalSize::new(area.size.width, CLIPBOARD_DOCK_HEIGHT);
    let position = bottom_dock_position(
        area.position,
        area.size,
        window_size,
        CLIPBOARD_DOCK_BOTTOM_MARGIN,
    );
    win.set_size(window_size).map_err(|e| e.to_string())?;
    win.set_position(position).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn show_clipboard_dock(win: &tauri::WebviewWindow) -> Result<(), String> {
    crate::main_window_control::run_on_main_thread_sync(win, |win| {
        crate::main_window_control::ns_window(win)?.orderFrontRegardless();
        Ok(())
    })
}

#[cfg(not(target_os = "macos"))]
fn show_clipboard_dock(win: &tauri::WebviewWindow) -> Result<(), String> {
    win.show().map_err(|e| e.to_string())
}

// -----------------------------------------------
// Setup: manage state + spawn polling thread
// -----------------------------------------------

pub fn setup(app: &mut tauri::App) {
    let favorites = load_favorites(
        &favorites_path(app.handle()),
        &favorites_images_dir(app.handle()),
    )
    .unwrap_or_default();
    app.manage(ClipboardFavoritesState {
        favorites: Mutex::new(favorites),
    });

    let history = Arc::new(Mutex::new(History::default()));
    let suppressed_text = Arc::new(Mutex::new(None::<String>));
    let suppressed_image_fp = Arc::new(Mutex::new(None::<Vec<u8>>));
    app.manage(ClipboardState {
        history: Arc::clone(&history),
        suppressed_text: Arc::clone(&suppressed_text),
        suppressed_image_fp: Arc::clone(&suppressed_image_fp),
    });

    let handle = app.handle().clone();
    std::thread::spawn(move || {
        let refresh = || {
            let _ = handle.emit_to("island", "clipboard-refresh", ());
        };
        if let Ok(mut cb) = arboard::Clipboard::new() {
            let mut last_text = String::new();
            let mut last_image_fp: Vec<u8> = Vec::new();
            let mut last_files = Vec::<String>::new();
            #[cfg(target_os = "macos")]
            let pasteboard =
                objc2::rc::autoreleasepool(|_| objc2_app_kit::NSPasteboard::generalPasteboard());
            #[cfg(target_os = "macos")]
            let mut last_change = None;
            loop {
                // Avoid repeatedly materializing the same Finder list or decoding
                // the same large image while the launcher is idle.
                #[cfg(target_os = "macos")]
                {
                    let change = pasteboard.changeCount();
                    if last_change.replace(change) == Some(change) {
                        std::thread::sleep(std::time::Duration::from_millis(600));
                        continue;
                    }
                }
                // Finder and Explorer may also expose text and image representations.
                // Read only paths here. Copying bytes requires a user action.
                let paths = cb
                    .get()
                    .file_list()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|p| p.into_os_string().into_string())
                    .collect::<Result<Vec<_>, _>>()
                    .unwrap_or_default();
                if !paths.is_empty() {
                    if paths != last_files {
                        last_files.clone_from(&paths);
                        let mut hist = history.lock().unwrap();
                        remember_files(&mut hist.entries, paths);
                        hist.prune();
                        drop(hist);
                        refresh();
                        last_image_fp.clear();
                        last_text.clear();
                    }
                    std::thread::sleep(std::time::Duration::from_millis(600));
                    continue;
                }
                last_files.clear();
                // Poll text
                if let Ok(text) = cb.get_text() {
                    let t = text.trim().to_string();
                    if !t.is_empty() && t != last_text {
                        last_text = t.clone();
                        if should_suppress_text(&suppressed_text, &t) {
                            continue;
                        }
                        let mut guard = history.lock().unwrap();
                        let hist = &mut guard.entries;
                        hist.retain(
                            |e| !matches!(e, ClipboardEntry::Text { content, .. } if content == &t),
                        );
                        hist.insert(
                            0,
                            ClipboardEntry::Text {
                                id: generate_id(),
                                content: t,
                            },
                        );
                        if hist.len() > 30 {
                            hist.truncate(30);
                            guard.prune();
                        }
                        drop(guard);
                        refresh();
                    }
                }
                // Poll image
                if let Ok(image) = cb.get_image() {
                    if image.width >= 16 && image.height >= 16 {
                        let fp = image_fingerprint(image.width, image.height, image.bytes.as_ref());
                        if fp != last_image_fp {
                            last_image_fp = fp.clone();
                            if should_suppress_image(&suppressed_image_fp, &fp) {
                                continue;
                            }
                            if let Some(rgba) = RgbaImage::from_raw(
                                image.width as u32,
                                image.height as u32,
                                image.bytes.into_owned(),
                            ) {
                                if let Ok((data, w, h)) = encode_image_jpeg(&rgba, 1920, 85) {
                                    let id = generate_id();
                                    let preview = thumbnail(&rgba).filter(|s| s.len() < data.len());
                                    let mut hist = history.lock().unwrap();
                                    if let Some(small) = preview {
                                        hist.previews.insert(id.clone(), small);
                                    }
                                    hist.entries.insert(
                                        0,
                                        ClipboardEntry::Image {
                                            id,
                                            data,
                                            width: w,
                                            height: h,
                                        },
                                    );
                                    if hist.entries.len() > 20 {
                                        hist.entries.truncate(20);
                                        hist.prune();
                                    }
                                    drop(hist);
                                    refresh();
                                }
                            }
                        }
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(600));
            }
        }
    });
}

// -----------------------------------------------
// Commands
// -----------------------------------------------

#[tauri::command]
pub fn get_clipboard_history(
    state: tauri::State<'_, ClipboardState>,
    previews: Option<bool>,
) -> Vec<ClipboardEntry> {
    state
        .history
        .lock()
        .unwrap()
        .list(previews.unwrap_or(false))
}

#[tauri::command]
pub fn set_clipboard_text(
    state: tauri::State<'_, ClipboardState>,
    text: String,
    suppress_history: Option<bool>,
) -> Result<(), String> {
    let normalized = text.trim().to_string();
    if suppress_history.unwrap_or(false) && !normalized.is_empty() {
        *state.suppressed_text.lock().unwrap() = Some(normalized);
    }
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    cb.set_text(text).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_clipboard_text() -> Result<String, String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    cb.get_text().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_clipboard_image(
    state: tauri::State<'_, ClipboardState>,
    data: String,
    suppress_history: Option<bool>,
) -> Result<(), String> {
    let bytes = BASE64.decode(&data).map_err(|e| e.to_string())?;
    let img = image::load_from_memory(&bytes).map_err(|e| e.to_string())?;
    let rgba = img.to_rgba8();
    let width = rgba.width() as usize;
    let height = rgba.height() as usize;
    let raw = rgba.into_raw();
    if suppress_history.unwrap_or(false) {
        *state.suppressed_image_fp.lock().unwrap() = Some(image_fingerprint(width, height, &raw));
    }
    set_clipboard_image_data(width, height, raw)
}

#[cfg(target_os = "windows")]
fn set_clipboard_image_data(width: usize, height: usize, raw: Vec<u8>) -> Result<(), String> {
    let mut last_error = None;
    for _ in 0..5 {
        match arboard::Clipboard::new().and_then(|mut clipboard| {
            clipboard.set_image(arboard::ImageData {
                width,
                height,
                bytes: raw.clone().into(),
            })
        }) {
            Ok(()) => return Ok(()),
            Err(error) => {
                last_error = Some(error.to_string());
                std::thread::sleep(std::time::Duration::from_millis(40));
            }
        }
    }
    Err(last_error.unwrap_or_else(|| "clipboard image write failed".to_string()))
}

#[cfg(not(target_os = "windows"))]
fn set_clipboard_image_data(width: usize, height: usize, raw: Vec<u8>) -> Result<(), String> {
    let image_data = arboard::ImageData {
        width,
        height,
        bytes: raw.into(),
    };
    let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
    clipboard.set_image(image_data).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn clear_clipboard_history(app: tauri::AppHandle, state: tauri::State<'_, ClipboardState>) {
    *state.history.lock().unwrap() = History::default();
    let _ = app.emit_to("island", "clipboard-refresh", ());
}

#[tauri::command]
pub fn save_clipboard_markdown(path: String, content: String) -> Result<(), String> {
    fs::write(path, content.as_bytes()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn preview_clipboard_favorite(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, ClipboardFavoritesState>,
    id: Option<String>,
) -> Result<(), String> {
    if window.label() != "clipboard" {
        return Err("Only the clipboard can preview favorites".into());
    }
    #[cfg(target_os = "macos")]
    {
        let _mtm = objc2::MainThreadMarker::new().ok_or("Preview requires the main thread")?;
        preview::dismiss();
        let Some(id) = id else { return Ok(()) };
        let bytes = {
            let favorites = state.favorites.lock().unwrap();
            let Some(ClipboardEntry::Image { data, .. }) = favorites
                .iter()
                .map(|f| &f.entry)
                .find(|entry| entry.id() == id)
            else {
                return Err("Favorite image unavailable".into());
            };
            BASE64.decode(data).map_err(|e| e.to_string())?
        };
        let ptr = window.ns_window().map_err(|e| e.to_string())?;
        // SAFETY: Borrow the live Tauri dock on the main thread for this call only.
        let parent = unsafe { ptr.cast::<objc2_app_kit::NSWindow>().as_ref() }
            .ok_or("Missing clipboard window")?;
        preview::show(parent, &bytes)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (state, id);
        Ok(())
    }
}

#[cfg_attr(target_os = "windows", tauri::command(async))]
#[cfg_attr(not(target_os = "windows"), tauri::command)]
pub fn toggle_clipboard_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("clipboard") {
        if win.is_visible().unwrap_or(false) && !win.is_minimized().unwrap_or(false) {
            #[cfg(target_os = "macos")]
            preview::dismiss();
            return win.hide().map_err(|e| e.to_string());
        }
    }
    show_clipboard_window(app)
}

#[cfg_attr(target_os = "windows", tauri::command(async))]
#[cfg_attr(not(target_os = "windows"), tauri::command)]
pub fn show_clipboard_window(app: tauri::AppHandle) -> Result<(), String> {
    let win = super::configured_window(&app, "clipboard")?;
    apply_pin_state(&app, "clipboard");
    position_clipboard_dock(&app, &win)?;
    show_clipboard_dock(&win)?;
    win.unminimize().map_err(|e| e.to_string())?;
    win.set_focus().map_err(|e| e.to_string())?;
    // On first mount the frontend loads history itself, before the listener is ready.
    let _ = app.emit_to("clipboard", "clipboard-refresh", ());
    Ok(())
}

// Cache thumbnails per saved item. Decode outside the state lock and off the UI thread.
fn favorite_previews(mut items: Vec<ClipboardFavorite>) -> Vec<ClipboardFavorite> {
    for item in &mut items {
        if let ClipboardEntry::Image {
            data,
            width,
            height,
            ..
        } = &mut item.entry
        {
            if (*width).max(*height) > 384 {
                let small = item.preview.get_or_init(|| {
                    BASE64
                        .decode(&*data)
                        .ok()
                        .and_then(|bytes| image::load_from_memory(&bytes).ok())
                        .and_then(|img| thumbnail(&img.to_rgba8()))
                        .unwrap_or_default()
                });
                if !small.is_empty() {
                    data.clone_from(small);
                }
            }
        }
    }
    items
}

#[tauri::command]
pub async fn get_clipboard_favorites(
    state: tauri::State<'_, ClipboardFavoritesState>,
    previews: Option<bool>,
) -> Result<Vec<ClipboardFavorite>, String> {
    let items = state.favorites.lock().unwrap().clone();
    if previews.unwrap_or(false) {
        tauri::async_runtime::spawn_blocking(move || favorite_previews(items))
            .await
            .map_err(|err| err.to_string())
    } else {
        Ok(items)
    }
}

#[tauri::command]
pub fn set_clipboard_favorite_note(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, ClipboardFavoritesState>,
    id: String,
    note: String,
) -> Result<(), String> {
    if window.label() != "clipboard" {
        return Err("请从剪贴板窗口操作".into());
    }
    let mut favorites = state.favorites.lock().map_err(|_| "无法读取收藏")?;
    update_note(
        &favorites_path(window.app_handle()),
        &mut favorites,
        &id,
        &note,
    )?;
    drop(favorites);
    let _ = window.emit_to("island", "clipboard-refresh", ());
    Ok(())
}

#[tauri::command]
pub fn add_favorite(
    app: tauri::AppHandle,
    state: tauri::State<'_, ClipboardFavoritesState>,
    entry: ClipboardEntry,
    from_history: Option<bool>,
) -> Result<(), String> {
    let entry = if from_history.unwrap_or(false) {
        let state = app.state::<ClipboardState>();
        let history = state.history.lock().unwrap();
        history
            .entries
            .iter()
            .find(|e| e.id() == entry.id())
            .cloned()
            .ok_or("剪贴板记录已过期，请重新复制")?
    } else {
        entry
    };
    let mut favs = state.favorites.lock().unwrap();
    if favs.iter().any(|f| f.entry.id() == entry.id()) {
        return Ok(());
    }
    let image_file = if let ClipboardEntry::Image { id, data, .. } = &entry {
        let filename = format!("{id}.jpg");
        if Path::new(&filename).file_name().and_then(|n| n.to_str()) != Some(filename.as_str()) {
            return Err("无效的图片标识".into());
        }
        let bytes = BASE64.decode(data).map_err(|e| e.to_string())?;
        crate::config::atomic_write(&favorites_images_dir(&app).join(&filename), &bytes)?;
        Some(filename)
    } else {
        None
    };
    favs.insert(
        0,
        ClipboardFavorite {
            entry,
            note: None,
            preview: Default::default(),
            image_file,
        },
    );
    if let Err(error) = save_favorites(&favorites_path(&app), &favs) {
        favs.remove(0);
        return Err(error);
    }
    drop(favs);
    let _ = app.emit_to("island", "clipboard-refresh", ());
    Ok(())
}

#[tauri::command]
pub fn remove_favorite(
    app: tauri::AppHandle,
    state: tauri::State<'_, ClipboardFavoritesState>,
    id: String,
) -> Result<(), String> {
    let mut favs = state.favorites.lock().unwrap();
    let Some(index) = favs.iter().position(|f| f.entry.id() == id) else {
        return Ok(());
    };
    let removed = favs.remove(index);
    if let Err(error) = save_favorites(&favorites_path(&app), &favs) {
        favs.insert(index, removed);
        return Err(error);
    }
    drop(favs);
    let _ = app.emit_to("island", "clipboard-refresh", ());
    if let Some(file) = removed.image_file {
        let _ = fs::remove_file(favorites_images_dir(&app).join(file));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thumbnails_do_not_replace_source_or_survive_eviction() {
        let rgba = RgbaImage::from_fn(600, 320, |x, y| image::Rgba([x as u8, y as u8, 42, 127]));
        let (data, width, height) = encode_image_jpeg(&rgba, 1920, 85).unwrap();
        let mut old = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(image::DynamicImage::ImageRgba8(rgba.clone()).to_rgb8())
            .write_to(&mut old, image::ImageFormat::Jpeg)
            .unwrap();
        assert_eq!(data, BASE64.encode(old.into_inner()));
        let thumb = thumbnail(&rgba).unwrap();
        let image = image::load_from_memory(&BASE64.decode(&thumb).unwrap()).unwrap();
        assert_eq!(image.width(), 384);
        let mut history = History::default();
        history.previews.insert("a".into(), thumb.clone());
        history.entries.push(ClipboardEntry::Image {
            id: "a".into(),
            data: data.clone(),
            width,
            height,
        });
        assert!(
            matches!(&history.list(true)[0],ClipboardEntry::Image {data:d, width:600,..} if d == &thumb)
        );
        assert!(matches!(&history.list(false)[0],ClipboardEntry::Image {data:d,..} if d == &data));
        history.entries.clear();
        history.prune();
        assert!(history.previews.is_empty());
    }

    #[test]
    #[ignore = "Local benchmark using synthetic clipboard data"]
    fn clipboard_history_benchmark() {
        use std::time::Instant;
        let rgba = RgbaImage::from_fn(1920, 1080, |x, y| {
            image::Rgba([x as u8, y as u8, (x ^ y) as u8, 255])
        });
        let (data, width, height) = encode_image_jpeg(&rgba, 1920, 85).unwrap();
        let thumb = thumbnail(&rgba).unwrap();
        let mut history = History::default();
        for i in 0..20 {
            let id = i.to_string();
            history.previews.insert(id.clone(), thumb.clone());
            history.entries.push(ClipboardEntry::Image {
                id,
                data: data.clone(),
                width,
                height,
            });
        }
        let payload = |small| {
            serde_json::to_vec(&if small {
                history.list(true)
            } else {
                history.entries.clone()
            })
            .unwrap()
        };
        let full_len = payload(false).len();
        let thumb_len = payload(true).len();
        assert!(thumb_len < full_len);
        let mut samples = [vec![], vec![]];
        for iteration in 0..11 {
            for run in 0..2 {
                let index = (iteration + run) % 2;
                let start = Instant::now();
                std::hint::black_box(payload(index == 1));
                samples[index].push(start.elapsed().as_micros());
            }
        }
        for values in &mut samples {
            values.sort_unstable();
        }
        eprintln!("20 synthetic 1080p history entries, median of 11 clone+JSON serializations: full {full_len} bytes {} us, thumbnails {thumb_len} bytes {} us",samples[0][5],samples[1][5]);
    }

    #[test]
    fn searches_favorites_and_history_without_exporting_original_payloads() {
        let text = ClipboardEntry::Text {
            id: "a".into(),
            content: format!("{} long Example", "文".repeat(120)),
        };
        let image = ClipboardEntry::Image {
            id: "b".into(),
            width: 640,
            height: 360,
            data: "private-image".into(),
        };
        let files = ClipboardEntry::Files {
            id: "c".into(),
            paths: vec!["/private/a".into(), "/private/Report.PDF".into()],
        };
        let history = [text.clone(), files];
        let favorites = [image, text].map(|entry| ClipboardFavorite {
            entry,
            note: None,
            preview: Default::default(),
            image_file: None,
        });
        let rows = search_entries(&history, &favorites, "", false);
        assert_eq!(rows.len(), 3);
        assert!(rows[0].favorite);
        assert_eq!(rows[0].title.chars().count(), 80);
        let encoded = serde_json::to_string(&rows).unwrap();
        for original in ["private", "Example", "data", "content", "paths"] {
            assert!(!encoded.contains(original));
        }
        assert_eq!(
            search_entries(&history, &favorites, "long example", false)[0].id,
            "a"
        );
        assert_eq!(
            search_entries(&history, &favorites, "图片 640", true)[0].id,
            "b"
        );
        assert!(search_entries(&history, &favorites, "pdf", true).is_empty());
        assert_eq!(
            search_entries(&history, &favorites, "文件 pdf", false)[0].title,
            "Report.PDF 等 2 项"
        );
        assert!(search_entries(&history, &favorites, "private-image", false).is_empty());
    }

    #[test]
    fn favorite_notes_round_trip_without_changing_clipboard_contents_or_image_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("clipboard_favorites.json");
        let image = dir.path().join("b.jpg");
        fs::write(&image, b"original").unwrap();
        fs::write(
            &path,
            r#"[
            {"kind":"text","id":"a","content":"secret phrase"},
            {"kind":"image","id":"b","file":"b.jpg","width":20,"height":15},
            {"kind":"files","id":"c","paths":["/private/original.pdf"]}
        ]"#,
        )
        .unwrap();
        let mut favorites = load_favorites(&path, dir.path()).unwrap();
        assert_eq!(favorites.len(), 3);
        assert!(favorites.iter().all(|f| f.note.is_none()));
        let history = [favorites[0].entry.clone()];
        fs::write(&image, b"updated").unwrap();
        update_note(&path, &mut favorites, "a", "  登录 Dev  ").unwrap();
        update_note(&path, &mut favorites, "b", "设计稿").unwrap();
        update_note(&path, &mut favorites, "c", "报表").unwrap();
        assert_eq!(fs::read(&image).unwrap(), b"updated");
        let persisted = fs::read_to_string(&path).unwrap();
        assert!(!persisted.contains("\"data\""));
        let mut favorites = load_favorites(&path, dir.path()).unwrap();
        let ui = serde_json::to_value(&favorites).unwrap();
        assert_eq!(ui[0]["content"], "secret phrase");
        assert_eq!(ui[0]["note"], "登录 Dev");
        assert_eq!(ui[1]["data"], BASE64.encode(b"updated"));
        assert!(ui[1].get("file").is_none());
        assert_eq!(ui[2]["paths"][0], "/private/original.pdf");
        let rows = search_entries(&history, &favorites, "dev phrase", false);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].note.as_deref(), Some("登录 Dev"));
        assert_eq!(rows[0].title, "secret phrase");
        assert_eq!(
            search_entries(&history, &favorites, "设计 图片", true)[0].id,
            "b"
        );
        assert_eq!(
            search_entries(&history, &favorites, "报表 pdf", true)[0].id,
            "c"
        );
        update_note(&path, &mut favorites, "a", "  ").unwrap();
        let favorites = load_favorites(&path, dir.path()).unwrap();
        assert!(serde_json::to_value(&favorites[0])
            .unwrap()
            .get("note")
            .is_none());
        assert!(search_entries(&history, &favorites, "dev", false).is_empty());
    }

    #[test]
    fn invalid_or_failed_note_edits_leave_memory_and_disk_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("clipboard_favorites.json");
        let mut favorites = [ClipboardFavorite {
            entry: ClipboardEntry::Text {
                id: "a".into(),
                content: "original".into(),
            },
            note: None,
            preview: Default::default(),
            image_file: None,
        }];
        let initial = "文".repeat(200);
        update_note(&path, &mut favorites, "a", &initial).unwrap();
        assert!(update_note(&path, &mut favorites, "gone", "new").is_err());
        assert!(update_note(&path, &mut favorites, "a", &"文".repeat(201)).is_err());
        assert!(update_note(dir.path(), &mut favorites, "a", "new").is_err());
        assert_eq!(favorites[0].note.as_ref(), Some(&initial));
        assert_eq!(
            load_favorites(&path, dir.path()).unwrap()[0].note.as_ref(),
            Some(&initial)
        );
    }

    #[test]
    fn native_files_are_unique_reordered_and_serializable() {
        let mut history = vec![];
        let files = vec!["/one.txt".to_owned(), "/two.pdf".to_owned()];
        remember_files(&mut history, files.clone());
        let id = history[0].id().to_owned();
        remember_files(&mut history, vec!["/x.txt".into()]);
        remember_files(&mut history, files.clone());
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].id(), id);
        let json = serde_json::to_string(&history[0]).unwrap();
        assert!(
            matches!(serde_json::from_str::<ClipboardEntry>(&json).unwrap(), ClipboardEntry::Files { paths, .. } if paths == files)
        );
    }

    #[test]
    fn bottom_dock_position_centers_window_and_uses_bottom_margin() {
        let pos = bottom_dock_position(
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1440, 900),
            PhysicalSize::new(1440, 620),
            0,
        );

        assert_eq!(pos.x, 0);
        assert_eq!(pos.y, 280);
    }

    #[test]
    fn bottom_dock_position_clamps_y_to_work_area_top_on_short_screen() {
        let pos = bottom_dock_position(
            PhysicalPosition::new(10, 40),
            PhysicalSize::new(800, 220),
            PhysicalSize::new(800, 620),
            0,
        );

        assert_eq!(pos.x, 10);
        assert_eq!(pos.y, 40);
    }

    #[test]
    fn suppress_text_consumes_matching_value_once() {
        let suppressed = Arc::new(Mutex::new(Some("hello".to_string())));

        assert!(should_suppress_text(&suppressed, "hello"));
        assert!(!should_suppress_text(&suppressed, "hello"));
    }

    #[test]
    fn suppress_image_consumes_matching_fingerprint_once() {
        let fp = image_fingerprint(2, 2, &[1, 2, 3, 4]);
        let suppressed = Arc::new(Mutex::new(Some(fp.clone())));

        assert!(should_suppress_image(&suppressed, &fp));
        assert!(!should_suppress_image(&suppressed, &fp));
    }

    #[test]
    fn suppress_image_ignores_different_fingerprint() {
        let suppressed = Arc::new(Mutex::new(Some(image_fingerprint(2, 2, &[1, 2, 3, 4]))));
        let other = image_fingerprint(2, 2, &[4, 3, 2, 1]);

        assert!(!should_suppress_image(&suppressed, &other));
    }

    #[test]
    fn saves_markdown_as_utf8() {
        let dir = tempfile::tempdir().expect("temp directory should be created");
        let path = dir.path().join("备忘录.md");
        let content = "# 今日备忘\n\n- 完成 Markdown 预览";

        save_clipboard_markdown(path.to_string_lossy().into_owned(), content.to_string())
            .expect("markdown should be saved");

        assert_eq!(
            fs::read_to_string(path).expect("markdown should be readable"),
            content
        );
    }
}

#[tauri::command]
pub fn clear_favorites(
    app: tauri::AppHandle,
    state: tauri::State<'_, ClipboardFavoritesState>,
) -> Result<(), String> {
    let mut favs = state.favorites.lock().unwrap();
    save_favorites(&favorites_path(&app), &[])?;
    let img_dir = favorites_images_dir(&app);
    if img_dir.exists() {
        if let Ok(entries) = fs::read_dir(&img_dir) {
            for entry in entries.flatten() {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    favs.clear();
    drop(favs);
    let _ = app.emit_to("island", "clipboard-refresh", ());
    Ok(())
}
