use super::{ssh::{validate_target, SshTarget}, OperationsState};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, io::{Read, Write}, path::{Path, PathBuf}};
use tauri::Manager;

const MAX_BYTES: u64 = 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostProfile {
    pub id: String,
    pub name: String,
    pub environment: String,
    pub target: SshTarget,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostCatalog {
    schema_version: u32,
    revision: u64,
    profiles: Vec<HostProfile>,
}

impl Default for HostCatalog {
    fn default() -> Self { Self { schema_version: 1, revision: 0, profiles: vec![] } }
}

fn validate(catalog: &HostCatalog) -> Result<(), String> {
    if catalog.schema_version != 1 { return Err("不支持此版本的主机配置，请升级应用".into()); }
    if catalog.profiles.len() > 256 { return Err("最多保存 256 台主机".into()); }
    let mut ids = HashSet::new();
    for profile in &catalog.profiles {
        if profile.id.is_empty() || profile.id.len() > 100
            || !profile.id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
            || !ids.insert(&profile.id)
            || profile.name.trim().is_empty() || profile.name.len() > 240
            || profile.name.chars().any(char::is_control)
            || !["local", "test", "production"].contains(&profile.environment.as_str())
        { return Err("主机名称、标识或环境无效".into()); }
        // A moved/missing key must not prevent editing or deleting a saved profile.
        validate_target(&profile.target)?;
    }
    Ok(())
}

fn load(path: &Path) -> Result<HostCatalog, String> {
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HostCatalog::default()),
        Err(e) => return Err(format!("读取主机配置失败：{e}")),
    };
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_BYTES { return Err("主机配置文件超过 1 MB".into()); }
    let catalog: HostCatalog = serde_json::from_slice(&bytes).map_err(|_| "主机配置格式损坏，未覆盖原文件".to_string())?;
    validate(&catalog)?;
    Ok(catalog)
}

fn save(path: &Path, mut catalog: HostCatalog) -> Result<HostCatalog, String> {
    validate(&catalog)?;
    if load(path)?.revision != catalog.revision {
        return Err("主机配置已被其他窗口更新，请重新加载后重试".into());
    }
    catalog.revision = catalog.revision.checked_add(1).ok_or("主机配置版本溢出")?;
    let bytes = serde_json::to_vec_pretty(&catalog).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_BYTES { return Err("主机配置文件超过 1 MB".into()); }
    let parent = path.parent().ok_or("主机配置目录无效")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        temporary.as_file().set_permissions(std::fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    }
    temporary.write_all(&bytes).map_err(|e| e.to_string())?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    temporary.persist(path).map_err(|e| e.to_string())?;
    Ok(catalog)
}

fn path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("operations-hosts.json"))
}

pub(super) fn resolve(app: &tauri::AppHandle, id: &str, revision: u64) -> Result<HostProfile, String> {
    let catalog = load(&path(app)?)?;
    if catalog.revision != revision { return Err("主机配置已变更，请重新加载后连接".into()); }
    catalog.profiles.into_iter().find(|p| p.id == id).ok_or_else(|| "主机配置已删除".into())
}

#[tauri::command]
pub async fn operations_hosts_load(app: tauri::AppHandle) -> Result<HostCatalog, String> {
    load(&path(&app)?)
}

#[tauri::command]
pub async fn operations_hosts_save(app: tauri::AppHandle, catalog: HostCatalog) -> Result<HostCatalog, String> {
    let state = app.state::<OperationsState>();
    let _guard = state.host_gate.lock().await;
    save(&path(&app)?, catalog)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn example() -> HostCatalog {
        serde_json::from_value(serde_json::json!({
            "schemaVersion": 1, "revision": 0, "profiles": [{
                "id":"test-host", "name":"Test host", "environment":"test",
                "target":{"host":"example.test", "user":"operator", "port":22, "identityFile":"/missing/private-key"}
            }]
        })).unwrap()
    }
    #[test]
    fn saves_edits_deletes_and_rejects_stale_revisions() {
        let dir = tempfile::tempdir().unwrap(); let path = dir.path().join("hosts.json");
        assert!(load(&path).unwrap().profiles.is_empty());
        let first = save(&path, example()).unwrap();
        assert_eq!(first.revision, 1);
        assert!(save(&path, example()).unwrap_err().contains("其他窗口"));
        let mut edit = load(&path).unwrap(); edit.profiles[0].name = "Renamed".into();
        let mut edit = save(&path, edit).unwrap();
        assert_eq!(load(&path).unwrap().profiles[0].name, "Renamed");
        edit.profiles.clear(); save(&path, edit).unwrap();
        assert!(load(&path).unwrap().profiles.is_empty());
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }
    #[test]
    fn rejects_invalid_profiles_and_secret_fields() {
        let mut catalog = example(); catalog.profiles.push(catalog.profiles[0].clone());
        assert!(validate(&catalog).is_err());
        let mut catalog = example(); catalog.profiles[0].environment = "unknown".into();
        assert!(validate(&catalog).is_err());
        let mut value = serde_json::to_value(example()).unwrap();
        value["profiles"][0]["target"]["password"] = "secret".into();
        assert!(serde_json::from_value::<HostCatalog>(value).is_err());
    }
    #[test]
    fn corrupted_or_future_config_is_never_overwritten() {
        let dir = tempfile::tempdir().unwrap(); let path = dir.path().join("hosts.json");
        for bytes in [b"broken".to_vec(), vec![b' '; MAX_BYTES as usize + 1],
            br#"{"schemaVersion":2,"revision":0,"profiles":[]}"#.to_vec()] {
            std::fs::write(&path, &bytes).unwrap();
            assert!(save(&path, example()).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
        }
    }
}
