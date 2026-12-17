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

export function PostgresPanel({ preview, onClose }: { preview: boolean; onClose: () => void }) {
  const [host, setHost] = useState("127.0.0.1"), [port, setPort] = useState("5432");
  const [user, setUser] = useState(""), [database, setDatabase] = useState("postgres"), [password, setPassword] = useState("");
  const [tls, setTls] = useState(true), [caFile, setCaFile] = useState("");
  const [environment, setEnvironment] = useState("test");
  const [connection, setConnection] = useState<Connected | null>(null);
  const [kind, setKind] = useState<"tables" | "databases" | "backups">("tables"), [catalog, setCatalog] = useState<QueryResult | null>(null);
  const [backups, setBackups] = useState<Backup[]>([]), [backupPassword, setBackupPassword] = useState("");
  const [sql, setSql] = useState("SELECT current_database(), current_user, now();"), [result, setResult] = useState<QueryResult | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const panel = useRef<HTMLDivElement>(null), id = useRef(""), lock = useRef(false), mounted = useRef(true);
  const { confirm, dialog } = useConfirmDialog();
  const target = `${user}@${host}:${port}/${database}`;
  const pgTarget = { host: host.trim(), port: Number(port), user, database, tls, caFile: caFile || null };
  const request = async (action: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (e) { if (mounted.current) setError(String(e)); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  };
  const disconnect = async () => {
    if (id.current) await invoke("operations_pg_disconnect", { sessionId: id.current });
    id.current = ""; setConnection(null); setCatalog(null); setResult(null); setPassword(""); setBackupPassword(""); setBackups([]);
  };
  const close = async () => {
    if (busy && !connection) return;
    if (connection && !await confirm({ title: "关闭数据库连接", message: `${target}\n${busy ? "当前查询将中止。" : "未提交的事务会回滚。"}`, confirmLabel: "断开并关闭" })) return;
    try { await disconnect(); onClose(); } catch (e) { setError(String(e)); }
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
    if (environment === "production" && !await confirm({ title: "连接生产数据库", message: target, confirmLabel: "连接" })) return;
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
    if (!await confirm({ title: "切换数据库", message: `${database} → ${next}\n当前连接会断开，需要重新认证。`, confirmLabel: "切换" })) return;
    await request(async () => { await disconnect(); setDatabase(next); });
  };
  const loadBackups = () => request(async () => {
    const value = await invoke<Backup[]>("operations_pg_backups", { target: pgTarget });
    if (mounted.current) { setBackups(value); setKind("backups"); }
  });
  const createBackup = () => request(async () => {
    if (!backupPassword) throw new Error("请输入数据库密码");
    if (!await confirm({ title: "备份数据库", message: `${target}\n备份文件将保存在本机应用数据目录，不会自动上传或加密。`, confirmLabel: "开始备份" })) return;
    const credentials = { password: backupPassword }; setBackupPassword("");
    const value = await invoke<Backup>("operations_pg_backup", { target: pgTarget, credentials });
    if (mounted.current) { setNotice(`备份完成：${value.id}`); setBackups(await invoke<Backup[]>("operations_pg_backups", { target: pgTarget })); }
  });
  const restoreBackup = (backup: Backup) => request(async () => {
    if (!backupPassword) throw new Error("请输入数据库密码");
    if (!await confirm({ title: "恢复数据库", message: `${target}\n将清理并恢复为 ${backup.id} 的内容。恢复前会自动另存当前数据库；操作失败会回滚恢复事务。`, confirmLabel: "备份当前库并恢复" })) return;
    const credentials = { password: backupPassword }; setBackupPassword("");
    const recovery = await invoke<Backup>("operations_pg_restore", { target: pgTarget, credentials, backupId: backup.id, expectedSha256: backup.sha256 });
    if (mounted.current) { setNotice(`恢复完成；恢复前备份：${recovery.id}`); setBackups(await invoke<Backup[]>("operations_pg_backups", { target: pgTarget })); setCatalog(null); setResult(null); }
  });
  return <div className="ops-overlay"><div ref={panel} tabIndex={-1} className="ops-postgres theme-dialog-surface" role="dialog" aria-modal="true" aria-label="PostgreSQL 数据库">
    <header><Database size={21} /><strong>PostgreSQL</strong><span>只读查询</span><Button variant="ghost" title="关闭数据库工具" aria-label="关闭数据库工具" disabled={busy && !connection} onClick={() => void close()}><X size={19} /></Button></header>
    <form className="ops-pg-connect" onSubmit={(e) => { e.preventDefault(); if (!preview) void connect(); }}>
      <label>主机<Input required value={host} disabled={busy || !!connection} onChange={(e) => setHost(e.target.value)} /></label><label>端口<Input type="number" min={1} max={65535} required value={port} disabled={busy || !!connection} onChange={(e) => setPort(e.target.value)} /></label><label>数据库<Input required value={database} disabled={busy || !!connection} onChange={(e) => setDatabase(e.target.value)} /></label><label>用户<Input required autoComplete="off" value={user} disabled={busy || !!connection} onChange={(e) => setUser(e.target.value)} /></label><label>密码<Input type="password" autoComplete="off" value={password} disabled={busy || !!connection} onChange={(e) => setPassword(e.target.value)} /></label><label>环境<Select aria-label="PostgreSQL 环境" value={environment} disabled={busy || !!connection} onValueChange={setEnvironment}><option value="local">本地</option><option value="test">测试</option><option value="production">生产</option></Select></label><Button variant="primary" type="submit" disabled={preview || busy || !!connection}>连接</Button><Button type="button" disabled={!connection} onClick={() => void disconnect().catch((e) => setError(String(e)))}><Unplug size={16} />{busy ? "中止并断开" : "断开"}</Button>
    </form>
    <div className="ops-pg-security"><label><Input type="checkbox" checked={tls} disabled={busy || !!connection} onChange={(e) => setTls(e.target.checked)} />TLS 证书与主机名校验</label><Button title="选择 CA 证书" aria-label="选择 CA 证书" disabled={!tls || busy || !!connection || preview} onClick={() => void open({ multiple: false, directory: false, filters: [{ name: "CA 证书", extensions: ["pem", "crt"] }] }).then((file) => { if (typeof file === "string") setCaFile(file); }).catch((e) => setError(String(e)))}><FileKey2 size={17} /></Button><span title={caFile}>{caFile || "系统信任证书"}</span>{caFile && <Button title="使用系统证书" aria-label="使用系统证书" disabled={busy || !!connection} onClick={() => setCaFile("")}><X size={15} /></Button>}</div>
    {connection && <p className="ops-pg-target">{target} · {connection.version}</p>}{preview && <p role="status">设计预览不连接数据库</p>}{error && <p className="ops-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <div className="ops-pg-body"><aside><div className="ops-tabs" role="tablist" aria-label="数据库目录"><Button variant="plain" role="tab" aria-selected={kind === "tables"} disabled={!connection || busy} onClick={() => connection && void request(() => loadCatalog(connection.sessionId, "tables"))}>库表</Button><Button variant="plain" role="tab" aria-selected={kind === "databases"} disabled={!connection || busy} onClick={() => connection && void request(() => loadCatalog(connection.sessionId, "databases"))}>数据库</Button><Button variant="plain" role="tab" aria-selected={kind === "backups"} disabled={!connection || busy} onClick={() => void loadBackups()}>备份</Button><Button title="刷新数据库目录" aria-label="刷新数据库目录" disabled={!connection || busy} onClick={() => kind === "backups" ? void loadBackups() : connection && void request(() => loadCatalog(connection.sessionId, kind))}><RefreshCw size={16} /></Button></div>{kind === "backups" ? <div className="ops-pg-backups"><label>数据库密码<Input type="password" autoComplete="off" value={backupPassword} disabled={!connection || busy} onChange={(e) => setBackupPassword(e.target.value)} /></label><Button disabled={!connection || busy || preview || !backupPassword} onClick={() => void createBackup()}>创建备份</Button><p>需要已安装 pg_dump / pg_restore。TLS 连接须选择 CA 证书。</p><nav aria-label="数据库备份">{backups.map((item) => <div key={item.id}><span title={item.sha256}>{new Date(item.createdAt * 1000).toLocaleString()} · {(item.size / 1024).toFixed(1)} KB</span><Button title={item.id} disabled={busy || !backupPassword} onClick={() => void restoreBackup(item)}>恢复</Button></div>)}{!backups.length && <p>暂无本机备份</p>}</nav></div> : <nav aria-label="数据库对象">{catalog?.rows.map((row, index) => <Button variant="plain" key={index} disabled={busy} onClick={() => kind === "tables" ? void previewTable(row[0]!, row[1]!) : void switchDatabase(row[0]!)}>{kind === "tables" ? <Table2 size={16} /> : <Database size={16} />}<span>{kind === "tables" ? `${row[0]}.${row[1]}` : row[0]}</span></Button>)}{!catalog?.rows.length && <p>{busy ? "正在读取…" : !connection ? "尚未连接" : catalog ? "没有可见对象" : "目录读取失败"}</p>}{catalog?.truncated && <p>目录结果已截断</p>}</nav>}</aside>
    <main><TextArea aria-label="SQL 查询" spellCheck={false} value={sql} disabled={busy} onChange={(e) => setSql(e.target.value)} /><div className="ops-pg-query-tools"><Button variant="primary" disabled={preview || !connection || busy || !sql.trim()} onClick={() => void run()}><Play size={16} />执行查询</Button><span>{result ? `${result.rows.length} 行 · ${result.elapsedMs} ms` : "最多 200 行 · 10 秒超时"}</span><Button aria-label="复制查询结果" title="复制查询结果" disabled={!result} onClick={() => void navigator.clipboard.writeText(JSON.stringify(result, null, 2)).then(() => setNotice("查询结果已复制")).catch((e) => setError(String(e)))}><Copy size={16} /></Button></div>
    {result?.truncated && <p role="status">结果超过行数、单元格长度或总大小限制，已截断</p>}<div className="ops-pg-results">{result ? <table><thead><tr>{result.columns.map((c, i) => <th key={i}>{c.name}<small>{c.data_type}</small></th>)}</tr></thead><tbody>{result.rows.map((row, index) => <tr key={index}>{row.map((cell, i) => <td key={i}>{cell === null ? <em>NULL</em> : cell}</td>)}</tr>)}</tbody></table> : <p>{busy ? "请求处理中…" : "暂无查询结果"}</p>}</div></main></div>{dialog}
  </div></div>;
}
