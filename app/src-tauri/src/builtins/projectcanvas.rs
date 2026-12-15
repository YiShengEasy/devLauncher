//! Local filesystem access for the project canvas. Layouts belong to the UI.
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::Path;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[derive(Serialize)]
pub struct CanvasEntry {
    name: String,
    path: String,
    directory: bool,
}

#[derive(Serialize)]
pub struct CanvasLocation {
    path: String,
    cwd: String,
    directory: bool,
}

fn absolute_path(path: &str) -> Result<&Path, String> {
    let path = Path::new(path);
    if path.is_absolute() {
        Ok(path)
    } else {
        Err("请选择完整的本地路径".into())
    }
}

fn text(path: &Path) -> Result<String, String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| "路径无法显示为 UTF-8".into())
}

fn location(path: &str) -> Result<CanvasLocation, String> {
    let path = absolute_path(path)?;
    let metadata = fs::metadata(path).map_err(|e| format!("原件不可访问：{e}"))?;
    let directory = metadata.is_dir();
    if !directory && !metadata.is_file() {
        return Err("请选择文件或文件夹".into());
    }
    let cwd = if directory {
        path
    } else {
        path.parent().ok_or("文件没有父目录")?
    };
    Ok(CanvasLocation {
        path: text(path)?,
        cwd: text(cwd)?,
        directory,
    })
}

fn children(folder: &str) -> Result<Vec<CanvasEntry>, String> {
    let mut result = Vec::new();
    for child in fs::read_dir(absolute_path(folder)?).map_err(|e| format!("目录不可读取：{e}"))?
    {
        let child = child.map_err(|e| e.to_string())?;
        let name = match child.file_name().into_string() {
            Ok(name) => name,
            Err(_) => continue,
        };
        let kind = child.file_type().map_err(|e| e.to_string())?;
        if name == ".DS_Store"
            || (kind.is_dir()
                && matches!(
                    name.as_str(),
                    ".git" | "node_modules" | "target" | "dist" | "build" | ".venv"
                ))
        {
            continue;
        }
        // Do not traverse symlinks while expanding the tree (including cycles).
        if kind.is_file() || kind.is_dir() {
            result.push(CanvasEntry {
                path: text(&child.path())?,
                name,
                directory: kind.is_dir(),
            });
        }
    }
    result.sort_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(result)
}

// File overview visits the full directory tree, independently of canvas pagination.
fn inventory(
    roots: Vec<String>,
    current: impl Fn() -> bool,
    mut send: impl FnMut(Vec<CanvasEntry>) -> Result<(), String>,
) -> Result<usize, String> {
    use std::collections::{HashSet, VecDeque};
    let mut folders = VecDeque::new();
    let mut visited = HashSet::new();
    let mut batch = Vec::with_capacity(512);
    let mut skipped = 0;
    for root in roots {
        let path = absolute_path(&root)?;
        match fs::metadata(path) {
            Ok(meta) if meta.is_dir() || meta.is_file() => {
                if visited.insert(root.clone()) {
                    if meta.is_dir() {
                        folders.push_back(root.clone());
                    }
                    batch.push(CanvasEntry {
                        name: path
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or(&root)
                            .into(),
                        path: root,
                        directory: meta.is_dir(),
                    });
                }
            }
            _ => skipped += 1,
        }
    }
    while let Some(folder) = folders.pop_front() {
        if !current() {
            return Ok(skipped);
        }
        let entries = match fs::read_dir(folder) {
            Ok(entries) => entries,
            Err(_) => {
                skipped += 1;
                continue;
            }
        };
        for entry in entries {
            let Ok(entry) = entry else {
                skipped += 1;
                continue;
            };
            let Ok(kind) = entry.file_type() else {
                skipped += 1;
                continue;
            };
            if !kind.is_dir() && !kind.is_file() && !kind.is_symlink() {
                continue;
            }
            let Ok(name) = entry.file_name().into_string() else {
                skipped += 1;
                continue;
            };
            let Ok(path) = text(&entry.path()) else {
                skipped += 1;
                continue;
            };
            if !visited.insert(path.clone()) {
                continue;
            }
            if kind.is_dir() {
                folders.push_back(path.clone());
            }
            batch.push(CanvasEntry {
                path,
                name,
                directory: kind.is_dir() || (kind.is_symlink() && entry.path().is_dir()),
            });
            if batch.len() >= 512 {
                if !current() {
                    return Ok(skipped);
                }
                send(std::mem::take(&mut batch))?;
            }
        }
    }
    if current() && !batch.is_empty() {
        send(batch)?;
    }
    Ok(skipped)
}

