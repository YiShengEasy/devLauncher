use super::{process, OperationsState};
use quick_xml::{events::Event, Reader};
use serde::{Deserialize, Serialize};
use sqlparser::{ast::{Query, SetExpr, Statement}, dialect::MySqlDialect, parser::Parser};
use std::{io::{Read, Write}, net::IpAddr, path::{Path, PathBuf}};
use tauri::Manager;
use zeroize::{Zeroize, Zeroizing};

const KEYRING_SERVICE: &str = "devlauncher-mysql";

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    host: String,
    port: u16,
    user: String,
    database: String,
    tls: bool,
    ca_file: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Profile { id: String, name: String, environment: String, target: Target }

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Catalog { schema_version: u32, revision: u64, profiles: Vec<Profile> }
impl Default for Catalog {
    fn default() -> Self { Self { schema_version: 1, revision: 0, profiles: vec![] } }
}

fn catalog_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("operations-mysql.json"))
}

fn validate_catalog(catalog: &Catalog) -> Result<(), String> {
    if catalog.schema_version != 1 || catalog.profiles.len() > 128 { return Err("MySQL 连接配置版本或数量无效".into()); }
    let mut ids = std::collections::HashSet::new();
    for p in &catalog.profiles {
        if p.id.is_empty() || p.id.len() > 100 || !p.id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') || !ids.insert(&p.id)
            || p.name.trim().is_empty() || p.name.len() > 100 || p.name.chars().any(char::is_control)
            || !["local", "test", "production"].contains(&p.environment.as_str()) { return Err("MySQL 连接名称或环境无效".into()); }
        validate(&p.target)?;
    }
    Ok(())
}

fn load(path: &Path) -> Result<Catalog, String> {
    let file = match std::fs::File::open(path) { Ok(f) => f, Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Catalog::default()), Err(e) => return Err(e.to_string()) };
    let mut bytes = Vec::new(); file.take(1024 * 1024 + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() > 1024 * 1024 { return Err("MySQL 连接配置过大".into()); }
    let catalog: Catalog = serde_json::from_slice(&bytes).map_err(|_| "MySQL 连接配置损坏，未覆盖原文件".to_string())?;
    validate_catalog(&catalog)?; Ok(catalog)
}

fn save(path: &Path, mut catalog: Catalog) -> Result<Catalog, String> {
    validate_catalog(&catalog)?;
    if load(path)?.revision != catalog.revision { return Err("连接配置已变化，请刷新后重试".into()); }
    catalog.revision += 1;
    let bytes = serde_json::to_vec_pretty(&catalog).map_err(|e| e.to_string())?;
    if bytes.len() > 1024 * 1024 { return Err("MySQL 连接配置过大".into()); }
    let parent = path.parent().ok_or("配置路径无效")?; std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; file.as_file().set_permissions(std::fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?; }
    file.write_all(&bytes).map_err(|e| e.to_string())?; file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?; Ok(catalog)
}

#[tauri::command]
pub fn operations_mysql_profiles_load(app: tauri::AppHandle) -> Result<Catalog, String> { load(&catalog_path(&app)?) }

#[tauri::command]
pub async fn operations_mysql_profiles_save(app: tauri::AppHandle, catalog: Catalog) -> Result<Catalog, String> {
    let state = app.state::<OperationsState>(); let _guard = state.mysql_gate.lock().await;
    let path = catalog_path(&app)?;
    let current = load(&path)?;
    if current.profiles.iter().any(|old| !catalog.profiles.iter().any(|new| new.id == old.id)) {
        return Err("请使用删除连接操作，以同时清除系统钥匙串中的密码".into());
    }
    save(&path, catalog)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Credentials { password: String }
impl Drop for Credentials { fn drop(&mut self) { self.password.zeroize(); } }

fn profile_id_valid(id: &str) -> bool {
    !id.is_empty() && id.len() <= 100 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn profile_for_secret<'a>(catalog: &'a Catalog, id: &str, target: Option<&Target>) -> Result<&'a Profile, String> {
    let profile = catalog.profiles.iter().find(|p| p.id == id).ok_or("连接已删除，请重新选择")?;
    if target.is_some_and(|value| value != &profile.target) {
        return Err("连接地址或账号已修改，请先保存连接".into());
    }
    Ok(profile)
}

