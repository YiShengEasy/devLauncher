import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { wrapPanelTab } from "./panelFocus";
import { Button, Input, Select, TextArea, isSelectPopupTarget } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { Copy, Database, FileKey2, Play, RefreshCw, Table2, Unplug, X } from "lucide-react";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import "./postgres.css";

interface Connected { sessionId: string; database: string; user: string; version: string }
interface QueryResult { columns: { name: string; data_type: string }[]; rows: (string | null)[][]; truncated: boolean; elapsedMs: number }
interface Backup { id: string; size: number; sha256: string; createdAt: number }

export function PostgresPanel({ preview, onClose, initialSql }: { preview: boolean; initialSql?: string; onClose: () => void }) {
  const [host, setHost] = useState("127.0.0.1"), [port, setPort] = useState("5432");
  const [user, setUser] = useState(""), [database, setDatabase] = useState("postgres"), [password, setPassword] = useState("");
  const [tls, setTls] = useState(true), [caFile, setCaFile] = useState("");
  const [environment, setEnvironment] = useState("test");
  const [connection, setConnection] = useState<Connected | null>(null);
  const [kind, setKind] = useState<"tables" | "databases" | "backups">("tables"), [catalog, setCatalog] = useState<QueryResult | null>(null);
  const [backups, setBackups] = useState<Backup[]>([]), [backupPassword, setBackupPassword] = useState("");
  const [sql, setSql] = useState(initialSql ?? "SELECT current_database(), current_user, now();"), [result, setResult] = useState<QueryResult | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const panel = useRef<HTMLDivElement>(null), id = useRef(""), lock = useRef(false), mounted = useRef(true);
  const { confirm, dialog } = useConfirmDialog();
  const target = `${user}@${host}:${port}/${database}`;
  const pgTarget = { host: host.trim(), port: Number(port), user, database, tls, caFile: caFile || null };
  const request = async (action: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (e) { if (mounted.current) setError(nativeMessage(e)); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  };
  const disconnect = async () => {
    if (id.current) await invoke("operations_pg_disconnect", { sessionId: id.current });
    id.current = ""; setConnection(null); setCatalog(null); setResult(null); setPassword(""); setBackupPassword(""); setBackups([]);
  };
  const close = async () => {
    if (busy && !connection) return;
    if (connection && !await confirm({ title: tr("关闭数据库连接", "Close connection"), message: `${target}\n${busy ? tr("当前查询将中止。", "The current query will stop.") : tr("未提交的事务会回滚。", "Uncommitted transactions will roll back.")}`, confirmLabel: tr("断开并关闭", "Disconnect and close") })) return;
    try { await disconnect(); onClose(); } catch (e) { setError(nativeMessage(e)); }
  };
  useEffect(() => {
    mounted.current = true; panel.current?.focus();
    return () => { mounted.current = false; if (id.current) void invoke("operations_pg_disconnect", { sessionId: id.current }).catch(() => {}); };
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (isSelectPopupTarget(e.target)) return;
      if (dialog || e.defaultPrevented) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); void close(); }
      wrapPanelTab(e, panel.current);
    }; window.addEventListener("keydown", key, true); return () => window.removeEventListener("keydown", key, true);
  }, [dialog, busy, connection, target]);
  const loadCatalog = async (sessionId: string, next: "tables" | "databases") => {
    setCatalog(null); setKind(next);
    const value = await invoke<QueryResult>("operations_pg_catalog", { sessionId, kind: next });
    if (mounted.current && id.current === sessionId) setCatalog(value);
  };
  const connect = () => request(async () => {
    if (environment === "production" && !await confirm({ title: tr("连接生产数据库", "Connect to production"), message: target, confirmLabel: tr("连接", "Connect") })) return;
    const credentials = { password }; setPassword("");
    const value = await invoke<Connected>("operations_pg_connect", { target: pgTarget, credentials });
    if (!mounted.current) { await invoke("operations_pg_disconnect", { sessionId: value.sessionId }); return; }
    id.current = value.sessionId; setConnection(value); setResult(null); await loadCatalog(value.sessionId, "tables");
  });
  const run = () => request(async () => {
    const sessionId = id.current; setResult(null);
    const value = await invoke<QueryResult>("operations_pg_query", { sessionId, sql });
    if (mounted.current && id.current === sessionId) setResult(value);
  });
  const previewTable = (schema: string, table: string) => request(async () => {
    const sessionId = id.current; setResult(null);
    setSql(`SELECT * FROM "${schema.replaceAll('"', '""')}"."${table.replaceAll('"', '""')}";`);
    const value = await invoke<QueryResult>("operations_pg_table", { sessionId, schema, table });
    if (mounted.current && id.current === sessionId) setResult(value);
  });
  const switchDatabase = async (next: string) => {
    if (busy || next === database) return;
    if (!await confirm({ title: tr("切换数据库", "Switch database"), message: tr(`${database} → ${next}\n当前连接会断开，需要重新认证。`, `${database} → ${next}\nThis disconnects the current session and requires authentication.`), confirmLabel: tr("切换", "Switch") })) return;
    await request(async () => { await disconnect(); setDatabase(next); });
  };
  const loadBackups = () => request(async () => {
    const value = await invoke<Backup[]>("operations_pg_backups", { target: pgTarget });
    if (mounted.current) { setBackups(value); setKind("backups"); }
  });
  const createBackup = () => request(async () => {
    if (!backupPassword) throw new Error(tr("请输入数据库密码", "Enter database password"));
    if (!await confirm({ title: tr("备份数据库", "Back up database"), message: tr(`${target}\n备份文件将保存在本机应用数据目录，不会自动上传或加密。`, `${target}\nBackup stays in local app data without automatic encryption or upload.`), confirmLabel: tr("开始备份", "Start backup") })) return;
    const credentials = { password: backupPassword }; setBackupPassword("");
    const value = await invoke<Backup>("operations_pg_backup", { target: pgTarget, credentials });
    if (mounted.current) { setNotice(tr(`备份完成：${value.id}`, `Backup complete: ${value.id}`)); setBackups(await invoke<Backup[]>("operations_pg_backups", { target: pgTarget })); }
  });
  const restoreBackup = (backup: Backup) => request(async () => {
    if (!backupPassword) throw new Error(tr("请输入数据库密码", "Enter database password"));
    if (!await confirm({ title: tr("恢复数据库", "Restore database"), message: tr(`${target}\n将清理并恢复为 ${backup.id} 的内容。恢复前会自动另存当前数据库；操作失败会回滚恢复事务。`, `${target}\nClear and restore from ${backup.id}. The current database is backed up first. Failed transactions roll back.`), confirmLabel: tr("备份当前库并恢复", "Back up and restore") })) return;
    const credentials = { password: backupPassword }; setBackupPassword("");
    const recovery = await invoke<Backup>("operations_pg_restore", { target: pgTarget, credentials, backupId: backup.id, expectedSha256: backup.sha256 });
    if (mounted.current) { setNotice(tr(`恢复完成；恢复前备份：${recovery.id}`, `Restored. Previous backup: ${recovery.id}`)); setBackups(await invoke<Backup[]>("operations_pg_backups", { target: pgTarget })); setCatalog(null); setResult(null); }
  });
  return <div className="ops-overlay"><div ref={panel} tabIndex={-1} className="ops-postgres theme-dialog-surface" role="dialog" aria-modal="true" aria-label={tr("PostgreSQL 数据库", "PostgreSQL")}>
    <header><Database size={21} /><strong>PostgreSQL</strong><span>{tr("只读查询", "Read-only queries")}</span><Button variant="ghost" title={tr("关闭数据库工具", "Close database tools")} aria-label={tr("关闭数据库工具", "Close database tools")} disabled={busy && !connection} onClick={() => void close()}><X size={19} /></Button></header>
    <form className="ops-pg-connect" onSubmit={(e) => { e.preventDefault(); if (!preview) void connect(); }}>
      <label>{tr("主机", "Host")}<Input required value={host} disabled={busy || !!connection} onChange={(e) => setHost(e.target.value)} /></label><label>{tr("端口", "Port")}<Input type="number" min={1} max={65535} required value={port} disabled={busy || !!connection} onChange={(e) => setPort(e.target.value)} /></label><label>{tr("数据库", "Database")}<Input required value={database} disabled={busy || !!connection} onChange={(e) => setDatabase(e.target.value)} /></label><label>{tr("用户", "User")}<Input required autoComplete="off" value={user} disabled={busy || !!connection} onChange={(e) => setUser(e.target.value)} /></label><label>{tr("密码", "Password")}<Input type="password" autoComplete="off" value={password} disabled={busy || !!connection} onChange={(e) => setPassword(e.target.value)} /></label><label>{tr("环境", "Environment")}<Select aria-label={tr("PostgreSQL 环境", "PostgreSQL environment")} value={environment} disabled={busy || !!connection} onValueChange={setEnvironment}><option value="local">{tr("本地", "Local")}</option><option value="test">{tr("测试", "Test")}</option><option value="production">{tr("生产", "Production")}</option></Select></label><Button variant="primary" type="submit" disabled={preview || busy || !!connection}>{tr("连接", "Connect")}</Button><Button type="button" disabled={!connection} onClick={() => void disconnect().catch((e) => setError(nativeMessage(e)))}><Unplug size={16} />{busy ? tr("中止并断开", "Abort and disconnect") : tr("断开", "Disconnect")}</Button>
    </form>
    <div className="ops-pg-security"><label><Input type="checkbox" checked={tls} disabled={busy || !!connection} onChange={(e) => setTls(e.target.checked)} />{tr("TLS 证书与主机名校验", "Verify TLS certificate and host")}</label><Button title={tr("选择 CA 证书", "Select CA certificate")} aria-label={tr("选择 CA 证书", "Select CA certificate")} disabled={!tls || busy || !!connection || preview} onClick={() => void open({ multiple: false, directory: false, filters: [{ name: tr("CA 证书", "CA certificate"), extensions: ["pem", "crt"] }] }).then((file) => { if (typeof file === "string") setCaFile(file); }).catch((e) => setError(nativeMessage(e)))}><FileKey2 size={17} /></Button><span title={caFile}>{caFile || tr("系统信任证书", "System trust store")}</span>{caFile && <Button title={tr("使用系统证书", "Use system certificates")} aria-label={tr("使用系统证书", "Use system certificates")} disabled={busy || !!connection} onClick={() => setCaFile("")}><X size={15} /></Button>}</div>
    {connection && <p className="ops-pg-target">{target} · {connection.version}</p>}{preview && <p role="status">{tr("设计预览不连接数据库", "Preview does not connect to databases")}</p>}{error && <p className="ops-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <div className="ops-pg-body"><aside><div className="ops-tabs" role="tablist" aria-label={tr("数据库目录", "Catalog")}><Button variant="plain" role="tab" aria-selected={kind === "tables"} disabled={!connection || busy} onClick={() => connection && void request(() => loadCatalog(connection.sessionId, "tables"))}>{tr("库表", "Tables")}</Button><Button variant="plain" role="tab" aria-selected={kind === "databases"} disabled={!connection || busy} onClick={() => connection && void request(() => loadCatalog(connection.sessionId, "databases"))}>{tr("数据库", "Database")}</Button><Button variant="plain" role="tab" aria-selected={kind === "backups"} disabled={!connection || busy} onClick={() => void loadBackups()}>{tr("备份", "Backups")}</Button><Button title={tr("刷新数据库目录", "Refresh catalog")} aria-label={tr("刷新数据库目录", "Refresh catalog")} disabled={!connection || busy} onClick={() => kind === "backups" ? void loadBackups() : connection && void request(() => loadCatalog(connection.sessionId, kind))}><RefreshCw size={16} /></Button></div>{kind === "backups" ? <div className="ops-pg-backups"><label>{tr("数据库密码", "Database password")}<Input type="password" autoComplete="off" value={backupPassword} disabled={!connection || busy} onChange={(e) => setBackupPassword(e.target.value)} /></label><Button disabled={!connection || busy || preview || !backupPassword} onClick={() => void createBackup()}>{tr("创建备份", "Create backup")}</Button><p>{tr("需要已安装 pg_dump / pg_restore。TLS 连接须选择 CA 证书。", "Requires pg_dump / pg_restore. Select a CA certificate for TLS.")}</p><nav aria-label={tr("数据库备份", "Database backups")}>{backups.map((item) => <div key={item.id}><span title={item.sha256}>{new Date(item.createdAt * 1000).toLocaleString()} · {(item.size / 1024).toFixed(1)} KB</span><Button title={item.id} disabled={busy || !backupPassword} onClick={() => void restoreBackup(item)}>{tr("恢复", "Restore")}</Button></div>)}{!backups.length && <p>{tr("暂无本机备份", "No local backups")}</p>}</nav></div> : <nav aria-label={tr("数据库对象", "Objects")}>{catalog?.rows.map((row, index) => <Button variant="plain" key={index} disabled={busy} onClick={() => kind === "tables" ? void previewTable(row[0]!, row[1]!) : void switchDatabase(row[0]!)}>{kind === "tables" ? <Table2 size={16} /> : <Database size={16} />}<span>{kind === "tables" ? `${row[0]}.${row[1]}` : row[0]}</span></Button>)}{!catalog?.rows.length && <p>{busy ? tr("正在读取…", "Loading…") : !connection ? tr("尚未连接", "Disconnected") : catalog ? tr("没有可见对象", "No visible objects") : tr("目录读取失败", "Catalog unavailable")}</p>}{catalog?.truncated && <p>{tr("目录结果已截断", "Catalog truncated")}</p>}</nav>}</aside>
    <main><TextArea aria-label={tr("SQL 查询", "SQL query")} spellCheck={false} value={sql} disabled={busy} onChange={(e) => setSql(e.target.value)} /><div className="ops-pg-query-tools"><Button variant="primary" disabled={preview || !connection || busy || !sql.trim()} onClick={() => void run()}><Play size={16} />{tr("执行查询", "Run query")}</Button><span>{result ? tr(`${result.rows.length} 行 · ${result.elapsedMs} ms`, `${result.rows.length} rows · ${result.elapsedMs} ms`) : tr("最多 200 行 · 10 秒超时", "200 rows max · 10s timeout")}</span><Button aria-label={tr("复制查询结果", "Copy results")} title={tr("复制查询结果", "Copy results")} disabled={!result} onClick={() => void navigator.clipboard.writeText(JSON.stringify(result, null, 2)).then(() => setNotice(tr("查询结果已复制", "Results copied"))).catch((e) => setError(nativeMessage(e)))}><Copy size={16} /></Button></div>
    {result?.truncated && <p role="status">{tr("结果超过行数、单元格长度或总大小限制，已截断", "Results truncated to fit limits")}</p>}<div className="ops-pg-results">{result ? <table><thead><tr>{result.columns.map((c, i) => <th key={i}>{c.name}<small>{c.data_type}</small></th>)}</tr></thead><tbody>{result.rows.map((row, index) => <tr key={index}>{row.map((cell, i) => <td key={i}>{cell === null ? <em>NULL</em> : cell}</td>)}</tr>)}</tbody></table> : <p>{busy ? tr("请求处理中…", "Processing…") : tr("暂无查询结果", "No results")}</p>}</div></main></div>{dialog}
  </div></div>;
}