static INVENTORY_ID: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

#[tauri::command]
pub fn project_canvas_stop_inventory(id: String) {
    let mut active = INVENTORY_ID.lock().unwrap();
    if active.as_ref() == Some(&id) {
        *active = None;
    }
}

#[tauri::command]
pub async fn project_canvas_inventory(
    roots: Vec<String>,
    id: String,
    channel: tauri::ipc::Channel<Vec<CanvasEntry>>,
) -> Result<usize, String> {
    *INVENTORY_ID.lock().unwrap() = Some(id.clone());
    tauri::async_runtime::spawn_blocking(move || {
        inventory(
            roots,
            || INVENTORY_ID.lock().unwrap().as_ref() == Some(&id),
            |items| channel.send(items).map_err(|e| e.to_string()),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Default)]
pub struct CanvasMatches {
    items: Vec<CanvasEntry>,
    limited: bool,
    skipped: usize,
}

fn search_names(roots: Vec<String>, query: String, cancelled: impl Fn() -> bool) -> CanvasMatches {
    use std::collections::{HashSet, VecDeque};
    let mut result = CanvasMatches::default();
    let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    if words.is_empty() {
        return result;
    }
    let mut folders = VecDeque::from(roots);
    let mut seen = HashSet::new();
    while let Some(folder) = folders.pop_front() {
        if cancelled() {
            break;
        }
        if !seen.insert(folder.clone()) {
            continue;
        }
        match children(&folder) {
            Ok(entries) => {
                for item in entries {
                    if item.directory {
                        folders.push_back(item.path.clone());
                    }
                    let name = item.name.to_lowercase();
                    if words.iter().all(|word| name.contains(word)) {
                        if result.items.len() == 80 {
                            result.limited = true;
                            return result;
                        }
                        result.items.push(item);
                    }
                }
            }
            Err(_) => result.skipped += 1,
        }
    }
    result
}

#[tauri::command]
pub async fn project_canvas_search(
    roots: Vec<String>,
    query: String,
) -> Result<CanvasMatches, String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static GENERATION: AtomicU64 = AtomicU64::new(0);
    let request = GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
    tauri::async_runtime::spawn_blocking(move || {
        search_names(roots, query, || {
            GENERATION.load(Ordering::Relaxed) != request
        })
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn project_canvas_list(folder: String) -> Result<Vec<CanvasEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || children(&folder))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn project_canvas_location(path: String) -> Result<CanvasLocation, String> {
    tauri::async_runtime::spawn_blocking(move || location(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn show_projectcanvas_window(app: tauri::AppHandle) -> Result<(), String> {
    let window = match app.get_webview_window("projectcanvas") {
        Some(window) => window,
        None => WebviewWindowBuilder::new(
            &app,
            "projectcanvas",
            WebviewUrl::App("index.html?view=projectcanvas".into()),
        )
        .title("DevLauncher 项目画布")
        .inner_size(1180.0, 760.0)
        .min_inner_size(640.0, 460.0)
        .build()
        .map_err(|e| e.to_string())?,
    };
    if let Some(launcher) = app.get_webview_window("main") {
        launcher.hide().map_err(|e| e.to_string())?;
    }
    window.unminimize().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn toggle_projectcanvas_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("projectcanvas") {
        if window.is_focused().unwrap_or(false) {
            return window.hide().map_err(|e| e.to_string());
        }
    }
    show_projectcanvas_window(app)
}

fn create_entry(folder: &str, name: &str, kind: &str) -> Result<CanvasEntry, String> {
    if name.trim().is_empty()
        || name == "."
        || name == ".."
        || name.contains(['/', '\\', '\0'])
        || Path::new(name).file_name() != Some(name.as_ref())
    {
        return Err("请输入单个文件或文件夹名称".into());
    }
    let directory = kind == "folder";
    let path = absolute_path(folder)?.join(name);
    let result = if directory {
        fs::create_dir(&path)
    } else {
        let bytes: &[u8] = match kind {
            "file" if name.to_lowercase().ends_with(".docx") => {
                include_bytes!("canvas-templates/blank.docx")
            }
            "file" if name.to_lowercase().ends_with(".xlsx") => {
                include_bytes!("canvas-templates/blank.xlsx")
            }
            "file" => &[],
            _ => return Err("未知的创建类型".into()),
        };
        // Persist only complete documents, including on a concurrent name collision.
        let mut tmp = tempfile::NamedTempFile::new_in(folder).map_err(|e| e.to_string())?;
        tmp.write_all(bytes).map_err(|e| e.to_string())?;
        tmp.persist_noclobber(&path)
            .map(|_| ())
            .map_err(|e| e.error)
    };
    result.map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            "该名称已存在".to_owned()
        } else {
            e.to_string()
        }
    })?;
    Ok(CanvasEntry {
        name: name.into(),
        path: text(&path)?,
        directory,
    })
}

#[tauri::command]
pub async fn project_canvas_create(
    folder: String,
    name: String,
    kind: String,
) -> Result<CanvasEntry, String> {
    tauri::async_runtime::spawn_blocking(move || create_entry(&folder, &name, &kind))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct CanvasPreview {
    content: String,
    binary: bool,
    truncated: bool,
    size: u64,
}

fn file_preview(path: &str) -> Result<CanvasPreview, String> {
    use std::io::Read;
    let path = absolute_path(path)?;
    let metadata = fs::metadata(path).map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("请选择普通文件".into());
    }
    const LIMIT: usize = 256 * 1024;
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    let truncated = bytes.len() > LIMIT;
    bytes.truncate(LIMIT);
    let mut binary = bytes.contains(&0);
    if let Err(e) = std::str::from_utf8(&bytes) {
        if truncated && e.error_len().is_none() {
            bytes.truncate(e.valid_up_to());
        } else {
            binary = true;
        }
    }
    let content = if binary {
        bytes[..bytes.len().min(256)]
            .chunks(16)
            .map(|line| {
                line.iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        String::from_utf8_lossy(&bytes)
            .trim_start_matches('\u{feff}')
            .to_owned()
    };
    Ok(CanvasPreview {
        content,
        binary,
        truncated: if binary {
            metadata.len() > 256
        } else {
            truncated
        },
        size: metadata.len(),
    })
}

#[tauri::command]
pub async fn project_canvas_preview(path: String) -> Result<CanvasPreview, String> {
    tauri::async_runtime::spawn_blocking(move || file_preview(&path))
        .await
        .map_err(|e| e.to_string())?
}

fn file_runner(path: &str) -> Result<Option<(String, Vec<String>)>, String> {
    let file = absolute_path(path)?;
    let meta = fs::metadata(file).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Ok(None);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 != 0 {
            return Ok(Some((path.into(), vec![])));
        }
    }
    let extension = file
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let interpreter = match extension.as_str() {
        "sh" if cfg!(unix) => "sh",
        "bash" if cfg!(unix) => "bash",
        "zsh" | "command" if cfg!(target_os = "macos") => "zsh",
        "py" => {
            if cfg!(windows) {
                "python"
            } else {
                "python3"
            }
        }
        "js" | "mjs" | "cjs" => "node",
        "rb" => "ruby",
        "pl" => "perl",
        "ps1" => {
            return Ok(Some((
                if cfg!(windows) {
                    "powershell.exe"
                } else {
                    "pwsh"
                }
                .into(),
                vec!["-File".into(), path.into()],
            )))
        }
        "exe" if cfg!(windows) => return Ok(Some((path.into(), vec![]))),
        _ => return Ok(None),
    };
    Ok(Some((interpreter.into(), vec![path.into()])))
}

#[tauri::command]
pub fn project_canvas_runner(path: String) -> Result<Option<(String, Vec<String>)>, String> {
    let spec = file_runner(&path)?;
    #[cfg(target_os = "macos")]
    let spec = spec.map(|(program, args)| {
        // Finder-launched apps have a minimal PATH. Keep the filename in argv
        // while loading the user's login environment for interpreters.
        let mut argv = vec![
            "-lc".into(),
            r#"exec "$@""#.into(),
            "canvas".into(),
            program,
        ];
        argv.extend(args);
        ("/bin/zsh".into(), argv)
    });
    Ok(spec)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn search_reaches_closed_branches_and_distinguishes_same_named_files() {
        let tmp = tempfile::tempdir().unwrap();
        let mut roots = Vec::new();
        for project in ["甲", "乙"] {
            let project = tmp.path().join(project);
            fs::create_dir_all(project.join("资料")).unwrap();
            fs::create_dir_all(project.join("node_modules")).unwrap();
            for dir in ["资料", "node_modules"] {
                fs::write(project.join(dir).join("交付-V2.md"), b"ok").unwrap();
            }
            roots.push(project.to_str().unwrap().to_owned());
        }
        roots.push(roots[0].clone());
        let result = search_names(roots, "v2 交付".into(), || false);
        assert_eq!(result.items.len(), 2);
        assert_ne!(result.items[0].path, result.items[1].path);
        assert_eq!(result.skipped, 0);
    }

    #[cfg(unix)]
    #[test]
    fn previews_and_runs_a_script_from_its_own_directory() {
        use std::process::Command;
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("现场 '记录 $1.sh");
        fs::write(&path, "printf ok > result.txt").unwrap();
        let name = path.to_str().unwrap();
        let preview = file_preview(name).unwrap();
        assert_eq!(preview.content, "printf ok > result.txt");
        assert!(!root.path().join("result.txt").exists());
        let (program, args) = file_runner(name).unwrap().unwrap();
        assert!(Command::new(program)
            .args(args)
            .current_dir(root.path())
            .status()
            .unwrap()
            .success());
        assert_eq!(fs::read(root.path().join("result.txt")).unwrap(), b"ok");
        let md = root.path().join("说明.md");
        fs::write(&md, "# 中文").unwrap();
        assert_eq!(
            file_preview(md.to_str().unwrap()).unwrap().content,
            "# 中文"
        );
        assert!(file_runner(md.to_str().unwrap()).unwrap().is_none());
        fs::write(&md, [0, 255]).unwrap();
        assert!(file_preview(md.to_str().unwrap()).unwrap().binary);
    }
    #[test]
    fn creates_real_entries_and_preserves_existing_files() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().to_str().unwrap();
        let folder = create_entry(root, "新目录", "folder").unwrap();
        for name in ["说明.md", "报告.docx", "清单.xlsx"] {
            let entry = create_entry(&folder.path, name, "file").unwrap();
            let bytes = fs::read(&entry.path).unwrap();
            if name.ends_with(".md") {
                assert!(bytes.is_empty());
            } else {
                assert!(bytes.starts_with(b"PK"));
            }
            fs::write(&entry.path, b"original").unwrap();
            assert!(create_entry(&folder.path, name, "file").is_err());
            assert_eq!(fs::read(entry.path).unwrap(), b"original");
        }
        for name in ["..", ".", "/tmp/outside", "../escape", "a/b", ""] {
            assert!(create_entry(root, name, "file").is_err());
        }
        assert_eq!(children(&folder.path).unwrap().len(), 3);
    }
    #[test]
    fn canvas_preserves_original_bytes_and_resolves_real_working_directory() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        let dir = root.join("项目 A (local)");
        fs::create_dir(&dir).unwrap();
        fs::create_dir(root.join("node_modules")).unwrap();
        let file = dir.join("审查 '记录'.bin");
        let bytes = [0, 1, 0xff, 10, 13, 0];
        fs::write(&file, bytes).unwrap();
        assert_eq!(children(root.to_str().unwrap()).unwrap().len(), 1);
        let item = children(dir.to_str().unwrap()).unwrap().pop().unwrap();
        assert!(!item.directory);
        let resolved = location(&item.path).unwrap();
        assert_eq!(Path::new(&resolved.cwd), dir);
        assert_eq!(
            Path::new(&location(dir.to_str().unwrap()).unwrap().cwd),
            dir
        );
        assert_eq!(fs::read(&file).unwrap(), bytes);
        assert!(location(dir.join("失联").to_str().unwrap()).is_err());
        assert!(location("relative/path").is_err());
    }
}
