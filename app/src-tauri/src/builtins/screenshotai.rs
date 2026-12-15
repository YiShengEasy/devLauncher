#[tauri::command(async)]
pub fn toggle_screenshotai_window(app: tauri::AppHandle) -> Result<(), String> {
    super::open_tool(&app, "screenshotai", true)
}

#[tauri::command(async)]
pub fn show_screenshotai_window(app: tauri::AppHandle) -> Result<(), String> {
    super::open_tool(&app, "screenshotai", false)
}