fn secret_entry(profile_id: &str) -> Result<keyring::Entry, String> {
    if !profile_id_valid(profile_id) { return Err("连接标识无效".into()); }
    keyring::Entry::new(KEYRING_SERVICE, profile_id).map_err(|e| format!("无法访问系统钥匙串：{e}"))
}

fn load_secret(profile_id: &str) -> Result<Option<Zeroizing<String>>, String> {
    match secret_entry(profile_id)?.get_password() {
        Ok(password) if !password.is_empty() => Ok(Some(Zeroizing::new(password))),
        Ok(_) | Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("读取系统钥匙串失败：{e}")),
    }
}

fn delete_secret(profile_id: &str) -> Result<(), String> {
    match secret_entry(profile_id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("删除系统钥匙串密码失败：{e}")),
    }
}

#[tauri::command]
pub fn operations_mysql_secret_status(app: tauri::AppHandle, profile_id: String) -> Result<bool, String> {
    profile_for_secret(&load(&catalog_path(&app)?)?, &profile_id, None)?;
    Ok(load_secret(&profile_id)?.is_some())
}

#[tauri::command]
pub async fn operations_mysql_secret_save(app: tauri::AppHandle, profile_id: String, credentials: Credentials) -> Result<(), String> {
    let state = app.state::<OperationsState>(); let _guard = state.mysql_gate.lock().await;
    profile_for_secret(&load(&catalog_path(&app)?)?, &profile_id, None)?;
    if credentials.password.is_empty() || credentials.password.len() > 16384 || credentials.password.chars().any(char::is_control) {
        return Err("请输入有效的 MySQL 密码".into());
    }
    secret_entry(&profile_id)?.set_password(&credentials.password).map_err(|e| format!("保存到系统钥匙串失败：{e}"))
}

