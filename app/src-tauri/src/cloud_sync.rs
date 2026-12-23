use crate::builtins::projecttasks::ProjectTasksData;
use crate::builtins::quickmemory::{
    read_quickmemory_data_from_path, write_quickmemory_data_to_path, QuickMemoryData,
};
use crate::builtins::totp;
use crate::config::{atomic_write, config_path, lock_config, read_config_from_path};
use crate::types::KeyboardConfig;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

const SYNC_SCHEMA_VERSION: u32 = 1;
const KEYRING_SERVICE: &str = "DevLauncher";
const SYNC_KEYRING_USER: &str = "cloud-sync-key";

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncSettings {
    pub base_url: String,
}

impl Default for CloudSyncSettings {
    fn default() -> Self {
        Self {
            base_url: "http://127.0.0.1:8787".to_string(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncSnapshotMeta {
    pub id: String,
    pub schema_version: u32,
    pub device_name: Option<String>,
    pub app_version: Option<String>,
    pub content_hash: String,
    pub created_at: String,
    pub totp_count: Option<usize>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncStatus {
    pub base_url: String,
    pub has_sync_key: bool,
    pub sync_key: Option<String>,
    pub latest_snapshot: Option<CloudSyncSnapshotMeta>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncGeneratedKey {
    pub id: String,
    pub sync_key: String,
    pub label: Option<String>,
    pub status: CloudSyncStatus,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncRestoreResult {
    pub snapshot: CloudSyncSnapshotMeta,
    pub backup_paths: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotUploadPayload {
    schema_version: u32,
    device_name: String,
    app_version: String,
    content_hash: String,
    keyboard_config: KeyboardConfig,
    quickmemory_data: QuickMemoryData,
    projecttasks_data: ProjectTasksData,
    #[serde(skip_serializing_if = "Option::is_none")]
    totp_tokens: Option<Vec<totp::Token>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotPayload {
    #[serde(flatten)]
    meta: CloudSyncSnapshotMeta,
    keyboard_config: KeyboardConfig,
    quickmemory_data: QuickMemoryData,
    totp_tokens: Option<Vec<totp::Token>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatusResponse {
    latest_snapshot: Option<CloudSyncSnapshotMeta>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GenerateKeyResponse {
    id: String,
    sync_key: String,
    label: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SnapshotMetaEnvelope {
    snapshot: CloudSyncSnapshotMeta,
}

#[derive(Deserialize)]
struct SnapshotPayloadEnvelope {
    snapshot: SnapshotPayload,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalSyncKey {
    sync_key: String,
}

fn sync_settings_path(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("cloud_sync_settings.json")
}

fn sync_key_fallback_path(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("cloud_sync_key.json")
}

fn normalize_base_url(base_url: &str) -> Result<String, String> {
    let trimmed = base_url.trim().trim_end_matches('/').to_string();
    if trimmed.is_empty() {
        return Err("同步服务地址不能为空".into());
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("同步服务地址必须以 http:// 或 https:// 开头".into());
    }
    Ok(trimmed)
}

fn load_sync_settings(app: &tauri::AppHandle) -> CloudSyncSettings {
    let path = sync_settings_path(app);
    let Ok(content) = fs::read_to_string(path) else {
        return CloudSyncSettings::default();
    };
    serde_json::from_str(&content).unwrap_or_else(|_| CloudSyncSettings::default())
}

fn save_sync_settings(app: &tauri::AppHandle, base_url: &str) -> Result<CloudSyncSettings, String> {
    let settings = CloudSyncSettings {
        base_url: normalize_base_url(base_url)?,
    };
    let path = sync_settings_path(app);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let content = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    fs::write(path, content).map_err(|e| e.to_string())?;
    Ok(settings)
}

fn load_sync_key_from_keyring() -> Result<Option<String>, String> {
    match keyring::Entry::new(KEYRING_SERVICE, SYNC_KEYRING_USER)
        .map_err(|e| e.to_string())?
        .get_password()
    {
        Ok(key) if !key.trim().is_empty() => Ok(Some(key)),
        Ok(_) => Ok(None),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn save_sync_key_to_fallback(app: &tauri::AppHandle, sync_key: &str) -> Result<(), String> {
    let path = sync_key_fallback_path(app);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let content = serde_json::to_string_pretty(&LocalSyncKey {
        sync_key: sync_key.to_string(),
    })
    .map_err(|e| e.to_string())?;
    fs::write(&path, content).map_err(|e| e.to_string())?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        let mut permissions = fs::metadata(&path)
            .map_err(|e| e.to_string())?
            .permissions();
        permissions.set_mode(0o600);
        fs::set_permissions(&path, permissions).map_err(|e| e.to_string())?;
    }

    Ok(())
}

fn load_sync_key_from_fallback(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    let path = sync_key_fallback_path(app);
    let Ok(content) = fs::read_to_string(path) else {
        return Ok(None);
    };
    let local_key: LocalSyncKey = serde_json::from_str(&content).map_err(|e| e.to_string())?;
    let sync_key = local_key.sync_key.trim().to_string();
    Ok((!sync_key.is_empty()).then_some(sync_key))
}

fn save_sync_key(app: &tauri::AppHandle, key: &str) -> Result<(), String> {
    let sync_key = key.trim();
    if sync_key.is_empty() {
        return Err("同步密钥不能为空".into());
    }

    let keyring_result = keyring::Entry::new(KEYRING_SERVICE, SYNC_KEYRING_USER)
        .map_err(|e| e.to_string())
        .and_then(|entry| entry.set_password(sync_key).map_err(|e| e.to_string()));

    if keyring_result.is_ok() {
        if let Some(saved_key) = load_sync_key_from_keyring()? {
            if saved_key.trim() == sync_key {
                return Ok(());
            }
        }
    }

    save_sync_key_to_fallback(app, sync_key)?;
    let saved_key = load_sync_key(app)?
        .ok_or_else(|| "同步密钥写入后无法从本机凭据存储读取，请重新保存。".to_string())?;
    if saved_key.trim() != sync_key {
        return Err("同步密钥写入后读取结果不一致，请重新保存。".into());
    }

    Ok(())
}

fn load_sync_key(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    if let Some(sync_key) = load_sync_key_from_keyring()? {
        return Ok(Some(sync_key));
    }
    load_sync_key_from_fallback(app)
}

fn auth_header(sync_key: &str) -> String {
    format!("Bearer {}", sync_key.trim())
}

fn device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "DevLauncher device".to_string())
}

fn content_hash(
    keyboard_config: &KeyboardConfig,
    quickmemory_data: &QuickMemoryData,
    totp_tokens: Option<&[totp::Token]>,
) -> Result<String, String> {
    let mut value = serde_json::json!({
        "schemaVersion": SYNC_SCHEMA_VERSION,
        "keyboardConfig": keyboard_config,
        "quickmemoryData": quickmemory_data,
    });
    if let Some(tokens) = totp_tokens {
        value["totpTokens"] = serde_json::to_value(tokens).map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
    let digest = Sha256::digest(bytes);
    Ok(format!("{:x}", digest))
}

fn map_http_error(error: ureq::Error) -> String {
    match error {
        ureq::Error::Status(code, response) => {
            let body = response.into_string().unwrap_or_default();
            if body.is_empty() {
                format!("同步服务返回错误状态: {}", code)
            } else {
                format!("同步服务返回错误状态 {}: {}", code, body)
            }
        }
        ureq::Error::Transport(err) => format!("无法连接同步服务: {}", err),
    }
}

fn response_json<T: for<'de> Deserialize<'de>>(response: ureq::Response) -> Result<T, String> {
    let body = response.into_string().map_err(|e| e.to_string())?;
    serde_json::from_str(&body).map_err(|e| e.to_string())
}

fn backup_existing_file(path: &Path) -> Result<Option<PathBuf>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "无法生成备份文件名".to_string())?;
    let backup_path = path.with_file_name(format!("{}.bak-{}", file_name, stamp));
    fs::copy(path, &backup_path).map_err(|e| e.to_string())?;
    Ok(Some(backup_path))
}

fn build_snapshot(config: &Path) -> Result<SnapshotUploadPayload, String> {
    let keyboard_config = read_config_from_path(config)?;
    let mut quickmemory_data =
        read_quickmemory_data_from_path(&config.with_file_name("quickmemory_data.json"))?;
    let totp_tokens = totp::for_upload(&config.with_file_name(totp::FILE))?;
    // Project roots, task commands, favorites, and run history are device-local.
    // Clear the legacy nested copy before hashing or uploading a sync snapshot.
    quickmemory_data.projecttasks_data = None;
    let content_hash = content_hash(&keyboard_config, &quickmemory_data, totp_tokens.as_deref())?;

    Ok(SnapshotUploadPayload {
        schema_version: SYNC_SCHEMA_VERSION,
        device_name: device_name(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        content_hash,
        keyboard_config,
        quickmemory_data,
        totp_tokens,
        // Keep the schema-v1 field for server compatibility, but never upload local paths.
        projecttasks_data: ProjectTasksData::default(),
    })
}

fn require_sync_key(app: &tauri::AppHandle) -> Result<String, String> {
    load_sync_key(app)?.ok_or_else(|| "请先保存同步密钥".to_string())
}

#[tauri::command]
pub fn sync_save_key(
    app: tauri::AppHandle,
    key: String,
    base_url: String,
) -> Result<CloudSyncStatus, String> {
    let settings = save_sync_settings(&app, &base_url)?;
    save_sync_key(&app, &key)?;
    Ok(CloudSyncStatus {
        base_url: settings.base_url,
        has_sync_key: true,
        sync_key: Some(key.trim().to_string()),
        latest_snapshot: None,
    })
}

#[tauri::command]
pub fn sync_generate_key(
    app: tauri::AppHandle,
    base_url: String,
    label: Option<String>,
) -> Result<CloudSyncGeneratedKey, String> {
    let settings = save_sync_settings(&app, &base_url)?;
    let request_body = serde_json::json!({
        "label": label
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("primary"),
    });
    let url = format!("{}/api/sync/keys", settings.base_url);
    let response = ureq::post(&url)
        .set("content-type", "application/json")
        .send_string(&request_body.to_string())
        .map_err(map_http_error)?;
    let generated: GenerateKeyResponse = response_json(response)?;

    save_sync_key(&app, &generated.sync_key)?;

    Ok(CloudSyncGeneratedKey {
        id: generated.id,
        sync_key: generated.sync_key.clone(),
        label: generated.label,
        status: CloudSyncStatus {
            base_url: settings.base_url,
            has_sync_key: true,
            sync_key: Some(generated.sync_key),
            latest_snapshot: None,
        },
    })
}

#[tauri::command]
pub fn sync_get_local_status(app: tauri::AppHandle) -> Result<CloudSyncStatus, String> {
    let settings = load_sync_settings(&app);
    let sync_key = load_sync_key(&app)?;
    Ok(CloudSyncStatus {
        base_url: settings.base_url,
        has_sync_key: sync_key.is_some(),
        sync_key,
        latest_snapshot: None,
    })
}

#[tauri::command]
pub fn sync_get_status(app: tauri::AppHandle) -> Result<CloudSyncStatus, String> {
    let settings = load_sync_settings(&app);
    let Some(sync_key) = load_sync_key(&app)? else {
        return Ok(CloudSyncStatus {
            base_url: settings.base_url,
            has_sync_key: false,
            sync_key: None,
            latest_snapshot: None,
        });
    };

    let url = format!("{}/api/sync/status", settings.base_url);
    let response = ureq::get(&url)
        .set("authorization", &auth_header(&sync_key))
        .call()
        .map_err(map_http_error)?;
    let status: StatusResponse = response_json(response)?;

    Ok(CloudSyncStatus {
        base_url: settings.base_url,
        has_sync_key: true,
        sync_key: Some(sync_key),
        latest_snapshot: status.latest_snapshot,
    })
}

#[tauri::command]
pub fn sync_upload_snapshot(app: tauri::AppHandle) -> Result<CloudSyncSnapshotMeta, String> {
    let settings = load_sync_settings(&app);
    let sync_key = require_sync_key(&app)?;
    upload_snapshot(&config_path(&app), &settings.base_url, &sync_key)
}

fn upload_snapshot(
    config: &Path,
    base_url: &str,
    sync_key: &str,
) -> Result<CloudSyncSnapshotMeta, String> {
    let payload = build_snapshot(config)?;
    let url = format!("{base_url}/api/sync/snapshots");
    let body = serde_json::to_string(&payload).map_err(|e| e.to_string())?;

    let response = ureq::post(&url)
        .set("authorization", &auth_header(sync_key))
        .set("content-type", "application/json")
        .send_string(&body)
        .map_err(map_http_error)?;
    let envelope: SnapshotMetaEnvelope = response_json(response)?;
    if let Some(tokens) = &payload.totp_tokens {
        if envelope.snapshot.totp_count != Some(tokens.len()) {
            return Err("配置已上传，但服务端未确认保存令牌。请更新同步服务后重新上传。".into());
        }
    }
    Ok(envelope.snapshot)
}

fn optional_bytes(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[derive(Serialize, Deserialize)]
struct RestoreJournal {
    original_revision: u64,
    memory_backup: Option<String>,
    // Absent in old journals and for snapshots that leave local tokens untouched.
    #[serde(default)]
    tokens: Option<TokenBackup>,
}

#[derive(Serialize, Deserialize)]
struct TokenBackup {
    name: Option<String>,
}

fn undo_file(path: &Path, backup: Option<String>) -> Result<(), String> {
    if let Some(name) = backup {
        let file = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("无效的恢复路径")?;
        let stamp = name.strip_prefix(&format!("{file}.bak-")).unwrap_or("");
        if stamp.is_empty() || !stamp.bytes().all(|b| b.is_ascii_digit()) {
            return Err("恢复记录中的备份名称无效".into());
        }
        let saved = fs::read(path.with_file_name(name)).map_err(|e| e.to_string())?;
        atomic_write(path, &saved)?;
    } else if path.try_exists().map_err(|e| e.to_string())? {
        fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

// Called with the configuration writer lock. keyboard.yaml is the commit point.
pub(crate) fn recover_restore(config: &Path) -> Result<(), String> {
    let journal_path = config.with_extension("yaml.restore");
    let Some(bytes) = optional_bytes(&journal_path)? else {
        return Ok(());
    };
    let journal: RestoreJournal = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let revision = crate::config::read_config_unlocked(config)?.revision;
    if revision == journal.original_revision {
        undo_file(
            &config.with_file_name("quickmemory_data.json"),
            journal.memory_backup,
        )?;
        if let Some(tokens) = journal.tokens {
            undo_file(&config.with_file_name(totp::FILE), tokens.name)?;
        }
    } else if journal.original_revision.checked_add(1) != Some(revision) {
        return Err("恢复记录与当前配置版本不符，请核对本机备份。".into());
    }
    fs::remove_file(journal_path).map_err(|e| e.to_string())
}

fn restore_files(
    config_file: &Path,
    expected_revision: u64,
    prior_memory: Option<&[u8]>,
    mut restored: KeyboardConfig,
    mut memory: QuickMemoryData,
    tokens: Option<&[totp::Token]>,
    prior_tokens: Option<&[u8]>,
) -> Result<(KeyboardConfig, Vec<String>), String> {
    let quickmemory_file = config_file.with_file_name("quickmemory_data.json");
    let tokens_file = config_file.with_file_name(totp::FILE);
    let lock = lock_config(config_file)?;
    let current = read_config_from_path(config_file)?;
    if current.revision != expected_revision
        || optional_bytes(&quickmemory_file)?.as_deref() != prior_memory
        || (tokens.is_some() && optional_bytes(&tokens_file)?.as_deref() != prior_tokens)
    {
        return Err("恢复期间本机配置已更新，请重新检查快照。".into());
    }
    if current.schema_version > 2 || restored.schema_version > 2 {
        return Err("此版本无法恢复新版键盘配置。".into());
    }
    restored.revision = current.revision.checked_add(1).ok_or("配置版本号溢出")?;
    memory.projecttasks_data = None;
    let keyboard_backup = backup_existing_file(config_file)?;
    let memory_backup = backup_existing_file(&quickmemory_file)?;
    let tokens_backup = if tokens.is_some() {
        backup_existing_file(&tokens_file)?
    } else {
        None
    };
    let backup_name = |p: &PathBuf| p.file_name().map(|n| n.to_string_lossy().into_owned());
    let journal = RestoreJournal {
        original_revision: current.revision,
        memory_backup: memory_backup.as_ref().and_then(backup_name),
        tokens: tokens.map(|_| TokenBackup {
            name: tokens_backup.as_ref().and_then(backup_name),
        }),
    };
    let bytes = serde_json::to_vec(&journal).map_err(|e| e.to_string())?;
    atomic_write(&config_file.with_extension("yaml.restore"), &bytes)?;
    let write_result = write_quickmemory_data_to_path(&quickmemory_file, &memory)
        .and_then(|()| match tokens {
            Some(list) => totp::write_tokens(&tokens_file, list),
            None => Ok(()),
        })
        .and_then(|()| lock.write(&restored));
    recover_restore(config_file)?;
    write_result?;
    let backups = [keyboard_backup, memory_backup, tokens_backup]
        .into_iter()
        .flatten()
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    Ok((restored, backups))
}

#[tauri::command]
pub fn sync_restore_latest_snapshot(
    app: tauri::AppHandle,
) -> Result<CloudSyncRestoreResult, String> {
    let settings = load_sync_settings(&app);
    let sync_key = require_sync_key(&app)?;
    let (restored, result) = restore_latest(&config_path(&app), &settings.base_url, &sync_key)?;
    let _ = app.emit_to("island", "island-commands-changed", ());
    if result.snapshot.totp_count.is_some() {
        let _ = app.emit_to("totp", "totp-restored", ());
        let _ = app.emit_to("island", "island-totp-changed", ());
    }
    if let Err(error) = crate::widget_sync::sync_widget_snapshot(&app, &restored) {
        eprintln!("failed to sync widget shortcuts after restore: {error}");
    }
    Ok(result)
}

fn restore_latest(
    config_file: &Path,
    base_url: &str,
    sync_key: &str,
) -> Result<(KeyboardConfig, CloudSyncRestoreResult), String> {
    let quickmemory_file = config_file.with_file_name("quickmemory_data.json");
    let expected_revision = read_config_from_path(config_file)?.revision;
    let prior_memory = optional_bytes(&quickmemory_file)?;
    let prior_tokens = optional_bytes(&config_file.with_file_name(totp::FILE))?;
    let url = format!("{base_url}/api/sync/snapshots/latest");

    let response = ureq::get(&url)
        .set("authorization", &auth_header(sync_key))
        .call()
        .map_err(map_http_error)?;
    let envelope: SnapshotPayloadEnvelope = response_json(response)?;
    let snapshot = envelope.snapshot;

    if snapshot.meta.schema_version != SYNC_SCHEMA_VERSION {
        return Err(format!(
            "不支持的同步数据版本: {}",
            snapshot.meta.schema_version
        ));
    }
    if snapshot.meta.totp_count != snapshot.totp_tokens.as_ref().map(Vec::len) {
        return Err("快照令牌数量不符，请重新检查云端快照。".into());
    }
    let (restored, backup_paths) = restore_files(
        config_file,
        expected_revision,
        prior_memory.as_deref(),
        snapshot.keyboard_config,
        snapshot.quickmemory_data,
        snapshot.totp_tokens.as_deref(),
        prior_tokens.as_deref(),
    )?;
    Ok((
        restored,
        CloudSyncRestoreResult {
            snapshot: snapshot.meta,
            backup_paths,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKENS: &[u8] =
        br#"[{"id":"a","name":"Example","secret":"GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"}]"#;

    // The harness owns the temporary server and database. Never load a user's
    // cloud settings or keychain, even if they have a real sync service set up.
    #[test]
    #[ignore = "run via npm run test:restore in sync-api"]
    fn isolated_two_device_restore() {
        let port: u16 = std::env::var("DEVLAUNCHER_TEST_SYNC_PORT")
            .unwrap()
            .parse()
            .unwrap();
        let url = format!("http://127.0.0.1:{port}");
        let create: GenerateKeyResponse = response_json(
            ureq::post(&format!("{url}/api/sync/keys"))
                .send_string("{}")
                .unwrap(),
        )
        .unwrap();
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let first = a.path().join("keyboard.yaml");
        let second = b.path().join("keyboard.yaml");
        let a_tokens = a.path().join(totp::FILE);
        let b_tokens = b.path().join(totp::FILE);
        let upload = |path: &Path| upload_snapshot(path, &url, &create.sync_key).unwrap();
        let restore = |path: &Path| restore_latest(path, &url, &create.sync_key).unwrap().1;

        // A legacy snapshot has no token field. It cannot erase device A.
        fs::write(&a_tokens, TOKENS).unwrap();
        assert_eq!(upload(&second).totp_count, None);
        assert_eq!(restore(&first).snapshot.totp_count, None);
        assert_eq!(fs::read(&a_tokens).unwrap(), TOKENS);

        // An upload from a device without a token file must inherit the list.
        assert_eq!(upload(&first).totp_count, Some(1));
        assert_eq!(upload(&second).totp_count, Some(1));
        assert_eq!(restore(&second).snapshot.totp_count, Some(1));
        let generate =
            |path: &Path| serde_json::to_value(totp::test_codes_from_path(path).unwrap()).unwrap();
        let left = generate(&a_tokens);
        let right = generate(&b_tokens);
        // Retry A if the 30-second step changed between reads.
        let left = if left["step"] == right["step"] {
            left
        } else {
            generate(&a_tokens)
        };
        assert_eq!(left["codes"]["a"].as_str().unwrap().len(), 6);
        assert!(left == right, "codes differ after restore");
        let status: serde_json::Value = response_json(
            ureq::get(&format!("{url}/api/sync/status"))
                .set("authorization", &auth_header(&create.sync_key))
                .call()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(status["latestSnapshot"]["totpCount"], 1);
        assert!(status["latestSnapshot"].get("totpTokens").is_none());

        // Explicitly clearing on B propagates to A, including a recovery backup.
        fs::write(&b_tokens, b"[]").unwrap();
        assert_eq!(upload(&second).totp_count, Some(0));
        let cleared = restore(&first);
        assert_eq!(cleared.snapshot.totp_count, Some(0));
        assert_eq!(fs::read(&a_tokens).unwrap(), b"[]");
        assert!(cleared
            .backup_paths
            .iter()
            .any(|file| fs::read(file).unwrap() == TOKENS));
    }

    #[test]
    fn snapshot_round_trips_tokens_and_preserves_uninitialized_devices() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("keyboard.yaml");
        let file = config.with_file_name(totp::FILE);
        let fresh = build_snapshot(&config).unwrap();
        assert!(serde_json::to_value(&fresh)
            .unwrap()
            .get("totpTokens")
            .is_none());
        fs::write(&file, TOKENS).unwrap();
        let upload = build_snapshot(&config).unwrap();
        assert_ne!(fresh.content_hash, upload.content_hash);
        let mut payload = serde_json::to_value(upload).unwrap();
        let expected = serde_json::from_slice::<serde_json::Value>(TOKENS).unwrap();
        assert_eq!(payload["totpTokens"], expected);
        payload["id"] = "test".into();
        payload["createdAt"] = "2026-01-01T00:00:00Z".into();
        payload["totpCount"] = 1.into();
        let snapshot: SnapshotPayload = serde_json::from_value(payload.clone()).unwrap();
        assert_eq!(snapshot.meta.totp_count, Some(1));
        assert!(serde_json::to_value(snapshot.meta)
            .unwrap()
            .get("totpTokens")
            .is_none());
        let dest = tempfile::tempdir().unwrap();
        let target = dest.path().join("keyboard.yaml");
        restore_files(
            &target,
            0,
            None,
            snapshot.keyboard_config,
            snapshot.quickmemory_data,
            snapshot.totp_tokens.as_deref(),
            None,
        )
        .unwrap();
        let restored = serde_json::to_value(build_snapshot(&target).unwrap()).unwrap();
        assert_eq!(restored["totpTokens"], expected);

        payload.as_object_mut().unwrap().remove("totpTokens");
        payload.as_object_mut().unwrap().remove("totpCount");
        let old: SnapshotPayload = serde_json::from_value(payload).unwrap();
        assert!(old.meta.totp_count.is_none() && old.totp_tokens.is_none());
        restore_files(
            &config,
            0,
            None,
            old.keyboard_config,
            old.quickmemory_data,
            old.totp_tokens.as_deref(),
            None,
        )
        .unwrap();
        assert_eq!(fs::read(file).unwrap(), TOKENS);
    }

    #[test]
    fn explicit_empty_list_backs_up_local_tokens_and_rejects_concurrent_edits() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("keyboard.yaml");
        let file = config.with_file_name(totp::FILE);
        fs::write(&file, TOKENS).unwrap();
        let restore = |prior: &[u8]| {
            restore_files(
                &config,
                0,
                None,
                crate::config::default_config(),
                Default::default(),
                Some(&[]),
                Some(prior),
            )
        };
        assert!(restore(b"[]").is_err());
        assert_eq!(fs::read(&file).unwrap(), TOKENS);
        let (_, backups) = restore(TOKENS).unwrap();
        assert_eq!(fs::read(&backups[0]).unwrap(), TOKENS);
        assert_eq!(fs::read(&file).unwrap(), b"[]");
        assert!(build_snapshot(&config)
            .unwrap()
            .totp_tokens
            .unwrap()
            .is_empty());
    }

    #[test]
    fn interrupted_restore_rolls_back_existing_or_new_token_file() {
        for existed in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let config = dir.path().join("keyboard.yaml");
            let file = config.with_file_name(totp::FILE);
            let name = existed.then(|| {
                fs::write(&file, TOKENS).unwrap();
                backup_existing_file(&file)
                    .unwrap()
                    .unwrap()
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .to_owned()
            });
            let journal = RestoreJournal {
                original_revision: 0,
                memory_backup: None,
                tokens: Some(TokenBackup { name }),
            };
            fs::write(
                config.with_extension("yaml.restore"),
                serde_json::to_vec(&journal).unwrap(),
            )
            .unwrap();
            fs::write(&file, b"[]").unwrap();
            let tokens = totp::for_upload(&file).unwrap();
            assert_eq!(tokens.map(|v| v.len()), existed.then_some(1));
            assert!(!config.with_extension("yaml.restore").exists());
        }
    }

    #[test]
    fn restore_checks_local_versions_and_backs_up_both_files() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("keyboard.yaml");
        let memory = dir.path().join("quickmemory_data.json");
        let old = br#"{"customItems":[]}"#;
        fs::write(&memory, old).unwrap();
        let mut local = crate::config::default_config();
        local.revision = 7;
        lock_config(&config).unwrap().write(&local).unwrap();
        let mut remote = local.clone();
        remote.revision = 900;
        remote.theme.bg_color = "#ffffff".into();
        assert!(restore_files(
            &config,
            6,
            Some(old),
            remote.clone(),
            Default::default(),
            None,
            None
        )
        .is_err());
        assert!(restore_files(
            &config,
            7,
            None,
            remote.clone(),
            Default::default(),
            None,
            None
        )
        .is_err());
        let (saved, backups) = restore_files(
            &config,
            7,
            Some(old),
            remote,
            Default::default(),
            None,
            None,
        )
        .unwrap();
        assert_eq!(saved.revision, 8);
        assert_eq!(
            read_config_from_path(&config).unwrap().theme.bg_color,
            "#ffffff"
        );
        assert_eq!(backups.len(), 2);
        assert_eq!(fs::read(&backups[1]).unwrap(), old);
        assert!(!config.with_extension("yaml.restore").exists());
    }

    #[test]
    fn next_open_recovers_interruption_on_either_side_of_commit() {
        for committed in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let config = dir.path().join("keyboard.yaml");
            let memory = dir.path().join("quickmemory_data.json");
            fs::write(&memory, b"old").unwrap();
            let mut local = crate::config::default_config();
            local.revision = if committed { 5 } else { 4 };
            lock_config(&config).unwrap().write(&local).unwrap();
            let backup = backup_existing_file(&memory).unwrap().unwrap();
            let journal = RestoreJournal {
                original_revision: 4,
                tokens: None,
                memory_backup: Some(backup.file_name().unwrap().to_str().unwrap().into()),
            };
            fs::write(
                config.with_extension("yaml.restore"),
                serde_json::to_vec(&journal).unwrap(),
            )
            .unwrap();
            fs::write(&memory, b"new").unwrap();
            read_config_from_path(&config).unwrap();
            assert_eq!(
                fs::read(memory).unwrap(),
                if committed { b"new" } else { b"old" }
            );
            assert!(!config.with_extension("yaml.restore").exists());
        }
    }

    #[test]
    fn normalizes_base_url() {
        assert_eq!(
            normalize_base_url(" https://example.com/api/ ").expect("valid url"),
            "https://example.com/api"
        );
    }

    #[test]
    fn rejects_base_url_without_scheme() {
        assert!(normalize_base_url("example.com").is_err());
    }
}
