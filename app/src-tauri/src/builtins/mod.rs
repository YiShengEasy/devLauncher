pub mod clipboard;
pub mod codexremote;
pub mod delivery;
pub mod filebrowser;
pub mod json;
pub mod projectconfigs;
pub mod projecttasks;
pub mod quickmemory;
pub mod remotedesk;
pub mod remotedesk_rdp;
pub mod screenrecord;
pub mod screenshot;
pub mod screenshotai;
pub mod terminal;
pub mod totp;
pub mod webaccounts;

#[cfg(target_os = "macos")]
pub mod finder_favorites;

// Build only on first use. Another shortcut may win the race for the same label.
pub(crate) fn configured_window(
    app: &tauri::AppHandle,
    label: &str,
) -> Result<tauri::WebviewWindow, String> {
    use tauri::{Manager, WebviewWindowBuilder};
    if let Some(window) = app.get_webview_window(label) {
        return Ok(window);
    }
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == label)
        .ok_or_else(|| format!("找不到窗口配置 {label}"))?;
    WebviewWindowBuilder::from_config(app, config)
        .and_then(|builder| builder.build())
        .or_else(|e| app.get_webview_window(label).ok_or(e))
        .map_err(|e| e.to_string())
}

fn open_tool(app: &tauri::AppHandle, label: &str, toggle: bool) -> Result<(), String> {
    let window = configured_window(app, label)?;
    if toggle && window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false) {
        return window.hide().map_err(|e| e.to_string());
    }
    if let Err(error) = crate::window_pinning::apply_window_pin_state(app, label) {
        eprintln!("Failed to restore pin for {label}: {error}");
    }
    window.unminimize().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

#[cfg(test)]
mod startup_tests {
    #[test]
    fn startup_keeps_only_keyboard_and_time_sensitive_views() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let windows = config["app"]["windows"].as_array().unwrap();
        let startup: Vec<_> = windows
            .iter()
            .filter(|w| w["create"] != false)
            .map(|w| w["label"].as_str().unwrap())
            .collect();
        assert_eq!(startup, ["main", "screenshot"]);
        for (label, url) in [
            ("clipboard", "index.html?view=clipboard"),
            ("search", "index.html?entry=search"),
        ] {
            let window = windows.iter().find(|w| w["label"] == label).unwrap();
            assert_eq!(window["create"], false);
            assert_eq!(window["visible"], false);
            assert_eq!(window["url"], url);
        }
        for label in [
            "json-helper",
            "totp",
            "quickmemory",
            "terminal",
            "remotedesk",
            "screenshotai",
            "plugin-host",
        ] {
            assert!(windows
                .iter()
                .any(|w| w["label"] == label && w["create"] == false && w["visible"] == false));
        }
    }
}
