//! Startup visibility belongs to the device, independently of synced key bindings.
use crate::{entries, island};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct DesktopEntries {
    island: bool,
    pet_on_startup: bool,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopEntry {
    Island,
    PetOnStartup,
}

impl DesktopEntry {
    fn show(self, app: &AppHandle, enabled: bool) -> Result<(), String> {
        match self {
            Self::Island => island::set_visible(app, enabled),
            Self::PetOnStartup => entries::set_pet_visible(app, enabled),
        }
    }
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("desktop-entries.json"))
        .map_err(|e| e.to_string())
}

fn read(path: &Path) -> Result<DesktopEntries, String> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(DesktopEntries::default()),
        Err(e) => Err(e.to_string()),
    }
}

fn save(path: &Path, settings: DesktopEntries) -> Result<(), String> {
    let dir = path.parent().ok_or("找不到入口设置目录")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut file, &settings).map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn restore(app: &AppHandle) {
    let settings = match path(app).and_then(|path| read(&path)) {
        Ok(settings) => settings,
        Err(error) => {
            eprintln!("failed to load desktop entries: {error}");
            return;
        }
    };
    if cfg!(target_os = "macos") && settings.island {
        if let Err(error) = island::set_visible(app, true) {
            eprintln!("failed to restore island: {error}");
        }
    }
    if settings.pet_on_startup {
        let app = app.clone();
        let open = move || {
            if let Err(error) = entries::set_pet_visible(&app, true) {
                eprintln!("failed to restore pet: {error}");
            }
        };
        #[cfg(target_os = "windows")]
        tauri::async_runtime::spawn_blocking(open);
        #[cfg(not(target_os = "windows"))]
        open();
    }
}

#[tauri::command]
pub fn get_desktop_entries(app: AppHandle) -> Result<DesktopEntries, String> {
    read(&path(&app)?)
}

#[tauri::command]
pub async fn set_desktop_entry(
    window: tauri::WebviewWindow,
    entry: DesktopEntry,
    enabled: bool,
) -> Result<DesktopEntries, String> {
    if window.label() != "main" {
        return Err("请在设置中修改桌面入口".into());
    }
    let app = window.app_handle().clone();
    let update = move || {
        let path = path(&app)?;
        let mut settings = read(&path)?;
        let (label, flag) = match entry {
            DesktopEntry::Island => ("island", &mut settings.island),
            DesktopEntry::PetOnStartup => ("pet", &mut settings.pet_on_startup),
        };
        *flag = enabled;
        // A pet temporarily opened with its shortcut may differ from its startup preference.
        let was_visible = app
            .get_webview_window(label)
            .is_some_and(|w| w.is_visible().unwrap_or(false));
        entry.show(&app, enabled)?;
        if let Err(error) = save(&path, settings) {
            let _ = entry.show(&app, was_visible);
            return Err(error);
        }
        Ok(settings)
    };
    #[cfg(target_os = "macos")]
    return crate::main_window_control::run_serialized(window.app_handle(), update).await;
    #[cfg(not(target_os = "macos"))]
    update()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn optional_entries_do_not_create_windows_by_default() {
        let dir = tempfile::tempdir().unwrap();
        let prefs = read(&dir.path().join("missing.json")).unwrap();
        assert!(!prefs.pet_on_startup && !prefs.island);
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let windows = config["app"]["windows"].as_array().unwrap();
        let pet = windows.iter().find(|w| w["label"] == "pet").unwrap();
        assert_eq!(pet["create"], false);
        assert!(!windows.iter().any(|w| w["label"] == "island"));
    }

    #[test]
    fn startup_choices_are_independent_and_persist_locally() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings/desktop-entries.json");
        let mut settings: DesktopEntries = serde_json::from_str(r#"{"island":true}"#).unwrap();
        assert!(settings.island && !settings.pet_on_startup);
        save(&path, settings).unwrap();
        assert_eq!(read(&path).unwrap(), settings);
        settings.pet_on_startup = true;
        save(&path, settings).unwrap();
        assert_eq!(read(&path).unwrap(), settings);
        assert_eq!(
            serde_json::to_value(settings).unwrap()["petOnStartup"],
            true
        );
    }
}
