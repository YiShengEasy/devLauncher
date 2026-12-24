use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// The same key always brings controls forward, including while a recording is hidden.
#[cfg_attr(target_os = "windows", tauri::command(async))]
#[cfg_attr(not(target_os = "windows"), tauri::command)]
pub fn toggle_screenrecord_window(app: AppHandle) -> Result<(), String> {
    let window = match app.get_webview_window("screenrecord") {
        Some(window) => window,
        None => WebviewWindowBuilder::new(
            &app,
            "screenrecord",
            WebviewUrl::App("index.html?view=screenrecord".into()),
        )
        .title("DevLauncher 录屏")
        .inner_size(520.0, 466.0)
        .min_inner_size(420.0, 390.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .center()
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?,
    };
    if !window.is_visible().unwrap_or(false) {
        window.center().map_err(|e| e.to_string())?;
    }
    window.show().map_err(|e| e.to_string())?;
    window.unminimize().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}
