mod capture;
mod input;
mod server;
mod session;

pub(crate) use server::Host;
use tauri::{AppHandle, Manager, WebviewWindowBuilder};

pub(crate) const LABEL: &str = "remotedesk";
pub(crate) const LEGACY_FEATURE: &str = "codexremote";
pub(crate) const SHARED_LABEL: &str = "codexshared";

#[tauri::command(async)]
pub fn show_remotedesk_window(app: AppHandle) -> Result<(), String> {
    super::open_tool(&app, LABEL, false)?;
    crate::entries::hide_primary_entry_windows(&app)
}

#[tauri::command(async)]
pub fn toggle_remotedesk_window(app: AppHandle) -> Result<(), String> {
    // Closing the pairing view releases its QR and timers, not the device grants.
    if let Some(window) = app.get_webview_window(LABEL) {
        if window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false) {
            return window.close().map_err(|e| e.to_string());
        }
    }
    show_remotedesk_window(app)
}

#[tauri::command(async)]
pub fn show_codexshared_window(app: AppHandle, window: tauri::WebviewWindow) -> Result<(), String> {
    if !crate::codex_remote::can_manage_remote(window.label()) {
        return Err("请从远程办公打开共享会话".into());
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

#[cfg(test)]
mod tests {
    use super::{LABEL, LEGACY_FEATURE};
    use serde_json::{json, Value};

    #[test]
    fn remote_office_uses_one_on_demand_local_window() {
        let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let windows = config["app"]["windows"].as_array().unwrap();
        assert!(!windows.iter().any(|w| w["label"] == LEGACY_FEATURE));
        let window = windows.iter().find(|w| w["label"] == LABEL).unwrap();
        assert_eq!(window["create"], false);
        assert_eq!(window["title"], "远程办公");
        assert_eq!(window["url"], "index.html?view=remotedesk");
        let capability: Value =
            serde_json::from_str(include_str!("../../capabilities/default.json")).unwrap();
        assert!(capability["windows"]
            .as_array()
            .unwrap()
            .contains(&json!(LABEL)));
        assert!(capability.get("remote").is_none());
        assert!(capability["permissions"]
            .as_array()
            .unwrap()
            .contains(&json!("core:window:allow-close")));
    }
}
