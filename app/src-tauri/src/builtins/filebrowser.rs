use serde::Serialize;
use std::{
    fs,
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};
use tauri::Manager;

#[derive(Serialize)]
pub struct Entry {
    name: String,
    path: String,
    directory: bool,
    size: Option<u64>,
    modified: Option<u64>,
}
#[derive(Serialize)]
pub struct Listing {
    path: String,
    parent: Option<String>,
    entries: Vec<Entry>,
    skipped: usize,
}

fn list(path: &Path) -> Result<Listing, String> {
    let mut entries = Vec::new();
    let mut skipped = 0;
    for item in fs::read_dir(path).map_err(|e| format!("无法读取目录 {} · {e}", path.display()))?
    {
        let Ok(item) = item else {
            skipped += 1;
            continue;
        };
        let Ok(name) = item.file_name().into_string() else {
            skipped += 1;
            continue;
        };
        let file = item.path();
        let meta = fs::metadata(&file).ok();
        entries.push(Entry {
            path: file.to_string_lossy().into_owned(),
            name,
            directory: meta.as_ref().is_some_and(|m| m.is_dir()),
            size: meta.as_ref().filter(|m| m.is_file()).map(|m| m.len()),
            modified: meta
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|t| t.as_secs()),
        });
    }
    Ok(Listing {
        path: path.to_string_lossy().into_owned(),
        parent: path.parent().map(|p| p.to_string_lossy().into_owned()),
        entries,
        skipped,
    })
}

#[tauri::command]
pub async fn file_browser_list(app: tauri::AppHandle, folder: String) -> Result<Listing, String> {
    let path = PathBuf::from(&folder);
    let home = || app.path().home_dir().map_err(|e| e.to_string());
    let path = if folder.is_empty() || folder == "~" {
        home()?
    } else if let Ok(tail) = path.strip_prefix("~") {
        home()?.join(tail)
    } else if path.is_absolute() {
        path
    } else {
        return Err("请输入绝对路径或以 ~/ 开头的路径".into());
    };
    tauri::async_runtime::spawn_blocking(move || {
        if path.components().any(|c| c == Component::ParentDir) {
            list(&fs::canonicalize(path).map_err(|e| e.to_string())?)
        } else {
            list(&path)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn file_browser_quicklook(path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if !Path::new(&path).is_absolute() || !Path::new(&path).is_file() {
            return Err("请选择可预览的本地文件".into());
        }
        tauri::async_runtime::spawn_blocking(move || {
            let status = std::process::Command::new("/usr/bin/qlmanage")
                .args(["-p", &path])
                .stdout(std::process::Stdio::null())
                .status()
                .map_err(|e| e.to_string())?;
            if status.success() {
                Ok(())
            } else {
                Err("系统快速查看未能打开文件".into())
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        Err("系统快速查看仅在 macOS 可用".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lists_one_level_with_hidden_files_and_metadata_without_a_project() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir(tmp.path().join("node_modules")).unwrap();
        fs::write(tmp.path().join("node_modules/inner"), "inner").unwrap();
        fs::write(tmp.path().join(".hidden"), "abc").unwrap();
        let listing = list(tmp.path()).unwrap();
        assert_eq!(listing.entries.len(), 2);
        assert!(listing
            .entries
            .iter()
            .any(|e| e.name == ".hidden" && e.size == Some(3)));
        assert!(listing
            .entries
            .iter()
            .any(|e| e.directory && e.name == "node_modules"));
        assert_eq!(
            listing.parent.as_deref(),
            tmp.path().parent().unwrap().to_str()
        );
        assert!(list(&tmp.path().join("missing")).is_err());
    }
}
