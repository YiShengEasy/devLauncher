use crate::{config, window_pinning};
use std::fs;
use std::path::PathBuf;
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize};

#[derive(Clone, Copy, Debug, serde::Deserialize)]
pub struct EntryWindowPosition {
    pub x: i32,
    pub y: i32,
}

const PET_ACTION_EVENT: &str = "pet-action-state";
const PET_CODEX_STATUS_EVENT: &str = "pet-codex-status";

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
pub struct PetCodexStatusPayload {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

fn pet_mcp_inbox_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(data_dir.join("pet-mcp-events.jsonl"))
}

fn is_valid_pet_codex_status(status: &str) -> bool {
    matches!(
        status,
        "idle" | "thinking" | "working" | "waiting" | "success" | "error" | "disconnected"
    )
}

fn normalize_pet_codex_payload(payload: PetCodexStatusPayload) -> Option<PetCodexStatusPayload> {
    if !is_valid_pet_codex_status(&payload.status) {
        return None;
    }
    let message = payload
        .message
        .map(|value| value.trim().chars().take(60).collect::<String>())
        .filter(|value| !value.is_empty());
    Some(PetCodexStatusPayload {
        status: payload.status,
        message,
    })
}

#[cfg(target_os = "macos")]
fn ns_window(win: &tauri::WebviewWindow) -> Result<&objc2_app_kit::NSWindow, String> {
    use objc2_app_kit::NSWindow;

    let ns_window = win.ns_window().map_err(|e| e.to_string())? as *mut NSWindow;
    (unsafe { ns_window.as_ref() }).ok_or_else(|| "entry ns_window is null".to_string())
}

