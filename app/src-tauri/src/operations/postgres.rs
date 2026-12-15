use super::OperationsState;
use native_tls::{Certificate, Protocol, TlsConnector};
use postgres_native_tls::MakeTlsConnector;
use serde::{Deserialize, Serialize};
use sqlparser::{ast::Statement, dialect::PostgreSqlDialect, parser::Parser};
use std::{io::Read, net::IpAddr, path::Path, sync::Arc, time::{Duration, Instant}};
use tauri::Manager;
use tokio_postgres::{config::SslMode, Client, Config, NoTls};
use zeroize::Zeroize;

const ROW_LIMIT: usize = 200;
const CELL_LIMIT: usize = 1024;
const RESULT_LIMIT: usize = 2 * 1024 * 1024;
pub mod backup;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    pub(super) host: String,
    pub(super) port: u16,
    pub(super) user: String,
    pub(super) database: String,
    pub(super) tls: bool,
    pub(super) ca_file: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Credentials { pub(super) password: String }
impl Drop for Credentials { fn drop(&mut self) { self.password.zeroize(); } }

pub(super) struct Handle {
    client: tokio::sync::Mutex<Client>,
    driver: tokio::task::JoinHandle<()>,
}
impl Drop for Handle { fn drop(&mut self) { self.driver.abort(); } }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connected { session_id: String, database: String, user: String, version: String }
#[derive(Serialize)]
pub struct Column { name: String, data_type: String }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResult { columns: Vec<Column>, rows: Vec<Vec<Option<String>>>, truncated: bool, elapsed_ms: u128 }

fn database_error(error: tokio_postgres::Error) -> String {
    error.as_db_error().map(|e| format!("{} ({})", e.message(), e.code().code())).unwrap_or_else(|| error.to_string())
}

pub(super) fn validate(target: &Target) -> Result<(), String> {
    if target.host.is_empty() || target.host.len() > 253 || target.host.starts_with('-')
        || !target.host.chars().all(|c| c.is_ascii_alphanumeric() || ".-:".contains(c))
        || (target.host.contains(':') && target.host.parse::<std::net::Ipv6Addr>().is_err()) || target.port == 0
        || [&target.user, &target.database].iter().any(|s| s.is_empty() || s.len() > 256 || s.chars().any(char::is_control))
    { return Err("数据库主机、端口、用户或库名无效".into()); }
    if !target.tls && !target.host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback()) {
        return Err("非环回地址必须启用 TLS，并校验证书和主机名".into());
    }
    if let Some(path) = target.ca_file.as_ref().filter(|s| !s.is_empty()) {
        if !Path::new(path).is_absolute() { return Err("CA 证书需要绝对文件路径".into()); }
    }
    Ok(())
}

