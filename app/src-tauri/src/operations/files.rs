use super::{data_path, read, OperationsState};
use crate::builtins::projectconfigs::{self, ProjectConfigContent, ProjectConfigSaveResult};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
};
use tauri::Manager;

const LIMIT: usize = 2000;
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    name: String,
    path: String,
    directory: bool,
    size: u64,
}
#[derive(Serialize)]
pub struct DirectoryListing {
    entries: Vec<FileEntry>,
    truncated: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Backup {
    id: String,
    size: u64,
}

#[derive(Serialize)]
pub struct FileContent {
    root: String,
    #[serde(flatten)]
    content: ProjectConfigContent,
}

fn root_for(app: &tauri::AppHandle, project_id: &str) -> Result<PathBuf, String> {
    let project = read(&data_path(app)?)?
        .projects
        .into_iter()
        .find(|p| p.id == project_id)
        .ok_or("项目不存在")?;
    if project.local_directory.is_empty() {
        return Err("请先选择项目目录".into());
    }
    let root = Path::new(&project.local_directory)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    if !root.is_dir() {
        return Err("项目目录不可用".into());
    }
    Ok(root)
}

// Refuse links and parent traversal, including links that resolve inside the root.
fn confined(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let mut path = root.to_path_buf();
    for component in Path::new(relative).components() {
        match component {
            Component::Normal(name) => {
                path.push(name);
                let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
                if meta.file_type().is_symlink() {
                    return Err("文件工具不跟随符号链接".into());
                }
            }
            _ => return Err("文件路径必须位于项目目录内".into()),
        }
    }
    if !path
        .canonicalize()
        .map_err(|e| e.to_string())?
        .starts_with(root)
    {
        return Err("目录越界".into());
    }
    Ok(path)
}

fn list_directory(root: &Path, relative: &str) -> Result<DirectoryListing, String> {
    let directory = confined(root, relative)?;
    let mut entries = Vec::new();
    let mut truncated = false;
    for entry in fs::read_dir(directory).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        if kind.is_symlink() || (!kind.is_file() && !kind.is_dir()) {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if entries.len() == LIMIT {
            truncated = true;
            break;
        }
        let path = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        entries.push(FileEntry {
            name,
            path,
            directory: kind.is_dir(),
            size: entry.metadata().map_err(|e| e.to_string())?.len(),
        });
    }
    entries.sort_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(DirectoryListing { entries, truncated })
}

fn backup_directory(base: &Path, root: &Path, file: &str) -> PathBuf {
    let key = format!("{}\0{}", root.display(), file);
    base.join(format!("{:x}", Sha256::digest(key.as_bytes())))
}

fn write_backup(base: &Path, root: &Path, file: &str, content: &str) -> Result<(), String> {
    let directory = backup_directory(base, root, file);
    fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    let id = format!(
        "{}-{:016x}.bak",
        chrono::Utc::now().timestamp_millis(),
        rand::random::<u64>()
    );
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = options
        .open(directory.join(id))
        .map_err(|e| e.to_string())?;
    out.write_all(content.as_bytes())
        .map_err(|e| e.to_string())?;
    out.sync_all().map_err(|e| e.to_string())
}

fn backup_base(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("operations-backups"))
}