#[cfg(target_os = "macos")]
fn prepare_entry_window_for_current_space(win: &tauri::WebviewWindow) -> Result<(), String> {
    use objc2_app_kit::NSWindowCollectionBehavior;

    win.set_visible_on_all_workspaces(true)
        .map_err(|e| e.to_string())?;

    let ns_window = ns_window(win)?;
    let behavior = ns_window.collectionBehavior()
        | NSWindowCollectionBehavior::CanJoinAllSpaces
        | NSWindowCollectionBehavior::FullScreenAuxiliary
        | NSWindowCollectionBehavior::Stationary;
    ns_window.setCollectionBehavior(behavior);

    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn prepare_entry_window_for_current_space(_win: &tauri::WebviewWindow) -> Result<(), String> {
    Ok(())
}

fn focus_entry_window(win: &tauri::WebviewWindow) -> Result<(), String> {
    if cfg!(target_os = "macos") && win.label() == "pet" {
        return Ok(());
    }
    win.set_focus().map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn show_entry_window(win: &tauri::WebviewWindow) -> Result<(), String> {
    ns_window(win)?.orderFrontRegardless();
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn show_entry_window(win: &tauri::WebviewWindow) -> Result<(), String> {
    win.show().map_err(|e| e.to_string())
}

fn show_window(app: &tauri::AppHandle, label: &str) -> Result<(), String> {
    let win = app
        .get_webview_window(label)
        .ok_or_else(|| format!("window not found: {}", label))?;
    let _ = window_pinning::apply_window_pin_state(app, label);
    prepare_entry_window_for_current_space(&win)?;
    show_entry_window(&win)?;
    win.unminimize().map_err(|e| e.to_string())?;
    focus_entry_window(&win)?;
    Ok(())
}

fn is_window_center_on_screen(
    app: &tauri::AppHandle,
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
) -> bool {
    let center_x = position.x + (size.width / 2) as i32;
    let center_y = position.y + (size.height / 2) as i32;

    let Ok(monitors) = app.available_monitors() else {
        return true;
    };

    monitors.iter().any(|monitor| {
        let area = monitor.work_area();
        let x1 = area.position.x;
        let y1 = area.position.y;
        let x2 = x1 + area.size.width as i32;
        let y2 = y1 + area.size.height as i32;
        center_x >= x1 && center_x <= x2 && center_y >= y1 && center_y <= y2
    })
}

pub fn restore_main_window(app: &tauri::AppHandle) -> Result<(), String> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| "window not found: main".to_string())?;

    let _ = window_pinning::apply_window_pin_state(app, "main");
    prepare_entry_window_for_current_space(&win)?;
    show_entry_window(&win)?;
    win.unminimize().map_err(|e| e.to_string())?;

    let should_center = match (win.outer_position(), win.outer_size()) {
        (Ok(position), Ok(size)) => !is_window_center_on_screen(app, position, size),
        _ => true,
    };
    if should_center {
        win.center().map_err(|e| e.to_string())?;
    }

    win.set_focus().map_err(|e| e.to_string())?;
    Ok(())
}

fn set_position_if_present(
    app: &tauri::AppHandle,
    label: &str,
    position: Option<EntryWindowPosition>,
) -> Result<(), String> {
    let Some(position) = position else {
        return Ok(());
    };
    let win = app
        .get_webview_window(label)
        .ok_or_else(|| format!("window not found: {}", label))?;
    win.set_position(tauri::PhysicalPosition::new(position.x, position.y))
        .map_err(|e| e.to_string())
}

fn hide_window_if_present(app: &tauri::AppHandle, label: &str) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(label) {
        if label == "pet" {
            // Stop the sprite timers and Codex polling along with this optional window.
            return win.destroy().map_err(|e| e.to_string());
        }
        win.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub(crate) fn hide_primary_entry_windows(app: &tauri::AppHandle) -> Result<(), String> {
    hide_window_if_present(app, "main")?;
    hide_window_if_present(app, "pet")?;
    hide_window_if_present(app, "search")
}

pub fn set_pet_action(app: &tauri::AppHandle, action: &str) {
    let _ = app.emit(PET_ACTION_EVENT, action);
}

#[tauri::command]
pub fn set_pet_codex_status(
    app: tauri::AppHandle,
    payload: PetCodexStatusPayload,
) -> Result<(), String> {
    let config = config::load_config(app.clone())?;
    if !config.pet.codex.enabled {
        return Ok(());
    }
    let Some(payload) = normalize_pet_codex_payload(payload) else {
        return Err("invalid pet Codex status".to_string());
    };
    app.emit(PET_CODEX_STATUS_EVENT, payload)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn take_pet_mcp_events(app: tauri::AppHandle) -> Result<Vec<PetCodexStatusPayload>, String> {
    let path = pet_mcp_inbox_path(&app)?;
    let config = config::load_config(app)?;

    if !config.pet.codex.enabled {
        let _ = fs::remove_file(path);
        return Ok(Vec::new());
    }

    if !path.exists() {
        return Ok(Vec::new());
    }

    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(&path);

    Ok(content
        .lines()
        .rev()
        .take(20)
        .filter_map(|line| serde_json::from_str::<PetCodexStatusPayload>(line).ok())
        .filter_map(normalize_pet_codex_payload)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect())
}

pub(crate) fn set_pet_visible(app: &tauri::AppHandle, visible: bool) -> Result<(), String> {
    if visible {
        show_pet_window(app.clone(), None)
    } else {
        hide_window_if_present(app, "pet")
    }
}

fn toggle_window(app: tauri::AppHandle, label: &str) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(label) {
        if win.is_visible().unwrap_or(false) {
            win.hide().map_err(|e| e.to_string())?;
        } else {
            let _ = window_pinning::apply_window_pin_state(&app, label);
            prepare_entry_window_for_current_space(&win)?;
            show_entry_window(&win)?;
            focus_entry_window(&win)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn toggle_search_window(app: tauri::AppHandle) -> Result<(), String> {
    toggle_window(app, "search")
}

#[tauri::command]
pub fn show_search_window(app: tauri::AppHandle) -> Result<(), String> {
    show_window(&app, "search")
}

#[cfg_attr(target_os = "windows", tauri::command(async))]
#[cfg_attr(not(target_os = "windows"), tauri::command)]
pub fn show_pet_window(
    app: tauri::AppHandle,
    position: Option<EntryWindowPosition>,
) -> Result<(), String> {
    if app.get_webview_window("pet").is_none() {
        let config = app
            .config()
            .app
            .windows
            .iter()
            .find(|window| window.label == "pet")
            .ok_or("找不到桌宠窗口配置")?;
        tauri::WebviewWindowBuilder::from_config(&app, config)
            .and_then(|builder| builder.build())
            .map_err(|error| error.to_string())?;
    }
    set_position_if_present(&app, "pet", position)?;
    show_window(&app, "pet")
}

#[tauri::command]
pub fn show_keyboard_window(
    app: tauri::AppHandle,
    position: Option<EntryWindowPosition>,
) -> Result<(), String> {
    set_position_if_present(&app, "main", position)?;
    restore_main_window(&app)
}

#[cfg_attr(target_os = "windows", tauri::command(async))]
#[cfg_attr(not(target_os = "windows"), tauri::command)]
pub fn switch_to_pet_mode(
    app: tauri::AppHandle,
    position: Option<EntryWindowPosition>,
) -> Result<(), String> {
    show_pet_window(app.clone(), position)?;
    hide_window_if_present(&app, "main")
}

#[tauri::command]
pub fn switch_to_keyboard_mode(
    app: tauri::AppHandle,
    position: Option<EntryWindowPosition>,
) -> Result<(), String> {
    show_keyboard_window(app, position)
}

#[cfg_attr(target_os = "windows", tauri::command(async))]
#[cfg_attr(not(target_os = "windows"), tauri::command)]
pub fn toggle_pet_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("pet") {
        if win.is_visible().unwrap_or(false) {
            return set_pet_visible(&app, false);
        }
    }
    set_pet_action(&app, "cozy");
    show_pet_window(app, None)
}

pub fn toggle_keyboard_window(app: tauri::AppHandle) -> Result<(), String> {
    crate::main_window_control::dispatch(&app, crate::main_window_control::MainWindowAction::Toggle)
}
