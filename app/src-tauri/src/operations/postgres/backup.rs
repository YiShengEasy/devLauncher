use super::{validate, Credentials, Target};
use crate::operations::process;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{fs, io::{Read, Write}, path::{Path, PathBuf}, time::UNIX_EPOCH};
use tauri::Manager;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Backup { pub(super) id: String, size: u64, pub(super) sha256: String, created_at: u64 }

fn directory(root: &Path, target: &Target) -> Result<PathBuf, String> {
    validate(target)?;
    let key = Sha256::digest(format!("{}:{}:{}", target.host, target.port, target.database).as_bytes());
    Ok(root.join("operations-pg-backups").join(format!("{key:x}")))
}

fn archive(path: &Path) -> Result<Backup, String> {
    let id = path.file_name().and_then(|x| x.to_str()).ok_or("备份文件名无效")?.to_owned();
    if !id.ends_with(".dump") || id.len() > 100 || id.contains(['/', '\\']) { return Err("备份文件名无效".into()); }
    let metadata = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !metadata.file_type().is_file() { return Err("备份文件不是普通文件".into()); }
    let mut source = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new(); let mut bytes = [0u8; 65536];
    loop { let n = source.read(&mut bytes).map_err(|e| e.to_string())?; if n == 0 { break; } hash.update(&bytes[..n]); }
    Ok(Backup { id, size: metadata.len(), sha256: format!("{:x}", hash.finalize()), created_at: metadata.modified().map_err(|e| e.to_string())?.duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?.as_secs() })
}

fn prepare(root: &Path, target: &Target, credentials: &Credentials) -> Result<(tempfile::NamedTempFile, Vec<(String, String)>), String> {
    validate(target)?;
    if target.tls && target.ca_file.as_deref().unwrap_or("").is_empty() {
        return Err("备份与恢复使用 PostgreSQL 客户端；TLS 连接请先选择 CA 证书用于主机名验证".into());
    }
    if credentials.password.contains(['\r', '\n']) { return Err("数据库密码不能包含换行".into()); }
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(root, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    let mut secret = tempfile::NamedTempFile::new_in(root).map_err(|e| e.to_string())?;
    let escape = |s: &str| s.replace('\\', "\\\\").replace(':', "\\:");
    writeln!(secret, "{}:{}:{}:{}:{}", escape(&target.host), target.port, escape(&target.database), escape(&target.user), escape(&credentials.password)).map_err(|e| e.to_string())?;
    secret.as_file().sync_all().map_err(|e| e.to_string())?;
    let mut env = vec![("PGPASSFILE".into(), secret.path().to_string_lossy().into_owned()), ("PGSSLMODE".into(), if target.tls { "verify-full" } else { "disable" }.into())];
    if let Some(ca) = &target.ca_file { env.push(("PGSSLROOTCERT".into(), ca.clone())); }
    Ok((secret, env))
}

fn connection_args(target: &Target) -> Vec<String> {
    vec!["--host".into(), target.host.clone(), "--port".into(), target.port.to_string(), "--username".into(), target.user.clone(), "--dbname".into(), target.database.clone(), "--no-password".into()]
}

pub(super) async fn create(root: &Path, target: &Target, credentials: &Credentials) -> Result<Backup, String> {
    let location = directory(root, target)?;
    let (secret, env) = prepare(&location, target, credentials)?;
    let destination = tempfile::NamedTempFile::new_in(&location).map_err(|e| e.to_string())?;
    let mut args = connection_args(target);
    args.extend(["--format=custom".into(), "--file".into(), destination.path().to_string_lossy().into_owned()]);
    let result = process::run_with_env(&process::executable("pg_dump")?, &args, &env, 900, 32768).await;
    drop(secret);
    result?;
    if destination.as_file().metadata().map_err(|e| e.to_string())?.len() == 0 { return Err("pg_dump 未产生备份文件".into()); }
    let name = format!("{}-{:016x}.dump", chrono::Utc::now().format("%Y%m%dT%H%M%S"), rand::random::<u64>());
    let final_path = location.join(name);
    destination.persist_noclobber(&final_path).map_err(|e| e.to_string())?;
    archive(&final_path)
}

pub(super) fn list(root: &Path, target: &Target) -> Result<Vec<Backup>, String> {
    let location = directory(root, target)?;
    let entries = match fs::read_dir(location) { Ok(e) => e, Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()), Err(e) => return Err(e.to_string()) };
    let mut files = Vec::new();
    for entry in entries {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().is_some_and(|x| x == "dump") { files.push(archive(&path)?); }
        if files.len() > 1000 { return Err("备份数量超过 1000，请在本机整理备份目录".into()); }
    }
    files.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| b.id.cmp(&a.id)));
    Ok(files)
}

pub(super) async fn restore(root: &Path, target: &Target, credentials: &Credentials, id: &str, expected_sha256: &str) -> Result<Backup, String> {
    if id.is_empty() || id.len() > 100 || !id.ends_with(".dump") || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'.')
        || expected_sha256.len() != 64 || !expected_sha256.bytes().all(|c| c.is_ascii_hexdigit()) { return Err("备份 ID 或摘要无效".into()); }
    let location = directory(root, target)?;
    let path = location.join(id);
    let candidate = archive(&path)?;
    if candidate.sha256 != expected_sha256 { return Err("备份摘要已改变，请刷新列表后重试".into()); }
    let tool = process::executable("pg_restore")?;
    process::run(&tool, &["--list".into(), path.to_string_lossy().into_owned()], 30, 32768).await?;
    // Never start a destructive restore if a fresh recovery point cannot be created.
    let recovery = create(root, target, credentials).await?;
    let (secret, env) = prepare(&location, target, credentials)?;
    let mut args = connection_args(target);
    args.extend(["--clean".into(), "--if-exists".into(), "--single-transaction".into(), "--no-owner".into(), "--no-privileges".into(), path.to_string_lossy().into_owned()]);
    let result = process::run_with_env(&tool, &args, &env, 900, 32768).await;
    drop(secret);
    result?;
    Ok(recovery)
}

fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> { app.path().app_data_dir().map_err(|e| e.to_string()) }

#[tauri::command]
pub async fn operations_pg_backups(app: tauri::AppHandle, target: Target) -> Result<Vec<Backup>, String> {
    let root = root(&app)?;
    tokio::task::spawn_blocking(move || list(&root, &target)).await.map_err(|_| "读取备份列表失败".to_string())?
}

#[tauri::command]
pub async fn operations_pg_backup(app: tauri::AppHandle, target: Target, credentials: Credentials) -> Result<Backup, String> {
    create(&root(&app)?, &target, &credentials).await
}

#[tauri::command]
pub async fn operations_pg_restore(app: tauri::AppHandle, target: Target, credentials: Credentials, backup_id: String, expected_sha256: String) -> Result<Backup, String> {
    restore(&root(&app)?, &target, &credentials, &backup_id, &expected_sha256).await
}