async fn connect(target: &Target, credentials: &Credentials) -> Result<Handle, String> {
    validate(target)?;
    if credentials.password.len() > 16384 { return Err("密码过长".into()); }
    let mut config = Config::new();
    config.host(&target.host).port(target.port).user(&target.user).dbname(&target.database)
        .password(&credentials.password).application_name("DevLauncher Operations")
        .connect_timeout(Duration::from_secs(10))
        .options("-c statement_timeout=10000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=15000");
    if target.tls {
        config.ssl_mode(SslMode::Require);
        let mut builder = TlsConnector::builder(); builder.min_protocol_version(Some(Protocol::Tlsv12));
        if let Some(path) = target.ca_file.as_ref().filter(|s| !s.is_empty()) {
            let mut bytes = Vec::new();
            std::fs::File::open(path).map_err(|e| e.to_string())?.take(1024 * 1024 + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
            if bytes.len() > 1024 * 1024 { return Err("CA 证书超过 1 MB".into()); }
            builder.add_root_certificate(Certificate::from_pem(&bytes).map_err(|e| e.to_string())?);
        }
        let tls = MakeTlsConnector::new(builder.build().map_err(|e| e.to_string())?);
        let (client, connection) = config.connect(tls).await.map_err(database_error)?;
        Ok(Handle { client: tokio::sync::Mutex::new(client), driver: tokio::spawn(async move { let _ = connection.await; }) })
    } else {
        config.ssl_mode(SslMode::Disable);
        let (client, connection) = config.connect(NoTls).await.map_err(database_error)?;
        Ok(Handle { client: tokio::sync::Mutex::new(client), driver: tokio::spawn(async move { let _ = connection.await; }) })
    }
}

fn read_query(sql: &str) -> Result<String, String> {
    if sql.len() > 65536 || sql.trim().is_empty() { return Err("SQL 不能为空或超过 64 KB".into()); }
    let parsed = Parser::parse_sql(&PostgreSqlDialect {}, sql).map_err(|e| format!("SQL 解析失败：{e}"))?;
    if parsed.len() != 1 { return Err("每次只允许一条只读查询".into()); }
    match &parsed[0] {
        Statement::Query(query) => Ok(query.to_string()),
        _ => Err("当前查询工具只执行 SELECT / WITH 查询，写入和事务控制不允许执行".into()),
    }
}

fn quote_identifier(name: &str) -> Result<String, String> {
    if name.is_empty() || name.len() > 256 || name.contains('\0') { return Err("表或 schema 名称无效".into()); }
    Ok(format!("\"{}\"", name.replace('"', "\"\"")))
}

async fn query(client: &mut Client, sql: &str) -> Result<QueryResult, String> {
    let sql = read_query(sql)?;
    let start = Instant::now();
    let transaction = client.build_transaction().read_only(true).start().await.map_err(database_error)?;
    transaction.batch_execute("SET LOCAL statement_timeout = '10s'; SET LOCAL lock_timeout = '2s';").await.map_err(database_error)?;
    let statement = transaction.prepare(&sql).await.map_err(database_error)?;
    let columns: Vec<_> = statement.columns().iter().map(|c| Column { name: c.name().into(), data_type: c.type_().name().into() }).collect();
    if columns.is_empty() || columns.len() > 64 { return Err("只读查询需要返回 1 到 64 列".into()); }
    let aliases: Vec<_> = (0..columns.len()).map(|i| format!("c{i}")).collect();
    let values = aliases.iter().map(|a| format!("left(_dl.{a}::text,{CELL_LIMIT})")).collect::<Vec<_>>().join(",");
    // Positional aliases preserve duplicate output names; the server formats all PG types as text.
    let wrapped = format!("SELECT json_build_array({values})::text FROM ({sql}) AS _dl({}) LIMIT {}", aliases.join(","), ROW_LIMIT + 1);
    let result = transaction.query(&wrapped, &[]).await.map_err(database_error)?;
    let mut rows = Vec::new(); let mut bytes = 0; let mut truncated = result.len() > ROW_LIMIT;
    for row in result.into_iter().take(ROW_LIMIT) {
        let json: String = row.try_get(0).map_err(database_error)?;
        bytes += json.len();
        if bytes > RESULT_LIMIT { truncated = true; break; }
        let values: Vec<Option<String>> = serde_json::from_str(&json).map_err(|e| e.to_string())?;
        truncated |= values.iter().flatten().any(|v| v.chars().count() >= CELL_LIMIT);
        rows.push(values);
    }
    transaction.rollback().await.map_err(database_error)?;
    Ok(QueryResult { columns, rows, truncated, elapsed_ms: start.elapsed().as_millis() })
}

#[tauri::command]
pub async fn operations_pg_connect(app: tauri::AppHandle, target: Target, credentials: Credentials) -> Result<Connected, String> {
    let state = app.state::<OperationsState>(); let _guard = state.pg_gate.lock().await;
    if state.pg_sessions.lock().map_err(|e| e.to_string())?.len() >= 8 { return Err("最多打开 8 个数据库连接，请先断开不用的连接".into()); }
    let handle = tokio::time::timeout(Duration::from_secs(12), connect(&target, &credentials)).await.map_err(|_| "数据库连接超时".to_string())??;
    let info = tokio::time::timeout(Duration::from_secs(10), async {
        handle.client.lock().await.query_one("SELECT current_database(), current_user, version()", &[]).await.map_err(database_error)
    }).await.map_err(|_| "读取数据库信息超时".to_string())??;
    let session_id = format!("pg-{:032x}", rand::random::<u128>());
    let result = Connected { session_id: session_id.clone(), database: info.get(0), user: info.get(1), version: info.get(2) };
    state.pg_sessions.lock().map_err(|e| e.to_string())?.insert(session_id, Arc::new(handle));
    Ok(result)
}

async fn execute(app: tauri::AppHandle, id: String, sql: String) -> Result<QueryResult, String> {
    let handle = app.state::<OperationsState>().pg_sessions.lock().map_err(|e| e.to_string())?.get(&id).cloned().ok_or("数据库连接已关闭")?;
    let mut client = handle.client.try_lock().map_err(|_| "该数据库连接正在执行查询")?;
    match tokio::time::timeout(Duration::from_secs(15), query(&mut client, &sql)).await {
        Ok(result) => result,
        Err(_) => { handle.driver.abort(); app.state::<OperationsState>().pg_sessions.lock().map_err(|e| e.to_string())?.remove(&id); Err("查询超时，连接已关闭；请重新连接".into()) }
    }
}

#[tauri::command]
pub async fn operations_pg_query(app: tauri::AppHandle, session_id: String, sql: String) -> Result<QueryResult, String> {
    execute(app, session_id, sql).await
}

#[tauri::command]
pub async fn operations_pg_catalog(app: tauri::AppHandle, session_id: String, kind: String) -> Result<QueryResult, String> {
    let sql = match kind.as_str() {
        "databases" => "SELECT datname AS database FROM pg_database WHERE datallowconn AND NOT datistemplate AND has_database_privilege(oid, 'CONNECT') ORDER BY datname",
        "tables" => "SELECT table_schema AS schema, table_name AS name, table_type AS type FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY table_schema, table_name",
        _ => return Err("不支持的数据库目录类型".into()),
    };
    execute(app, session_id, sql.into()).await
}

#[tauri::command]
pub async fn operations_pg_table(app: tauri::AppHandle, session_id: String, schema: String, table: String) -> Result<QueryResult, String> {
    execute(app, session_id, format!("SELECT * FROM {}.{}", quote_identifier(&schema)?, quote_identifier(&table)?)).await
}

#[tauri::command]
pub fn operations_pg_disconnect(app: tauri::AppHandle, session_id: String) -> Result<(), String> {
    if let Some(handle) = app.state::<OperationsState>().pg_sessions.lock().map_err(|e| e.to_string())?.remove(&session_id) { handle.driver.abort(); }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "Starts an isolated PostgreSQL 17 instance on a temporary loopback port"]
    async fn real_postgres_read_limits_write_rejection_and_disconnect() {
        use std::{fs, net::TcpListener, process::{Child, Command, Stdio}};
        const BIN: &str = "/opt/homebrew/opt/postgresql@17/bin";
        struct Fixture { child: Child, root: tempfile::TempDir }
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = Command::new(format!("{BIN}/pg_ctl"))
                    .args(["-D", self.root.path().join("data").to_str().unwrap(), "-m", "immediate", "-w", "-t", "5", "stop"])
                    .stdout(Stdio::null()).stderr(Stdio::null()).status();
                let _ = self.child.kill();
                let _ = self.child.wait();
            }
        }
        let root = tempfile::tempdir().unwrap();
        let password = "temporary-integration-only";
        fs::write(root.path().join("password"), password).unwrap();
        let init = Command::new(format!("{BIN}/initdb"))
            .arg("-D").arg(root.path().join("data"))
            .args(["-U", "fixture", "--auth-host=scram-sha-256", "--auth-local=scram-sha-256", "--no-locale", "-E", "UTF8", "--no-sync"])
            .arg("--pwfile").arg(root.path().join("password")).output().unwrap();
        assert!(init.status.success(), "{}", String::from_utf8_lossy(&init.stderr));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port(); drop(listener);
        let log = fs::File::create(root.path().join("server.log")).unwrap();
        let child = Command::new(format!("{BIN}/postgres"))
            .arg("-D").arg(root.path().join("data"))
            .args(["-h", "127.0.0.1", "-p", &port.to_string(), "-c", "unix_socket_directories=", "-c", "max_connections=10", "-c", "shared_buffers=16MB"])
            .stdin(Stdio::null()).stdout(Stdio::from(log.try_clone().unwrap())).stderr(Stdio::from(log)).spawn().unwrap();
        let mut fixture = Fixture { child, root };
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let log = fs::read_to_string(fixture.root.path().join("server.log")).unwrap();
            if log.contains("ready to accept connections") { break; }
            assert!(fixture.child.try_wait().unwrap().is_none(), "{log}");
            assert!(Instant::now() < deadline, "{log}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let target = Target { host: "127.0.0.1".into(), port, user: "fixture".into(), database: "postgres".into(), tls: false, ca_file: None };
        assert!(connect(&target, &Credentials { password: "incorrect".into() }).await.is_err());
        let handle = connect(&target, &Credentials { password: password.into() }).await.unwrap();
        let mut client = handle.client.lock().await;
        client.batch_execute("CREATE TABLE sample (value integer); INSERT INTO sample VALUES (7); CREATE FUNCTION try_write() RETURNS integer LANGUAGE plpgsql AS $$ BEGIN INSERT INTO sample VALUES (8); RETURN 8; END $$;").await.unwrap();
        let result = query(&mut client, "SELECT 1 AS same, 2 AS same, NULL::text AS empty, ARRAY[1,2] AS items").await.unwrap();
        assert_eq!(result.columns[0].name, result.columns[1].name);
        assert_eq!(result.rows[0], vec![Some("1".into()), Some("2".into()), None, Some("{1,2}".into())]);
        assert!(!result.truncated);
        let result = query(&mut client, "SELECT generate_series(1,250)").await.unwrap();
        assert_eq!(result.rows.len(), 200); assert!(result.truncated);
        let result = query(&mut client, "SELECT repeat('界',1100)").await.unwrap();
        assert_eq!(result.rows[0][0].as_ref().unwrap().chars().count(), 1024); assert!(result.truncated);
        for sql in ["SELECT try_write()", "WITH changed AS (DELETE FROM sample RETURNING *) SELECT * FROM changed", "SELECT * INTO forbidden FROM sample", "SELECT 1 / 0", "DELETE FROM sample"] {
            assert!(query(&mut client, sql).await.is_err(), "{sql}");
            assert_eq!(query(&mut client, "SELECT count(*) FROM sample").await.unwrap().rows[0][0].as_deref(), Some("1"));
        }
        let start = Instant::now();
        assert!(query(&mut client, "SELECT pg_sleep(20)").await.is_err());
        assert!(start.elapsed() < Duration::from_secs(13));
        assert!(query(&mut client, "SELECT 1").await.is_ok());
        let backup_root = fixture.root.path().join("backups");
        let credentials = Credentials { password: password.into() };
        let saved = backup::create(&backup_root, &target, &credentials).await.unwrap();
        assert_eq!(backup::list(&backup_root, &target).unwrap().len(), 1);
        client.batch_execute("INSERT INTO sample VALUES (9)").await.unwrap();
        assert_eq!(query(&mut client, "SELECT count(*) FROM sample").await.unwrap().rows[0][0].as_deref(), Some("2"));
        assert!(backup::restore(&backup_root, &target, &credentials, &saved.id, &"0".repeat(64)).await.is_err());
        let recovery = backup::restore(&backup_root, &target, &credentials, &saved.id, &saved.sha256).await.unwrap();
        assert_eq!(query(&mut client, "SELECT count(*) FROM sample").await.unwrap().rows[0][0].as_deref(), Some("1"));
        assert_eq!(backup::list(&backup_root, &target).unwrap().len(), 2);
        assert_ne!(recovery.id, saved.id);
        let pending = query(&mut client, "SELECT pg_sleep(20)");
        let disconnect = async { tokio::time::sleep(Duration::from_millis(100)).await; handle.driver.abort(); };
        let (result, _) = tokio::time::timeout(Duration::from_secs(3), async { tokio::join!(pending, disconnect) }).await.unwrap();
        assert!(result.is_err());
    }
    #[test]
    fn accepts_one_query_and_rejects_control_writes_and_meta_commands() {
        for sql in ["SELECT 1; DROP TABLE x", "DELETE FROM x", "COMMIT", "SET transaction_read_only=off", "\\! touch /tmp/x", "COPY x TO PROGRAM 'id'"] { assert!(read_query(sql).is_err(), "{sql}"); }
        assert!(read_query("/* test */ WITH x AS (SELECT 1) SELECT * FROM x;").is_ok());
        assert!(read_query("SELECT ';' AS text").is_ok());
        assert_eq!(quote_identifier("a\"b").unwrap(), "\"a\"\"b\"");
    }
    #[test]
    fn rejects_unencrypted_remote_targets() {
        let mut target = Target { host: "db.example.test".into(), port: 5432, user: "operator".into(), database: "app".into(), tls: false, ca_file: None };
        assert!(validate(&target).is_err()); target.tls = true; assert!(validate(&target).is_ok());
        target.tls = false; target.host = "127.0.0.1".into(); assert!(validate(&target).is_ok());
        target.host = "::1".into(); assert!(validate(&target).is_ok());
    }
}
