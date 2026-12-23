use crate::types::KeyboardConfig;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::Manager;

pub fn config_path(app: &tauri::AppHandle) -> PathBuf {
    let data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."));
    data_dir.join("keyboard.yaml")
}

pub fn default_config() -> KeyboardConfig {
    KeyboardConfig {
        mac_ctrl_shortcuts: false,
        schema_version: 2,
        revision: 0,
        pages: vec![],
        workflows: vec![],
        theme: Default::default(),
        pet: Default::default(),
        widget: Default::default(),
    }
}

pub fn read_config_from_path(path: &Path) -> Result<KeyboardConfig, String> {
    recover_if_pending(path)?;
    read_config_unlocked(path)
}

pub(crate) fn read_config_unlocked(path: &Path) -> Result<KeyboardConfig, String> {
    match fs::read_to_string(path) {
        Ok(content) => {
            let mut config = serde_yaml::from_str(&content).map_err(|e| e.to_string())?;
            prune_shortcuts(&mut config);
            Ok(config)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(default_config()),
        Err(e) => Err(e.to_string()),
    }
}

pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    temp.write_all(bytes).map_err(|e| e.to_string())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    temp.persist(path)
        .map(|_| ())
        .map_err(|e| e.error.to_string())
}

pub struct ConfigLock {
    config: PathBuf,
    lock: PathBuf,
    _guard: fs::File,
}

impl Drop for ConfigLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.lock);
    }
}

pub fn lock_config(path: &Path) -> Result<ConfigLock, String> {
    let lock = path.with_extension("yaml.lock");
    if let Some(parent) = lock.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    let guard_path = path.with_extension("yaml.guard");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    let guard = loop {
        let attempt = options.open(&guard_path).and_then(|file| {
            #[cfg(unix)]
            rustix::fs::flock(&file, rustix::fs::FlockOperation::NonBlockingLockExclusive)?;
            Ok(file)
        });
        match attempt {
            Ok(file) => break file,
            Err(e)
                if (e.kind() == std::io::ErrorKind::WouldBlock
                    || cfg!(windows) && e.raw_os_error() == Some(32))
                    && std::time::Instant::now() < deadline =>
            {
                std::thread::sleep(std::time::Duration::from_millis(15))
            }
            Err(e) => return Err(format!("配置写入锁不可用，请重试：{e}")),
        }
    };
    // Older CLI versions use create_new on this path. Only reclaim markers
    // from a modern writer after obtaining its OS lock (also released on exit).
    const OWNER: &[u8] = b"DevLauncher guarded writer v1";
    if fs::read(&lock).is_ok_and(|bytes| bytes == OWNER) {
        fs::remove_file(&lock).map_err(|e| e.to_string())?;
    }
    let mut marker = tempfile::NamedTempFile::new_in(guard_path.parent().unwrap_or(Path::new(".")))
        .map_err(|e| e.to_string())?;
    marker.write_all(OWNER).map_err(|e| e.to_string())?;
    marker
        .persist_noclobber(&lock)
        .map_err(|e| format!("配置写入锁不可用，请检查旧版写入程序后重试：{}", e.error))?;
    let owner = ConfigLock {
        config: path.into(),
        lock,
        _guard: guard,
    };
    crate::cloud_sync::recover_restore(path)?;
    Ok(owner)
}

pub(crate) fn recover_if_pending(path: &Path) -> Result<(), String> {
    if path
        .with_extension("yaml.restore")
        .try_exists()
        .map_err(|e| e.to_string())?
    {
        drop(lock_config(path)?);
    }
    Ok(())
}

fn prune_shortcuts(config: &mut KeyboardConfig) {
    for page in &mut config.pages {
        page.shortcuts.retain(|key, _| page.keys.contains_key(key));
    }
}

