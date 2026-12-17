use crate::main_window_control::{dispatch, MainWindowAction};
use tauri::Emitter;

// Preserve existing keyboard and workflow bindings while using the account editor.
#[tauri::command]
pub fn toggle_webaccounts_window(app: tauri::AppHandle) -> Result<(), String> {
    dispatch(&app, MainWindowAction::Show)?;
    app.emit_to("main", "open-settings", "webaccounts")
        .map_err(|e| e.to_string())
}
