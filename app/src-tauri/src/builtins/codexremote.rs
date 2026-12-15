//! The window is a disposable client of the same service as the settings page.
use tauri::{AppHandle, Manager, WebviewWindowBuilder};

pub(crate) const LABEL: &str = "codexremote";
pub(crate) const SHARED_LABEL: &str = "codexshared";

#[tauri::command(async)]
pub fn show_codexshared_window(app: AppHandle, window: tauri::WebviewWindow) -> Result<(), String> {
    if !matches!(window.label(), "main" | LABEL) {
        return Err("请从 Codex 远程访问打开共享会话".into());
    }
    open_shared(&app)
}

pub(crate) fn open_shared(app: &AppHandle) -> Result<(), String> {
    let chat = match app.get_webview_window(SHARED_LABEL) {
        Some(chat) => chat,
        None => WebviewWindowBuilder::new(
            app,
            SHARED_LABEL,
            tauri::WebviewUrl::App("codex-shared.html".into()),
        )
        .title("Codex · 共享会话")
        .inner_size(1100., 760.)
        .min_inner_size(800., 540.)
        .center()
        .build()
        .map_err(|err| err.to_string())?,
    };
    chat.unminimize().map_err(|err| err.to_string())?;
    chat.show().map_err(|err| err.to_string())?;
    chat.set_focus().map_err(|err| err.to_string())
}

#[tauri::command(async)]
pub fn show_codexremote_window(app: AppHandle) -> Result<(), String> {
    let window = match app.get_webview_window(LABEL) {
        Some(window) => window,
        None => {
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == LABEL)
                .ok_or("找不到 Codex 远程访问窗口配置")?;
            WebviewWindowBuilder::from_config(&app, config)
                .and_then(|builder| builder.build())
                .map_err(|err| err.to_string())?
        }
    };
    for label in ["main", "search"] {
        if let Some(launcher) = app.get_webview_window(label) {
            launcher.hide().map_err(|err| err.to_string())?;
        }
    }
    window.unminimize().map_err(|err| err.to_string())?;
    window.show().map_err(|err| err.to_string())?;
    window.set_focus().map_err(|err| err.to_string())
}

#[tauri::command(async)]
pub fn toggle_codexremote_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(LABEL) {
        if window.is_focused().unwrap_or(false) {
            // Drop the QR and polling timer along with the webview.
            return window.close().map_err(|err| err.to_string());
        }
    }
    show_codexremote_window(app)
}

#[cfg(test)]
mod tests {
    use super::LABEL;
    use serde_json::{json, Value};

    #[test]
    fn codex_remote_window_is_an_on_demand_local_view() {
        let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let window = config["app"]["windows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["label"] == LABEL)
            .unwrap();
        assert_eq!(window["create"], false);
        assert_eq!(window["url"], format!("index.html?view={LABEL}"));
        let capability: Value =
            serde_json::from_str(include_str!("../../capabilities/codexremote.json")).unwrap();
        assert_eq!(capability["windows"], json!([LABEL]));
        assert!(capability.get("remote").is_none());
        assert!(capability["permissions"]
            .as_array()
            .unwrap()
            .contains(&json!("core:window:allow-close")));
    }
}
