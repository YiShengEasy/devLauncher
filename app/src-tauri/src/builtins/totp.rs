use std::path::PathBuf;
use tauri::{Emitter, Manager, WebviewWindow};

mod storage;
pub(crate) use storage::{for_upload, write_tokens, Token, FILE};
pub use storage::{Change, Codes, Snapshot};

#[cfg(test)]
pub(crate) fn test_codes_from_path(path: &std::path::Path) -> Result<Codes, String> {
    storage::codes(path)
}

fn path(window: &WebviewWindow, visible: bool) -> Result<PathBuf, String> {
    if window.label() != "totp" || (visible && !window.is_visible().unwrap_or(false)) {
        return Err("请先打开令牌生成器".into());
    }
    token_file(window)
}

fn token_file(window: &WebviewWindow) -> Result<PathBuf, String> {
    window
        .path()
        .app_data_dir()
        .map(|dir| dir.join(FILE))
        .map_err(|_| "无法访问令牌存储目录".into())
}

// The macOS island remains visible even when collapsed. Its passive window
// is never focused. Check logical points so Retina displays behave identically.
fn require_island(window: &WebviewWindow, code: bool) -> Result<(), String> {
    let available = window.label() == "island"
        && window.is_visible().unwrap_or(false)
        && !window.is_minimized().unwrap_or(true)
        && window
            .inner_size()
            .ok()
            .zip(window.scale_factor().ok())
            .is_some_and(|(size, scale)| {
                let height = size.to_logical::<u32>(scale).height;
                // Initial list loading may race the dock-to-shelf resize.
                if code {
                    height == u32::from(crate::island::SHELF_HEIGHT)
                } else {
                    height >= 116
                }
            });
    if !available {
        return Err("请先展开灵动岛令牌预览".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn island_totp_tokens(window: WebviewWindow) -> Result<Snapshot, String> {
    require_island(&window, false)?;
    let file = token_file(&window)?;
    tauri::async_runtime::spawn_blocking(move || storage::island_snapshot(&file))
        .await
        .map_err(|_| "无法加载令牌".to_string())?
}

#[derive(serde::Serialize)]
pub struct IslandCode {
    step: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
}

fn deliver_code(
    seed: &[u8],
    copy: bool,
    write: impl FnOnce(String) -> Result<(), String>,
) -> Result<IslandCode, String> {
    let (step, code) = storage::current_code(seed)?;
    let code = if copy {
        write(code)?;
        None
    } else {
        Some(code)
    };
    Ok(IslandCode { step, code })
}

#[tauri::command]
pub async fn island_totp_code(
    window: WebviewWindow,
    id: String,
    revision: String,
    copy: bool,
) -> Result<IslandCode, String> {
    require_island(&window, true)?;
    let file = token_file(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let seed = storage::selected_seed(&file, &id, &revision)?;
        // The user may have dismissed the panel during disk/keychain access.
        require_island(&window, true)?;
        deliver_code(&seed, copy, |text| {
            super::clipboard::set_clipboard_text(window.state(), text, Some(true))
        })
    })
    .await
    .map_err(|_| "无法计算动态码".to_string())?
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
    let snapshot =
        tauri::async_runtime::spawn_blocking(move || storage::change(&file, &revision, change))
            .await
            .map_err(|_| "无法保存令牌".to_string())??;
    let _ = window.emit_to("island", "island-totp-changed", ());
    Ok(snapshot)
}

#[tauri::command(async)]
pub fn show_totp_window(app: tauri::AppHandle) -> Result<(), String> {
    super::open_tool(&app, "totp", false)
}

#[tauri::command(async)]
pub fn toggle_totp_window(app: tauri::AppHandle) -> Result<(), String> {
    super::open_tool(&app, "totp", true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn island_list_uses_labels_only_including_legacy_keychain_records() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(FILE);
        let blank = storage::island_snapshot(&file).unwrap();
        assert_eq!(
            serde_json::to_value(blank).unwrap()["tokens"],
            serde_json::json!([])
        );
        fs::write(&file, br#"{"version":1,"tokens":[{"id":"a","name":"A","account":"0123456789abcdef0123456789abcdef"}]}"#).unwrap();
        let list = serde_json::to_value(storage::island_snapshot(&file).unwrap()).unwrap();
        assert_eq!(list["tokens"], serde_json::json!([{"id":"a","name":"A"}]));
        fs::write(&file, br#"[{"id":"a","name":"A","secret":"MZXW6YTB"},{"id":"b","name":"B","secret":"MZXW6YTBMZXW6YTB"}]"#).unwrap();
        let list = serde_json::to_value(storage::island_snapshot(&file).unwrap()).unwrap();
        assert_eq!(
            list,
            serde_json::to_value(storage::load(&file).unwrap()).unwrap()
        );
        let rev = list["revision"].as_str().unwrap();
        assert!(storage::selected_seed(&file, "missing", rev).is_err());
        assert_eq!(
            &**storage::selected_seed(&file, "a", rev).unwrap(),
            b"fooba"
        );
        fs::write(
            &file,
            br#"[{"id":"a","name":"A","secret":"MZXW6YTBMZXW6YTB"}]"#,
        )
        .unwrap();
        assert!(storage::selected_seed(&file, "a", rev).is_err());
    }

    #[test]
    fn island_copy_returns_only_step_and_reveal_never_writes() {
        let seed = b"12345678901234567890";
        let copied = deliver_code(seed, true, |value| {
            assert_eq!(value.len(), 6);
            assert!(value.bytes().all(|c| c.is_ascii_digit()));
            Ok(())
        })
        .unwrap();
        assert_eq!(
            serde_json::to_value(&copied).unwrap(),
            serde_json::json!({"step": copied.step})
        );
        assert!(deliver_code(seed, true, |_| Err("failed".into())).is_err());
        let revealed = deliver_code(seed, false, |_| panic!("unexpected copy")).unwrap();
        assert_eq!(revealed.code.unwrap().len(), 6);
    }
}
