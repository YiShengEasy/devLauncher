use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use image::RgbaImage;
use std::fs;
use std::path::PathBuf;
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

pub(crate) fn save_clipboard_favorites(
    app: &tauri::AppHandle,
    favorites: &[ClipboardEntry],
) -> Result<(), String> {
    let dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."));
    let img_dir = dir.join("clipboard_images");
    fs::create_dir_all(&img_dir).map_err(|e| e.to_string())?;

    let persisted: Vec<serde_json::Value> = favorites
        .iter()
        .map(|entry| match entry {
            ClipboardEntry::Files { id, paths } => serde_json::json!({
                "kind": "files", "id": id, "paths": paths,
            }),
            ClipboardEntry::Text { id, content } => serde_json::json!({
                "kind": "text",
                "id": id,
                "content": content,
            }),
            ClipboardEntry::Image {
                id,
                data,
                width,
                height,
            } => {
                let filename = format!("{}.jpg", id);
                let img_path = img_dir.join(&filename);
                if let Ok(bytes) = BASE64.decode(data) {
                    let _ = fs::write(&img_path, &bytes);
                }
                serde_json::json!({
                    "kind": "image",
                    "id": id,
                    "file": filename,
                    "width": width,
                    "height": height,
                })
            }
        })
        .collect();

    let json = serde_json::to_string_pretty(&persisted).map_err(|e| e.to_string())?;
    fs::write(favorites_path(app), json).map_err(|e| e.to_string())
}

pub fn load_clipboard_favorites(app: &tauri::AppHandle) -> Result<Vec<ClipboardEntry>, String> {
    let path = favorites_path(app);
    if !path.exists() {
        return Ok(vec![]);
    }
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let values: Vec<serde_json::Value> =
        serde_json::from_str(&content).map_err(|e| e.to_string())?;

    let dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."));
    let img_dir = dir.join("clipboard_images");

    Ok(values
        .iter()
        .filter_map(|v| {
            let kind = v["kind"].as_str().unwrap_or("");
            match kind {
                "files" => serde_json::from_value(v.clone()).ok(),
                "text" => Some(ClipboardEntry::Text {
                    id: v["id"].as_str().unwrap_or("").to_string(),
                    content: v["content"].as_str().unwrap_or("").to_string(),
                }),
                "image" => {
                    let id = v["id"].as_str().unwrap_or("").to_string();
                    let file = v["file"].as_str().unwrap_or("");
                    let img_path = img_dir.join(file);
                    if !img_path.exists() {
                        return None;
                    }
                    let bytes = fs::read(&img_path).ok()?;
                    let data = BASE64.encode(&bytes);
                    Some(ClipboardEntry::Image {
                        id,
                        data,
                        width: v["width"].as_u64().unwrap_or(0) as u32,
                        height: v["height"].as_u64().unwrap_or(0) as u32,
                    })
                }
                _ => None,
            }
        })
        .collect())
}

// -----------------------------------------------
// State
// -----------------------------------------------

pub struct ClipboardState {
    pub history: Arc<Mutex<Vec<ClipboardEntry>>>,
    pub suppressed_text: Arc<Mutex<Option<String>>>,
    pub suppressed_image_fp: Arc<Mutex<Option<Vec<u8>>>>,
}

pub struct ClipboardFavoritesState {
    pub favorites: Arc<Mutex<Vec<ClipboardEntry>>>,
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
    let find = |entries: &Mutex<Vec<ClipboardEntry>>| {
        entries
            .lock()
            .unwrap()
            .iter()
            .find(|entry| entry.id() == id)
            .cloned()
    };
    find(&window.state::<ClipboardState>().history)
        .or_else(|| find(&window.state::<ClipboardFavoritesState>().favorites))
        .ok_or_else(|| "剪贴板记录已过期，请重新复制".into())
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
}