#[tauri::command]
pub async fn operations_files_list(
    app: tauri::AppHandle,
    project_id: String,
    directory: String,
) -> Result<DirectoryListing, String> {
    let root = root_for(&app, &project_id)?;
    tauri::async_runtime::spawn_blocking(move || list_directory(&root, &directory))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn operations_config_read(
    app: tauri::AppHandle,
    project_id: String,
    file: String,
) -> Result<FileContent, String> {
    let root = root_for(&app, &project_id)?;
    confined(&root, &file)?;
    let root = root.to_string_lossy().into_owned();
    let content = projectconfigs::read_project_config(root.clone(), file).await?;
    Ok(FileContent { root, content })
}

async fn save(
    base: PathBuf,
    root: PathBuf,
    file: String,
    content: String,
    expected_hash: String,
) -> Result<ProjectConfigSaveResult, String> {
    confined(&root, &file)?;
    let root_text = root.to_string_lossy().into_owned();
    projectconfigs::validate_project_config(root_text.clone(), file.clone(), content.clone())
        .await?;
    let previous = projectconfigs::read_project_config(root_text.clone(), file.clone()).await?;
    if previous.content_hash != expected_hash {
        return Err("文件已被其他程序修改，请重新加载".into());
    }
    let backup_file = file.clone();
    tauri::async_runtime::spawn_blocking(move || {
        write_backup(&base, &root, &backup_file, &previous.content)
    })
    .await
    .map_err(|e| e.to_string())??;
    projectconfigs::save_project_config(root_text, file, content, expected_hash).await
}

#[tauri::command]
pub async fn operations_config_save(
    app: tauri::AppHandle,
    project_id: String,
    file: String,
    content: String,
    expected_hash: String,
    expected_root: String,
) -> Result<ProjectConfigSaveResult, String> {
    let state = app.state::<OperationsState>();
    let _guard = state.gate.lock().await;
    let root = root_for(&app, &project_id)?;
    if root.to_string_lossy() != expected_root {
        return Err("项目目录已变化，请重新打开文件工具".into());
    }
    save(backup_base(&app)?, root, file, content, expected_hash).await
}

#[tauri::command]
pub async fn operations_config_backups(
    app: tauri::AppHandle,
    project_id: String,
    file: String,
) -> Result<Vec<Backup>, String> {
    let root = root_for(&app, &project_id)?;
    confined(&root, &file)?;
    let directory = backup_directory(&backup_base(&app)?, &root, &file);
    tauri::async_runtime::spawn_blocking(move || {
        let mut backups = Vec::new();
        let entries = match fs::read_dir(directory) {
            Ok(v) => v,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(backups),
            Err(e) => return Err(e.to_string()),
        };
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.file_type().map_err(|e| e.to_string())?.is_file() {
                backups.push(Backup {
                    id: entry.file_name().to_string_lossy().into_owned(),
                    size: entry.metadata().map_err(|e| e.to_string())?.len(),
                });
            }
        }
        backups.sort_by(|a, b| b.id.cmp(&a.id));
        Ok(backups)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn backup_text(base: &Path, root: &Path, file: &str, backup_id: &str) -> Result<String, String> {
    if !backup_id.ends_with(".bak") || backup_id.contains(['/', '\\']) {
        return Err("无效备份 ID".into());
    }
    let base = backup_directory(base, root, file);
    let path = confined(&base, backup_id)?;
    if fs::metadata(&path).map_err(|e| e.to_string())?.len() > 1024 * 1024 {
        return Err("备份超过 1 MB".into());
    }
    fs::read_to_string(path).map_err(|e| e.to_string())
}

// Compare only assignment names. Neither secrets nor fragments of their values leave this function.
fn env_changes(before: &str, after: &str) -> Vec<String> {
    use std::collections::BTreeMap;
    fn fields(text: &str) -> BTreeMap<&str, &str> {
        text.lines()
            .filter_map(|line| {
                let (name, value) = line.trim().split_once('=')?;
                let name = name.trim().strip_prefix("export ").unwrap_or(name).trim();
                let valid = name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                    && name.len() <= 128
                    && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
                valid.then_some((name, value))
            })
            .collect()
    }
    let a = fields(before);
    let b = fields(after);
    let mut diff = Vec::new();
    for (name, value) in &a {
        match b.get(name) {
            None => diff.push(format!("- {name}")),
            Some(next) if next != value => diff.push(format!("~ {name}")),
            _ => {}
        }
    }
    diff.extend(
        b.keys()
            .filter(|name| !a.contains_key(**name))
            .map(|name| format!("+ {name}")),
    );
    diff
}

#[tauri::command]
pub async fn operations_env_changes(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    project_id: String,
    file: String,
    backup_id: String,
    expected_hash: String,
    expected_root: String,
) -> Result<Vec<String>, String> {
    if window.label() != "operations"
        || !Path::new(&file)
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s == ".env" || s.starts_with(".env."))
    {
        return Err("请选择项目环境文件".into());
    }
    let base = backup_base(&app)?;
    let current = operations_config_read(app, project_id, file.clone()).await?;
    if current.root != expected_root || current.content.content_hash != expected_hash {
        return Err("文件已变化，请重新加载".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let backup = backup_text(&base, Path::new(&current.root), &file, &backup_id)?;
        Ok(env_changes(&backup, &current.content.content))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn operations_config_restore(
    app: tauri::AppHandle,
    project_id: String,
    file: String,
    backup_id: String,
    expected_hash: String,
    expected_root: String,
) -> Result<ProjectConfigSaveResult, String> {
    let state = app.state::<OperationsState>();
    let _guard = state.gate.lock().await;
    let root = root_for(&app, &project_id)?;
    if root.to_string_lossy() != expected_root {
        return Err("项目目录已变化，请重新打开文件工具".into());
    }
    let content = backup_text(&backup_base(&app)?, &root, &file, &backup_id)?;
    save(backup_base(&app)?, root, file, content, expected_hash).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn env_compare_never_returns_values() {
        assert_eq!(
            env_changes(
                "OLD=hello\nexport TOKEN=secret\nA=same",
                "TOKEN=new\nA=same\nNEW=yes"
            ),
            ["- OLD", "~ TOKEN", "+ NEW"]
        );
    }
    #[tokio::test]
    async fn save_and_restore_preserve_versions_and_refuse_conflicts() {
        let dir = tempfile::tempdir().unwrap();
        let base = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let name = "config.json";
        fs::write(root.join(name), "{\"v\":1}").unwrap();
        let original =
            projectconfigs::read_project_config(root.to_string_lossy().into_owned(), name.into())
                .await
                .unwrap();
        assert!(save(
            base.path().into(),
            root.clone(),
            name.into(),
            "invalid".into(),
            original.content_hash.clone()
        )
        .await
        .is_err());
        assert!(fs::read_dir(base.path()).unwrap().next().is_none());
        let saved = save(
            base.path().into(),
            root.clone(),
            name.into(),
            "{\"v\":2}".into(),
            original.content_hash.clone(),
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(root.join(name)).unwrap(), "{\"v\":2}");
        let versions = backup_directory(base.path(), &root, name);
        let backup = fs::read_dir(&versions)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let content = fs::read_to_string(&backup).unwrap();
        assert_eq!(content, original.content);
        assert!(save(
            base.path().into(),
            root.clone(),
            name.into(),
            content.clone(),
            original.content_hash
        )
        .await
        .is_err());
        save(
            base.path().into(),
            root.clone(),
            name.into(),
            content.clone(),
            saved.content_hash,
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(root.join(name)).unwrap(), content);
        assert_eq!(fs::read_dir(versions).unwrap().count(), 2);
        assert!(save(
            base.path().into(),
            root,
            name.into(),
            "x".repeat(1024 * 1024 + 1),
            "unused".into()
        )
        .await
        .is_err());
    }
    #[test]
    fn browser_rejects_escape_and_lists_folders_first() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::write(root.join("a.json"), "{}").unwrap();
        fs::create_dir(root.join("z")).unwrap();
        let items = list_directory(&root, "").unwrap();
        assert!(items.entries[0].directory);
        assert_eq!(items.entries.len(), 2);
        assert!(confined(&root, "../elsewhere").is_err());
        assert!(confined(&root, "/etc/passwd").is_err());
    }
    #[test]
    fn backup_preserves_original_and_scopes_by_root_and_file() {
        let base = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        write_backup(base.path(), root.path(), "config.json", "{\"v\":1}").unwrap();
        let directory = backup_directory(base.path(), root.path(), "config.json");
        let file = fs::read_dir(&directory)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert_eq!(fs::read_to_string(&file).unwrap(), "{\"v\":1}");
        assert_ne!(
            directory,
            backup_directory(base.path(), root.path(), "other.json")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
    #[cfg(unix)]
    #[test]
    fn symlinks_are_not_followed_or_listed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::os::unix::fs::symlink("/tmp", root.join("link")).unwrap();
        assert!(confined(&root, "link").is_err());
        assert!(list_directory(&root, "").unwrap().entries.is_empty());
    }
}
