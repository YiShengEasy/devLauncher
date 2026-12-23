// File ids only: resolve current library records once, on explicit user action.
use std::{
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{Manager, WebviewWindow};

static EXPORT: Mutex<()> = Mutex::new(());

fn accepts(action: &str, paths: &[PathBuf]) -> bool {
    let n = paths.len();
    if n == 0 || n > 100 {
        return false;
    }
    let all = |kinds: &[&str]| {
        paths.iter().all(|p| {
            p.extension()
                .and_then(|s| s.to_str())
                .is_some_and(|ext| kinds.iter().any(|k| k.eq_ignore_ascii_case(ext)))
        })
    };
    match action {
        "pack" | "rename" => n > 1,
        "pdf-merge" => (2..=32).contains(&n) && all(&["pdf"]),
        "json-compare" => n == 2 && all(&["json"]),
        _ if n != 1 => false,
        "image-compress" | "image-png" | "image-jpeg" | "image-qr" => all(&["png", "jpg", "jpeg"]),
        "video-compress" | "video-gif" | "video-audio" => {
            all(&["mov", "mp4", "m4v", "avi", "mkv", "webm"])
        }
        "pdf-text" | "pdf-split" | "pdf-compress" => all(&["pdf"]),
        "zip-list" | "zip-extract" => all(&["zip"]),
        "json-pretty" | "json-minify" => all(&["json"]),
        "markdown-pdf" => all(&["md", "markdown"]),
        "mysql" | "postgres" => all(&["sql"]),
        "code" | "cursor" | "textedit" => cfg!(target_os = "macos"),
        _ => false,
    }
}

fn text(path: &Path) -> Result<String, String> {
    let mut s = String::new();
    std::fs::File::open(path)
        .and_then(|f| f.take(262145).read_to_string(&mut s))
        .map_err(|_| "Expected UTF-8 text")?;
    if s.len() > 262144 || s.contains('\0') {
        return Err("Expected text up to 256 KiB".into());
    }
    Ok(s)
}

#[tauri::command]
pub async fn run_file_action(
    window: WebviewWindow,
    file_ids: Vec<i64>,
    action: String,
    argument: Option<String>,
) -> Result<String, String> {
    let app = window.app_handle().clone();
    let paths = crate::filehub::action_files(&window, file_ids).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let id = action.as_str();
        if !accepts(id, &paths) {
            return Err("Unsupported file selection".into());
        }
        let path = &paths[0];
        match id {
            "code" | "cursor" | "textedit" => {
                let bundle = match id {
                    "code" => "com.microsoft.VSCode",
                    "cursor" => "com.todesktop.230313mzl4w4u92",
                    _ => "com.apple.TextEdit",
                };
                let status = std::process::Command::new("/usr/bin/open")
                    .args(["-b", bundle, "--"])
                    .arg(path)
                    .status()
                    .map_err(|e| e.to_string())?;
                if !status.success() {
                    return Err("Application unavailable".into());
                }
                return Ok(String::new());
            }
            "mysql" | "postgres" => {
                crate::operations::open_file_target(app, id, text(path)?)?;
                return Ok(String::new());
            }
            "json-compare" => {
                let pair = [text(path)?, text(&paths[1])?];
                return serde_json::to_string(&pair).map_err(|e| e.to_string());
            }
            "video-compress" | "video-gif" | "video-audio" => {
                return crate::file_video::run(id, path)
            }
            _ => {}
        }
        let _guard = EXPORT
            .try_lock()
            .map_err(|_| "Another file task is running")?;
        if id.starts_with("image-") || id.starts_with("pdf-") {
            crate::file_media::run(id, &paths)
        } else {
            crate::file_batch::run(id, &paths, argument.as_deref().unwrap_or(""))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn enforce_type_and_count() {
        let files = [PathBuf::from("a.PDF"), PathBuf::from("b.pdf")];
        assert!(accepts("pdf-merge", &files));
        assert!(!accepts("pdf-text", &files));
        assert!(!accepts("pdf-merge", &files[..1]));
        assert!(!accepts("image-qr", &["a.jpg.exe".into()]));
        assert!(!accepts("shell", &files));
        assert!(!accepts("pack", &[]));
        assert!(!accepts("pack", &vec![files[0].clone(); 101]));
    }
}