// CLI edits can remove actions directly from keys. Never reapply those shortcuts
// when a different action is later bound to the same position.
fn clean_config(config: &KeyboardConfig) -> std::borrow::Cow<'_, KeyboardConfig> {
    let mut clean = std::borrow::Cow::Borrowed(config);
    if config.pages.iter().any(|page| {
        page.shortcuts
            .keys()
            .any(|key| !page.keys.contains_key(key))
    }) {
        prune_shortcuts(clean.to_mut());
    }
    clean
}

impl ConfigLock {
    pub fn write(&self, config: &KeyboardConfig) -> Result<(), String> {
        let content =
            serde_yaml::to_string(clean_config(config).as_ref()).map_err(|e| e.to_string())?;
        match fs::read(&self.config) {
            Ok(previous) => atomic_write(&self.config.with_extension("yaml.bak"), &previous)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.to_string()),
        }
        atomic_write(&self.config, content.as_bytes())
    }
}

fn fields(config: &KeyboardConfig) -> Result<serde_json::Value, String> {
    let mut value = serde_json::to_value(clean_config(config)).map_err(|e| e.to_string())?;
    // The desktop pads empty pet slots for display. Older configs omit them.
    if let Some(slots) = value["pet"]["menu"]["customActions"].as_array_mut() {
        while slots.last().is_some_and(serde_json::Value::is_null) {
            slots.pop();
        }
    }
    Ok(value)
}

pub fn save_edits(
    path: &Path,
    base: &KeyboardConfig,
    next: &KeyboardConfig,
) -> Result<KeyboardConfig, String> {
    let lock = lock_config(path)?;
    let current = read_config_from_path(path)?;
    if current.schema_version > 2 || base.revision > current.revision {
        return Err("配置版本不匹配，请重新载入后再保存。".into());
    }
    let base = fields(base)?;
    let proposed = fields(next)?;
    let mut merged = fields(&current)?;
    let mut changed = false;
    for key in [
        "pages",
        "workflows",
        "theme",
        "pet",
        "widget",
        "macCtrlShortcuts",
    ] {
        if proposed[key] == base[key] || proposed[key] == merged[key] {
            continue;
        }
        if merged[key] != base[key] {
            return Err(format!(
                "配置冲突：{key} 已在其他窗口修改，请重新载入并核对后保存。"
            ));
        }
        merged[key] = proposed[key].clone();
        changed = true;
    }
    if !changed {
        return Ok(current);
    }
    let mut saved: KeyboardConfig = serde_json::from_value(merged).map_err(|e| e.to_string())?;
    saved.schema_version = 2;
    saved.revision = current.revision.checked_add(1).ok_or("配置版本号溢出")?;
    lock.write(&saved)?;
    Ok(saved)
}

#[tauri::command]
pub fn load_config(app: tauri::AppHandle) -> Result<KeyboardConfig, String> {
    let path = config_path(&app);
    read_config_from_path(&path)
}

#[tauri::command]
pub fn save_config(
    app: tauri::AppHandle,
    base: KeyboardConfig,
    config: KeyboardConfig,
) -> Result<KeyboardConfig, String> {
    let config = save_edits(&config_path(&app), &base, &config)?;
    if let Err(error) = crate::widget_sync::sync_widget_snapshot(&app, &config) {
        eprintln!("failed to sync widget shortcuts: {error}");
    }
    Ok(config)
}

