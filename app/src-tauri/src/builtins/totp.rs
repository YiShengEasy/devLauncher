use std::path::PathBuf;
use tauri::{Manager, WebviewWindow};

mod storage;
pub(crate) use storage::{for_upload, write_tokens, Token, FILE};
pub use storage::{Change, Codes, Snapshot};

fn path(window: &WebviewWindow, visible: bool) -> Result<PathBuf, String> {
    if window.label() != "totp" || (visible && !window.is_visible().unwrap_or(false)) {
        return Err("请先打开令牌生成器".into());
    }
    window
        .path()
        .app_data_dir()
        .map(|dir| dir.join(FILE))
        .map_err(|_| "无法访问令牌存储目录".into())
}

#[tauri::command]
pub async fn load_totp_tokens(window: WebviewWindow) -> Result<Snapshot, String> {
    let file = path(&window, false)?;
    tauri::async_runtime::spawn_blocking(move || storage::load(&file))
        .await
        .map_err(|_| "无法加载令牌".to_string())?
}

#[tauri::command]
pub async fn totp_codes(window: WebviewWindow) -> Result<Codes, String> {
    let file = path(&window, true)?;
    tauri::async_runtime::spawn_blocking(move || storage::codes(&file))
        .await
        .map_err(|_| "无法计算动态码".to_string())?
}

#[tauri::command]
pub async fn change_totp_tokens(
    window: WebviewWindow,
    revision: String,
    change: Change,
) -> Result<Snapshot, String> {
    let file = path(&window, true)?;
    tauri::async_runtime::spawn_blocking(move || storage::change(&file, &revision, change))
        .await
        .map_err(|_| "无法保存令牌".to_string())?
}

#[tauri::command]
pub fn toggle_totp_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("totp") {
        if win.is_visible().unwrap_or(false) {
            win.hide().map_err(|e| e.to_string())?;
        } else {
            let _ = crate::window_pinning::apply_window_pin_state(&app, "totp");
            win.show().map_err(|e| e.to_string())?;
            win.set_focus().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