#[tauri::command]
pub async fn operations_mysql_profile_remove(app: tauri::AppHandle, profile_id: String, revision: u64) -> Result<Catalog, String> {
    let state = app.state::<OperationsState>(); let _guard = state.mysql_gate.lock().await;
    let path = catalog_path(&app)?;
    let mut catalog = load(&path)?;
    if catalog.revision != revision { return Err("连接配置已变化，请刷新后重试".into()); }
    profile_for_secret(&catalog, &profile_id, None)?;
    let old_password = load_secret(&profile_id)?;
    delete_secret(&profile_id)?;
    catalog.profiles.retain(|profile| profile.id != profile_id);
    match save(&path, catalog) {
        Ok(saved) => Ok(saved),
        Err(error) => {
            if let Some(password) = old_password {
                secret_entry(&profile_id)?.set_password(&password).map_err(|e| format!("配置未删除，但恢复钥匙串密码失败：{e}"))?;
            }
            Err(error)
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultSet { columns: Vec<String>, rows: Vec<Vec<Option<String>>>, truncated: bool }

fn validate(target: &Target) -> Result<(), String> {
    if target.host.is_empty() || target.host.len() > 253 || target.host.starts_with('-')
        || !target.host.chars().all(|c| c.is_ascii_alphanumeric() || ".-:".contains(c))
        || target.port == 0 || [&target.user, &target.database].iter().any(|s| s.is_empty() || s.len() > 128 || !s.chars().all(|c| c.is_ascii_alphanumeric() || "_-".contains(c)))
    { return Err("MySQL 地址、端口、用户或数据库名无效".into()); }
    if !target.tls && !target.host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback()) {
        return Err("非本机 MySQL 必须启用 TLS 及主机名校验".into());
    }
    if target.tls && target.ca_file.as_deref().is_none_or(str::is_empty) {
        return Err("TLS 连接需选择 CA 证书".into());
    }
    if target.ca_file.as_ref().is_some_and(|p| !p.is_empty() && !Path::new(p).is_absolute()) {
        return Err("CA 证书必须使用绝对路径".into());
    }
    Ok(())
}

fn read_query(sql: &str) -> Result<String, String> {
    if sql.trim().is_empty() || sql.len() > 65536 { return Err("SQL 不能为空或超过 64 KB".into()); }
    let statements = Parser::parse_sql(&MySqlDialect {}, sql).map_err(|e| format!("SQL 解析失败：{e}"))?;
    if statements.len() != 1 { return Err("每次只允许一条查询".into()); }
    match &statements[0] {
        Statement::Query(q) if query_read_only(q) => Ok(q.to_string()),
        _ => Err("仅允许 SELECT / WITH 查询".into()),
    }
}

fn query_read_only(query: &Query) -> bool {
    if !query.locks.is_empty() || query.with.as_ref().is_some_and(|with| with.cte_tables.iter().any(|cte| !query_read_only(&cte.query))) {
        return false;
    }
    fn set_read_only(set: &SetExpr) -> bool {
        match set {
            SetExpr::Select(select) => select.into.is_none(),
            SetExpr::Query(query) => query_read_only(query),
            SetExpr::SetOperation { left, right, .. } => set_read_only(left) && set_read_only(right),
            _ => false,
        }
    }
    set_read_only(&query.body)
}

fn parse_xml(xml: &str) -> Result<ResultSet, String> {
    let mut reader = Reader::from_str(xml);
    let mut columns = Vec::new(); let mut rows = Vec::new(); let mut row = Vec::new();
    let mut field: Option<(String, bool, String)> = None; let mut truncated = false;
    loop {
        match reader.read_event().map_err(|e| format!("MySQL XML 无效：{e}"))? {
            Event::Start(e) if e.name().as_ref() == b"row" => row = Vec::new(),
            Event::Start(e) if e.name().as_ref() == b"field" => {
                let mut name = String::new(); let mut nil = false;
                for attr in e.attributes() {
                    let attr = attr.map_err(|e| e.to_string())?;
                    if attr.key.as_ref() == b"name" { name = attr.unescape_value().map_err(|e| e.to_string())?.into_owned(); }
                    if attr.key.as_ref() == b"xsi:nil" && attr.value.as_ref() == b"true" { nil = true; }
                }
                field = Some((name, nil, String::new()));
            }
            Event::Empty(e) if e.name().as_ref() == b"field" => {
                let mut name = String::new();
                for attr in e.attributes() { let attr = attr.map_err(|e| e.to_string())?; if attr.key.as_ref() == b"name" { name = attr.unescape_value().map_err(|e| e.to_string())?.into_owned(); } }
                if rows.is_empty() { columns.push(name); }
                row.push(None);
            }
            Event::Text(e) => if let Some((_, _, value)) = &mut field { value.push_str(&e.xml_content().map_err(|e| e.to_string())?); },
            Event::CData(e) => if let Some((_, _, value)) = &mut field { value.push_str(&e.decode().map_err(|e| e.to_string())?); },
            Event::GeneralRef(e) => if let Some((_, _, value)) = &mut field {
                let ch = match e.decode().map_err(|e| e.to_string())?.as_ref() {
                    "amp" => '&', "lt" => '<', "gt" => '>', "quot" => '"', "apos" => '\'',
                    _ => e.resolve_char_ref().map_err(|e| e.to_string())?.ok_or("未知 XML 实体")?,
                };
                value.push(ch);
            },
            Event::End(e) if e.name().as_ref() == b"field" => if let Some((name, nil, value)) = field.take() {
                if rows.is_empty() { columns.push(name); }
                row.push(if nil { None } else { Some(value.chars().take(1024).collect()) });
                truncated |= value.chars().count() > 1024;
            },
            Event::End(e) if e.name().as_ref() == b"row" => {
                if rows.len() < 200 { rows.push(std::mem::take(&mut row)); } else { truncated = true; }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(ResultSet { columns, rows, truncated })
}

async fn execute(target: Target, credentials: Credentials, sql: String) -> Result<ResultSet, String> {
    validate(&target)?;
    if credentials.password.is_empty() { return Err("请先输入 MySQL 密码，或为连接保存钥匙串密码".into()); }
    if credentials.password.len() > 16384 || credentials.password.chars().any(char::is_control) { return Err("MySQL 密码包含不支持的字符或过长".into()); }
    let query = read_query(&sql)?;
    let mut config = tempfile::NamedTempFile::new().map_err(|e| e.to_string())?;
    #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; config.as_file().set_permissions(std::fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?; }
    // MySQL option-file quoting; the file exists only for this bounded command.
    let escape = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    write!(config, "[client]\nhost=\"{}\"\nport={}\nuser=\"{}\"\npassword=\"{}\"\n", target.host, target.port, target.user, escape(&credentials.password)).map_err(|e| e.to_string())?;
    config.flush().map_err(|e| e.to_string())?;
    let mut args = vec![format!("--defaults-file={}", config.path().display()), "--protocol=TCP".into(), "--connect-timeout=10".into(), "--xml".into()];
    if target.tls { args.push("--ssl-mode=VERIFY_IDENTITY".into()); args.push(format!("--ssl-ca={}", target.ca_file.unwrap_or_default())); }
    else { args.push("--ssl-mode=DISABLED".into()); args.push("--get-server-public-key".into()); }
    args.push(format!("--database={}", target.database));
    args.push("--execute".into());
    args.push(format!("SET SESSION MAX_EXECUTION_TIME=10000; START TRANSACTION READ ONLY; {query}; ROLLBACK"));
    let output = process::run(&process::executable("mysql")?, &args, 15, 2 * 1024 * 1024).await.map_err(|error| {
        if error.contains("ERROR 1045") {
            "MySQL 认证失败：请检查用户名、密码，以及账号是否允许从 Docker 网关地址连接".to_string()
        } else { error }
    })?;
    let mut result = parse_xml(&output.stdout)?; result.truncated |= output.truncated; Ok(result)
}

#[tauri::command]
pub async fn operations_mysql_query(app: tauri::AppHandle, profile_id: Option<String>, target: Target, credentials: Option<Credentials>, sql: String) -> Result<ResultSet, String> {
    let credentials = match credentials {
        Some(value) if !value.password.is_empty() => value,
        _ => {
            let id = profile_id.ok_or("请先保存连接并输入密码".to_string())?;
            profile_for_secret(&load(&catalog_path(&app)?)?, &id, Some(&target))?;
            let mut password = load_secret(&id)?.ok_or("此连接尚未保存密码，请输入密码后保存连接".to_string())?;
            Credentials { password: std::mem::take(&mut *password) }
        }
    };
    execute(target, credentials, sql).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn query_is_read_only_and_single_statement() {
        assert!(read_query("SELECT 1").is_ok());
        assert!(read_query("DELETE FROM users").is_err());
        assert!(read_query("SELECT 1; DROP TABLE users").is_err());
        assert!(read_query("SELECT 1 INTO OUTFILE '/tmp/x'").is_err());
        assert!(read_query("SELECT 1 FOR UPDATE").is_err());
    }
    #[tokio::test]
    async fn empty_password_is_rejected_before_invoking_mysql() {
        let target = Target { host: "127.0.0.1".into(), port: 3306, user: "reader".into(), database: "sample".into(), tls: false, ca_file: None };
        let error = execute(target, Credentials { password: String::new() }, "SELECT 1".into()).await.err().unwrap();
        assert!(error.contains("请先输入 MySQL 密码"));
    }
    #[test]
    fn parses_mysql_xml_with_null_and_escaping() {
        let result = parse_xml(r#"<?xml version="1.0"?><resultset><row><field name="id">1</field><field name="text">a&amp;b</field><field name="missing" xsi:nil="true" /></row></resultset>"#).unwrap();
        assert_eq!(result.columns, ["id", "text", "missing"]);
        assert_eq!(result.rows[0][0].as_deref(), Some("1"));
        assert_eq!(result.rows[0][1].as_deref(), Some("a&b"));
        assert_eq!(result.rows[0][2], None);
    }
    #[test]
    fn profiles_persist_without_password_and_use_revision() {
        let path = tempfile::tempdir().unwrap(); let file = path.path().join("mysql.json");
        let catalog: Catalog = serde_json::from_value(serde_json::json!({"schemaVersion":1,"revision":0,"profiles":[{"id":"local","name":"本地 MySQL","environment":"local","target":{"host":"127.0.0.1","port":3306,"user":"app","database":"app","tls":false,"caFile":null}}]})).unwrap();
        let saved = save(&file, catalog.clone()).unwrap();
        assert_eq!(load(&file).unwrap().revision, 1);
        assert!(save(&file, catalog).is_err());
        assert!(!std::fs::read_to_string(file).unwrap().contains("password"));
        assert_eq!(saved.profiles[0].target.port, 3306);
        assert!(profile_for_secret(&saved, "local", Some(&saved.profiles[0].target)).is_ok());
        let mut changed = saved.profiles[0].target.clone(); changed.port = 3307;
        assert!(profile_for_secret(&saved, "local", Some(&changed)).is_err());
        assert!(profile_for_secret(&saved, "missing", None).is_err());
    }
    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "starts and removes a dedicated disposable MySQL Docker container"]
    async fn real_docker_mysql_read_only_query() {
        use std::process::Command;
        struct Fixture(String);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = Command::new("docker").args(["--host", "unix:///var/run/docker.sock", "rm", "-f", &self.0]).output();
            }
        }
        let name = format!("devlauncher-mysql-test-{}", std::process::id());
        let password = "devlauncher-test-only-password";
        let started = Command::new("docker").args(["--host", "unix:///var/run/docker.sock", "run", "-d", "--rm", "--name", &name, "-e", &format!("MYSQL_ROOT_PASSWORD={password}"), "-p", "127.0.0.1::3306", "mysql:8.4"]).output().unwrap();
        assert!(started.status.success(), "{}", String::from_utf8_lossy(&started.stderr));
        let _fixture = Fixture(name.clone());
        let port_output = Command::new("docker").args(["--host", "unix:///var/run/docker.sock", "port", &name, "3306/tcp"]).output().unwrap();
        assert!(port_output.status.success());
        let port: u16 = String::from_utf8_lossy(&port_output.stdout).trim().rsplit(':').next().unwrap().parse().unwrap();
        let target = Target { host: "127.0.0.1".into(), port, user: "root".into(), database: "mysql".into(), tls: false, ca_file: None };
        let mut result = None;
        for _ in 0..30 {
            result = Some(execute(target.clone(), Credentials { password: password.into() }, "SELECT 1 AS answer, NULL AS missing".into()).await);
            if result.as_ref().is_some_and(Result::is_ok) { break; }
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        }
        let result = result.unwrap().unwrap();
        assert_eq!(result.columns, ["answer", "missing"]);
        assert_eq!(result.rows, vec![vec![Some("1".into()), None]]);
        let default_query = execute(target.clone(), Credentials { password: password.into() }, "SELECT VERSION() AS version, DATABASE() AS db_name".into()).await.unwrap();
        assert_eq!(default_query.columns, ["version", "db_name"]);
        assert_eq!(default_query.rows[0][1].as_deref(), Some("mysql"));
        assert!(execute(target.clone(), Credentials { password: password.into() }, "CREATE TABLE nope (x int)".into()).await.is_err());
    }
}