#[tauri::command]
pub fn get_config_path(app: tauri::AppHandle) -> String {
    config_path(&app).to_string_lossy().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn desktop_theme_after_cli_workflow_edit_retains_both_and_previous_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keyboard.yaml");
        fs::write(&path, "pages: []\nworkflows: []\n").unwrap();
        let desktop = read_config_from_path(&path).unwrap();
        let mut cli = desktop.clone();
        cli.workflows
            .push(serde_json::from_value(json!({"id":"build","name":"Build"})).unwrap());
        cli.revision = 1;
        lock_config(&path).unwrap().write(&cli).unwrap();
        let old_bytes = fs::read(&path).unwrap();
        let mut theme_edit = desktop.clone();
        theme_edit.theme.bg_color = "#212121".into();
        let merged = save_edits(&path, &desktop, &theme_edit).unwrap();
        assert_eq!(merged.revision, 2);
        assert_eq!(
            read_config_from_path(&path).unwrap().workflows[0].id,
            "build"
        );
        assert_eq!(merged.theme.bg_color, "#212121");
        assert_eq!(
            fs::read(path.with_extension("yaml.bak")).unwrap(),
            old_bytes
        );
        assert_eq!(
            save_edits(&path, &desktop, &theme_edit).unwrap().revision,
            2
        );
    }

    #[test]
    fn stale_edit_conflicts_without_partial_write() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keyboard.yaml");
        let base = default_config();
        let mut first = base.clone();
        first.theme.bg_color = "#111111".into();
        save_edits(&path, &base, &first).unwrap();
        let mut stale = base.clone();
        stale.theme.bg_color = "#222222".into();
        stale
            .pages
            .push(serde_json::from_value(json!({"name":"new","keys":{}})).unwrap());
        let before = fs::read(&path).unwrap();
        assert!(save_edits(&path, &base, &stale)
            .unwrap_err()
            .contains("theme"));
        assert_eq!(fs::read(&path).unwrap(), before);
        let _cli_lock = lock_config(&path).unwrap();
        assert!(save_edits(&path, &base, &stale).unwrap_err().contains("锁"));
    }

    #[test]
    fn old_keyboards_default_to_control_and_can_restore_three_key_bindings() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keyboard.yaml");
        assert!(!read_config_from_path(&path).unwrap().mac_ctrl_shortcuts);
        fs::write(&path, "pages: []\n").unwrap();
        let base = read_config_from_path(&path).unwrap();
        assert!(base.mac_ctrl_shortcuts);
        let mut edited = base.clone();
        edited.mac_ctrl_shortcuts = false;
        save_edits(&path, &base, &edited).unwrap();
        let reloaded = read_config_from_path(&path).unwrap();
        assert!(!reloaded.mac_ctrl_shortcuts);
        save_edits(&path, &reloaded, &base).unwrap();
        assert!(read_config_from_path(&path).unwrap().mac_ctrl_shortcuts);
    }

    #[test]
    fn shortcut_edits_survive_unrelated_saves_and_are_removed_with_their_keys() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keyboard.yaml");
        let base = default_config();
        let mut next = base.clone();
        let page = json!({
            "name": "Tools",
            "keys": {"Q": {"type":"app","name":"Editor","target":"Editor"}},
            "shortcuts": {"Q":{"scope":"app","app":"Editor","modifier":"cmdOption"}}
        });
        next.pages
            .push(serde_json::from_value(page.clone()).unwrap());
        save_edits(&path, &base, &next).unwrap();
        let mut theme = base.clone();
        theme.theme.bg_color = "#212121".into();
        save_edits(&path, &base, &theme).unwrap();
        let mut cli = read_config_from_path(&path).unwrap();
        assert_eq!(serde_json::to_value(&cli.pages[0]).unwrap(), page);
        cli.pages[0].keys.remove("Q");
        lock_config(&path).unwrap().write(&cli).unwrap();
        let yaml = fs::read_to_string(&path).unwrap();
        let raw: serde_yaml::Value = serde_yaml::from_str(&yaml).unwrap();
        assert!(raw["pages"][0].get("shortcuts").is_none());
        assert!(read_config_from_path(&path).unwrap().pages[0]
            .shortcuts
            .is_empty());
    }

    #[test]
    fn old_empty_pet_slots_compare_equal_to_desktop_padding() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keyboard.yaml");
        let mut base = default_config();
        base.pet.menu.custom_actions = vec![None; 5];
        let mut next = base.clone();
        next.pet.codex.enabled = true;
        assert!(save_edits(&path, &base, &next).unwrap().pet.codex.enabled);
    }
}
