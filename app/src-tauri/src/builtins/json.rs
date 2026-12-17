#[tauri::command(async)]
pub fn toggle_json_helper_window(app: tauri::AppHandle) -> Result<(), String> {
    super::open_tool(&app, "json-helper", true)
}