fn search_entries(
    history: &[ClipboardEntry],
    favorites: &[ClipboardEntry],
    query: &str,
    favorites_only: bool,
) -> Vec<ClipboardMatch> {
    use std::collections::HashSet;
    let saved: HashSet<_> = favorites.iter().map(ClipboardEntry::id).collect();
    let mut seen = HashSet::new();
    let query = query.to_lowercase();
    let terms: Vec<_> = query.split_whitespace().collect();
    let history = if favorites_only { &[][..] } else { history };
    history
        .iter()
        .chain(favorites)
        .filter_map(|entry| {
            let id = entry.id();
            if id.is_empty() || !seen.insert(id) {
                return None;
            }
            let (kind, preview) = match entry {
                ClipboardEntry::Text { content, .. } => {
                    if !terms.is_empty() {
                        let lower = content.to_lowercase();
                        if !terms
                            .iter()
                            .all(|t| matches!(*t, "文本" | "text") || lower.contains(t))
                        {
                            return None;
                        }
                    }
                    ("文本", content.trim().chars().take(80).collect::<String>())
                }
                ClipboardEntry::Image { width, height, .. } => {
                    let size = format!("{width} × {height}");
                    if !terms
                        .iter()
                        .all(|t| matches!(*t, "图片" | "image") || size.contains(t))
                    {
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
                        terms
                            .iter()
                            .all(|t| matches!(*t, "文件" | "file") || lower.contains(t))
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
                favorite: saved.contains(id),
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
        Ok(search_entries(&history, &saved, &query, favorites_only))
    })
    .await
    .map_err(|_| "无法搜索剪贴记录".to_string())?
}

#[tauri::command]
pub async fn copy_clipboard_entry(window: tauri::WebviewWindow, id: String) -> Result<(), String> {
    require_search_window(&window)?;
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
    use objc2_app_kit::NSWindow;

    let ns_window = win.ns_window().map_err(|e| e.to_string())? as *mut NSWindow;
    let ns_window =
        (unsafe { ns_window.as_ref() }).ok_or_else(|| "clipboard ns_window is null".to_string())?;
    ns_window.orderFrontRegardless();
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn show_clipboard_dock(win: &tauri::WebviewWindow) -> Result<(), String> {
    win.show().map_err(|e| e.to_string())
}

// -----------------------------------------------
// Setup: manage state + spawn polling thread
// -----------------------------------------------

pub fn setup(app: &mut tauri::App) {
    let favorites: Vec<ClipboardEntry> = load_clipboard_favorites(app.handle()).unwrap_or_default();
    let fav_arc = Arc::new(Mutex::new(favorites));
    app.manage(ClipboardFavoritesState {
        favorites: Arc::clone(&fav_arc),
    });

    let history = Arc::new(Mutex::new(Vec::<ClipboardEntry>::new()));
    let suppressed_text = Arc::new(Mutex::new(None::<String>));
    let suppressed_image_fp = Arc::new(Mutex::new(None::<Vec<u8>>));
    app.manage(ClipboardState {
        history: Arc::clone(&history),
        suppressed_text: Arc::clone(&suppressed_text),
        suppressed_image_fp: Arc::clone(&suppressed_image_fp),
    });

    std::thread::spawn(move || {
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
                        remember_files(&mut history.lock().unwrap(), paths);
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
                        let mut hist = history.lock().unwrap();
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
                        }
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
                                image.bytes.as_ref().to_vec(),
                            ) {
                                if let Ok((data, w, h)) = encode_image_jpeg(&rgba, 1920, 85) {
                                    let mut hist = history.lock().unwrap();
                                    hist.insert(
                                        0,
                                        ClipboardEntry::Image {
                                            id: generate_id(),
                                            data,
                                            width: w,
                                            height: h,
                                        },
                                    );
                                    if hist.len() > 20 {
                                        hist.truncate(20);
                                    }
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
pub fn get_clipboard_history(state: tauri::State<'_, ClipboardState>) -> Vec<ClipboardEntry> {
    state.history.lock().unwrap().clone()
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
pub fn clear_clipboard_history(state: tauri::State<'_, ClipboardState>) {
    state.history.lock().unwrap().clear();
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
            let Some(ClipboardEntry::Image { data, .. }) = favorites.iter().find(|f| f.id() == id)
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

#[tauri::command]
pub fn toggle_clipboard_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("clipboard") {
        if win.is_visible().unwrap_or(false) {
            #[cfg(target_os = "macos")]
            preview::dismiss();
            win.hide().map_err(|e| e.to_string())?;
        } else {
            apply_pin_state(&app, "clipboard");
            position_clipboard_dock(&app, &win)?;
            show_clipboard_dock(&win)?;
            win.set_focus().map_err(|e| e.to_string())?;
            let _ = app.emit_to("clipboard", "clipboard-refresh", ());
        }
    }
    Ok(())
}

#[tauri::command]
pub fn show_clipboard_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("clipboard") {
        apply_pin_state(&app, "clipboard");
        position_clipboard_dock(&app, &win)?;
        show_clipboard_dock(&win)?;
        win.unminimize().map_err(|e| e.to_string())?;
        win.set_focus().map_err(|e| e.to_string())?;
        let _ = app.emit_to("clipboard", "clipboard-refresh", ());
    }
    Ok(())
}

#[tauri::command]
pub fn get_clipboard_favorites(
    state: tauri::State<'_, ClipboardFavoritesState>,
) -> Vec<ClipboardEntry> {
    state.favorites.lock().unwrap().clone()
}

#[tauri::command]
pub fn add_favorite(
    app: tauri::AppHandle,
    state: tauri::State<'_, ClipboardFavoritesState>,
    entry: ClipboardEntry,
) -> Result<(), String> {
    let mut favs = state.favorites.lock().unwrap();
    let id = entry.id().to_string();
    let already = favs.iter().any(|e| e.id() == id);
    if !already {
        favs.insert(0, entry);
        save_clipboard_favorites(&app, &favs)?;
    }
    Ok(())
}

#[tauri::command]
pub fn remove_favorite(
    app: tauri::AppHandle,
    state: tauri::State<'_, ClipboardFavoritesState>,
    id: String,
) -> Result<(), String> {
    let mut favs = state.favorites.lock().unwrap();
    if let Some(entry) = favs.iter().find(|e| e.id() == id) {
        if let ClipboardEntry::Image { .. } = entry {
            let img_dir = favorites_images_dir(&app);
            let _ = fs::remove_file(img_dir.join(format!("{}.jpg", id)));
        }
    }
    favs.retain(|e| e.id() != id);
    save_clipboard_favorites(&app, &favs)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let favorites = [image, text];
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
    let img_dir = favorites_images_dir(&app);
    if img_dir.exists() {
        if let Ok(entries) = fs::read_dir(&img_dir) {
            for entry in entries.flatten() {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    favs.clear();
    save_clipboard_favorites(&app, &favs)
}
