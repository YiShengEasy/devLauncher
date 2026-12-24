//! On-demand local application names for the binding editor.
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
pub struct InstalledApp {
    name: String,
    path: String,
}

#[tauri::command]
pub async fn list_installed_apps(
    window: tauri::WebviewWindow,
) -> Result<Vec<InstalledApp>, String> {
    if !matches!(window.label(), "main" | "operations") {
        return Err("Application picker unavailable in this window".into());
    }
    discover().await
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
async fn discover() -> Result<Vec<InstalledApp>, String> {
    Ok(Vec::new())
}

#[cfg(target_os = "macos")]
async fn discover() -> Result<Vec<InstalledApp>, String> {
    use objc2_foundation::{NSFileManager, NSString};
    use std::path::PathBuf;
    tauri::async_runtime::spawn_blocking(|| {
        objc2::rc::autoreleasepool(|_| {
            let manager = NSFileManager::defaultManager();
            let mut apps = Vec::new();
            let mut roots = vec![
                PathBuf::from("/Applications"),
                PathBuf::from("/System/Applications"),
            ];
            if let Some(home) = std::env::var_os("HOME") {
                roots.push(PathBuf::from(home).join("Applications"));
            }
            for root in roots {
                collect_bundles(&root, 1, &mut apps, &|path| {
                    manager
                        .displayNameAtPath(&NSString::from_str(path))
                        .to_string()
                });
            }
            apps
        })
    })
    .await
    .map_err(|e| e.to_string())
}

// Include Utilities and vendor groups without walking bundle internals, links or the whole disk.
#[cfg(any(target_os = "macos", test))]
fn collect_bundles(
    dir: &std::path::Path,
    depth: u8,
    apps: &mut Vec<InstalledApp>,
    display_name: &impl Fn(&str) -> String,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|kind| kind.is_dir())
            || entry.file_name().to_string_lossy().starts_with('.')
        {
            continue;
        }
        let path = entry.path();
        if path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
        {
            if let Some(path) = path.to_str() {
                let label = display_name(path);
                let name = label.strip_suffix(".app").unwrap_or(&label).to_owned();
                apps.push(InstalledApp {
                    name,
                    path: path.into(),
                });
            }
        } else if depth > 0 {
            collect_bundles(&path, depth - 1, apps, display_name);
        }
    }
}

#[cfg(target_os = "windows")]
async fn discover() -> Result<Vec<InstalledApp>, String> {
    use std::{path::PathBuf, time::Duration};
    use tokio::{process::Command, time::timeout};

    // Resolve only ordinary executable shortcuts. A link requiring arguments
    // may open a different target when run as a bare executable.
    const SCRIPT: &str = r#"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'SilentlyContinue'
$apps = @{}
function Add-Application([string]$path, [string]$name) {
    if ($path -notmatch '^[A-Za-z]:\\.+\.exe$' -or $apps.ContainsKey($path)) { return }
    if ($name -match 'uninstall|卸载' -or $path -match '\\(unins\d*|uninstall)\.exe$') { return }
    if ([IO.File]::Exists($path)) { $apps[$path] = @{path=$path; name=$name} }
}
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in 'Programs','CommonPrograms') {
    $root = [Environment]::GetFolderPath($folder)
    if ($root -notmatch '^[A-Za-z]:\\') { continue }
    Get-ChildItem -LiteralPath $root -Depth 2 -Filter '*.lnk' -File | ForEach-Object {
        $link = $shell.CreateShortcut($_.FullName)
        if ($link -and !$link.Arguments) { Add-Application $link.TargetPath $_.BaseName }
    }
}
foreach ($base in 'HKCU:\Software','HKLM:\Software','HKLM:\Software\WOW6432Node') {
    Get-ChildItem -LiteralPath "$base\Microsoft\Windows\CurrentVersion\App Paths" | ForEach-Object {
        $path = ([string]$_.GetValue('')).Trim('"')
        Add-Application $path ([IO.Path]::GetFileNameWithoutExtension($path))
    }
}
ConvertTo-Json -InputObject @($apps.Values) -Compress
"#;
    let powershell = PathBuf::from(std::env::var_os("SystemRoot").ok_or("Missing SystemRoot")?)
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let mut command = Command::new(powershell);
    command.creation_flags(0x08000000).kill_on_drop(true).args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        SCRIPT,
    ]);
    let output = timeout(Duration::from_secs(8), command.output())
        .await
        .map_err(|_| "Application lookup timed out")?
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err("Application lookup unavailable".into());
    }
    serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_applications_and_utility_groups_but_skips_nested_helpers() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for path in [
            "Notes.app/Helper.app",
            "Utilities/Tool.app",
            "Vendor/Tool.app",
            ".hidden.app",
            "One/Two/Other.app",
        ] {
            std::fs::create_dir_all(root.join(path)).unwrap();
        }
        std::fs::write(root.join("file.app"), b"").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("Utilities"), root.join("alias")).unwrap();
        let mut apps = vec![];
        collect_bundles(root, 1, &mut apps, &|path| {
            std::path::Path::new(path)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned()
        });
        assert_eq!(apps.len(), 3);
        assert_eq!(apps.iter().filter(|app| app.name == "Tool").count(), 2);
        assert!(apps.iter().any(|app| app.name == "Notes"));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn reads_system_app_names_on_mac() {
        let apps = discover().await.unwrap();
        assert!(apps
            .iter()
            .any(|item| item.path.starts_with("/System/Applications/") && !item.name.is_empty()));
    }
}
