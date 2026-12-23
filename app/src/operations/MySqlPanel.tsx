import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { wrapPanelTab } from "./panelFocus";
import { Button, Input, Select, TextArea, isSelectPopupTarget } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { Copy, Database, FileKey2, Play, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import "./postgres.css";

interface Target { host: string; port: number; user: string; database: string; tls: boolean; caFile: string | null }
interface Profile { id: string; name: string; environment: "local" | "test" | "production"; target: Target }
interface Catalog { schemaVersion: number; revision: number; profiles: Profile[] }
interface ResultSet { columns: string[]; rows: (string | null)[][]; truncated: boolean }
interface DockerContainer { Id: string; Names: string[]; Image: string; Ports: string }
const emptyTarget: Target = { host: "127.0.0.1", port: 3306, user: "", database: "", tls: false, caFile: null };

export function MySqlPanel({ preview, onClose, initialSql }: { preview: boolean; initialSql?: string; onClose: () => void }) {
  const [catalog, setCatalog] = useState<Catalog>({ schemaVersion: 1, revision: 0, profiles: [] });
  const [profileId, setProfileId] = useState("");
  const [name, setName] = useState(tr("本机 MySQL", "Local MySQL")), [environment, setEnvironment] = useState<Profile["environment"]>("local");
  const [target, setTarget] = useState<Target>(emptyTarget), [password, setPassword] = useState("");
  const [hasSavedPassword, setHasSavedPassword] = useState(false);
  const [sql, setSql] = useState(initialSql ?? "SELECT VERSION() AS version, DATABASE() AS db_name;");
  const [result, setResult] = useState<ResultSet | null>(null);
  const [dockerMysql, setDockerMysql] = useState<{ name: string; port: number }[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const panel = useRef<HTMLDivElement>(null), lock = useRef(false);
  const { confirm, dialog } = useConfirmDialog();
  const change = <K extends keyof Target>(key: K, value: Target[K]) => { setTarget((current) => ({ ...current, [key]: value })); setResult(null); };
  const request = async (action: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (e) { setError(nativeMessage(e)); } finally { lock.current = false; setBusy(false); }
  };
  useEffect(() => {
    panel.current?.focus();
    if (!preview) void invoke<Catalog>("operations_mysql_profiles_load").then((value) => setCatalog(value)).catch((e) => setError(nativeMessage(e)));
  }, [preview]);
  useEffect(() => {
    let active = true;
    setHasSavedPassword(false);
    if (profileId && !preview) {
      void invoke<boolean>("operations_mysql_secret_status", { profileId })
        .then((saved) => { if (active) setHasSavedPassword(saved); })
        .catch((e) => { if (active) setError(tr(`检查钥匙串失败：${nativeMessage(e)}`, `Keychain check failed: ${nativeMessage(e)}`)); });
    }
    return () => { active = false; };
  }, [profileId, preview]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (isSelectPopupTarget(e.target)) return;
      if (dialog || e.defaultPrevented) return;
      wrapPanelTab(e, panel.current);
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (!busy) onClose(); }
    };
    window.addEventListener("keydown", key, true); return () => window.removeEventListener("keydown", key, true);
  }, [busy, dialog, onClose]);
  const choose = (id: string) => {
    const profile = catalog.profiles.find((item) => item.id === id);
    setProfileId(id); setPassword(""); setHasSavedPassword(false); setResult(null);
    if (profile) { setName(profile.name); setEnvironment(profile.environment); setTarget({ ...profile.target }); }
    else { setName(tr("新连接", "New connection")); setEnvironment("local"); setTarget({ ...emptyTarget }); }
  };
  const save = () => request(async () => {
    if (!name.trim()) throw new Error(tr("请输入连接名称", "Enter a name"));
    if (!password && !hasSavedPassword) {
      panel.current?.querySelector<HTMLInputElement>('input[type="password"]')?.focus();
      throw new Error(tr("请输入密码，再保存连接到系统钥匙串", "Enter a password before saving to Keychain"));
    }
    const id = profileId || crypto.randomUUID();
    const profile: Profile = { id, name: name.trim(), environment, target };
    const next = { ...catalog, profiles: [...catalog.profiles.filter((item) => item.id !== id), profile] };
    const saved = await invoke<Catalog>("operations_mysql_profiles_save", { catalog: next });
    setCatalog(saved);
    if (password) {
      try { await invoke("operations_mysql_secret_save", { profileId: id, credentials: { password } }); }
      catch (e) { setProfileId(id); throw new Error(tr(`连接配置已保存，但密码写入钥匙串失败：${nativeMessage(e)}`, `Connection saved. Keychain failed: ${nativeMessage(e)}`)); }
      setPassword(""); setHasSavedPassword(true);
    }
    setProfileId(id);
    setNotice(tr("连接和密码已保存，可直接执行查询", "Connection and password saved"));
  });
  const remove = async () => {
    if (!profileId || !await confirm({ title: tr("移除 MySQL 连接", "Remove MySQL connection"), message: name, confirmLabel: tr("移除", "Remove") })) return;
    await request(async () => {
      const saved = await invoke<Catalog>("operations_mysql_profile_remove", { profileId, revision: catalog.revision });
      setCatalog(saved); choose(""); setNotice(tr("连接及钥匙串密码已移除", "Connection and password removed"));
    });
  };
  const run = () => request(async () => {
    if (!password && !profileId) {
      panel.current?.querySelector<HTMLInputElement>('input[type="password"]')?.focus();
      throw new Error(tr("请先输入密码并保存连接", "Enter password and save first"));
    }
    if (environment === "production" && !await confirm({ title: tr("查询生产 MySQL", "Query production MySQL"), message: `${target.user}@${target.host}:${target.port}/${target.database}\n仅执行只读查询。`, confirmLabel: tr("执行查询", "Run query") })) return;
    const value = await invoke<ResultSet>("operations_mysql_query", { profileId: profileId || null, target, credentials: password ? { password } : null, sql });
    setResult(value);
    if (profileId && password && JSON.stringify(catalog.profiles.find((item) => item.id === profileId)?.target) === JSON.stringify(target)) {
      try {
        await invoke("operations_mysql_secret_save", { profileId, credentials: { password } });
        setPassword(""); setHasSavedPassword(true);
      } catch (e) { setError(tr(`查询成功，但密码未能保存到钥匙串：${nativeMessage(e)}`, `Query succeeded. Keychain failed: ${nativeMessage(e)}`)); }
    }
    setNotice(tr(`返回 ${value.rows.length} 行${value.truncated ? "（已截断）" : ""}`, `${value.rows.length} rows returned${value.truncated ? "（已截断）" : ""}`));
  });
  const discoverDocker = () => request(async () => {
    const containers = await invoke<DockerContainer[]>("operations_docker_list", { target: { connection: null, uri: null } });
    const candidates = containers.filter((item) => /(^|\/)mysql(?::|$)/i.test(item.Image)).flatMap((item) => {
      const match = item.Ports?.match(/(?:127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d+)->3306\/tcp/);
      return match ? [{ name: item.Names.join(", "), port: Number(match[1]) }] : [];
    });
    setDockerMysql(candidates); setNotice(candidates.length ? tr(`找到 ${candidates.length} 个本机 Docker MySQL`, `Found ${candidates.length} local MySQL containers`) : tr("未找到已映射本机端口的 Docker MySQL", "No local MySQL containers with mapped ports"));
  });
  return <div className="ops-overlay"><div ref={panel} tabIndex={-1} className="ops-postgres ops-mysql theme-dialog-surface" role="dialog" aria-modal="true" aria-label={tr("MySQL 数据库", "MySQL")}>
    <header><Database size={21} /><strong>MySQL</strong><span>{tr("地址连接 · 只读查询", "Read-only queries")}</span><Button variant="ghost" title={tr("关闭 MySQL 工具", "Close MySQL")} aria-label={tr("关闭 MySQL 工具", "Close MySQL")} disabled={busy} onClick={onClose}><X size={19} /></Button></header>
    <div className="ops-pg-connect">
      <label>{tr("已保存连接", "Saved connections")}<Select aria-label={tr("已保存的 MySQL 连接", "Saved MySQL connections")} value={profileId} disabled={busy} onValueChange={choose}><option value="">{tr("新连接", "New connection")}</option>{catalog.profiles.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.target.host}:{item.target.port}</option>)}</Select></label>
      <label>{tr("连接名称", "Connection name")}<Input value={name} disabled={busy} onChange={(e) => setName(e.target.value)} /></label>
      <Button type="button" title={tr("新建连接", "New connection")} aria-label={tr("新建连接", "New connection")} disabled={busy} onClick={() => choose("")}><Plus size={17} /></Button>
      <Button type="button" disabled={preview || busy} onClick={() => void save()}>{tr("保存连接", "Save connection")}</Button>
      <Button variant="danger" type="button" title={tr("移除连接", "Remove connection")} aria-label={tr("移除连接", "Remove connection")} disabled={!profileId || busy || preview} onClick={() => void remove()}><Trash2 size={17} /></Button>
    </div>
    <div className="ops-pg-connect">
      <label>{tr("主机地址", "Host address")}<Input value={target.host} disabled={busy} onChange={(e) => change("host", e.target.value)} placeholder="127.0.0.1" /></label>
      <label>{tr("端口", "Port")}<Input type="number" min={1} max={65535} value={target.port} disabled={busy} onChange={(e) => change("port", Number(e.target.value))} /></label>
      <label>{tr("数据库", "Database")}<Input value={target.database} disabled={busy} onChange={(e) => change("database", e.target.value)} /></label>
      <label>{tr("用户", "User")}<Input value={target.user} disabled={busy} onChange={(e) => change("user", e.target.value)} /></label>
      <label>{tr("密码", "Password")}<Input type="password" autoComplete="off" placeholder={hasSavedPassword ? tr("已保存到系统钥匙串", "Saved to Keychain") : tr("输入密码", "Enter password")} value={password} disabled={busy} onChange={(e) => setPassword(e.target.value)} /></label>
      <label>{tr("环境", "Environment")}<Select aria-label={tr("MySQL 环境", "MySQL environment")} value={environment} disabled={busy} onValueChange={value => setEnvironment(value as Profile["environment"])}><option value="local">{tr("本地", "Local")}</option><option value="test">{tr("测试", "Test")}</option><option value="production">{tr("生产", "Production")}</option></Select></label>
    </div>
    <div className="ops-pg-security"><label><Input type="checkbox" checked={target.tls} disabled={busy} onChange={(e) => change("tls", e.target.checked)} />{tr("TLS 证书与主机名校验", "Verify TLS certificate and host")}</label><Button title={tr("选择 CA 证书", "Select CA certificate")} aria-label={tr("选择 CA 证书", "Select CA certificate")} disabled={!target.tls || busy || preview} onClick={() => void open({ multiple: false, directory: false, filters: [{ name: tr("CA 证书", "CA certificate"), extensions: ["pem", "crt"] }] }).then((file) => { if (typeof file === "string") change("caFile", file); }).catch((e) => setError(nativeMessage(e)))}><FileKey2 size={17} /></Button><span title={target.caFile ?? ""}>{target.caFile || tr("本机 Docker MySQL 可不启用 TLS", "TLS optional for local Docker MySQL")}</span></div>
    <div className="ops-mysql-discovery"><Button disabled={preview || busy} onClick={() => void discoverDocker()}><RefreshCw size={15} />{tr("发现本机 Docker MySQL", "Find local Docker MySQL")}</Button>{dockerMysql.length > 0 && <Select aria-label={tr("Docker MySQL 容器", "MySQL containers")} defaultValue="" onValueChange={value => { const selected = dockerMysql.find((item) => String(item.port) === value); if (selected) { setName(selected.name); setTarget((current) => ({ ...current, host: "127.0.0.1", port: selected.port, tls: false, caFile: null })); setProfileId(""); } }}><option value="">{tr("选择容器端口", "Select port")}</option>{dockerMysql.map((item) => <option key={`${item.name}-${item.port}`} value={item.port}>{item.name} · 127.0.0.1:{item.port}</option>)}</Select>}</div>
    <p className="ops-pg-target">{hasSavedPassword ? tr("密码已保存在系统钥匙串，可直接执行查询；输入新密码并保存可更新。", "Password in Keychain. Save a new password to update it.") : tr("输入密码并保存连接后，下次打开可直接查询。", "Save the connection to reuse the password.")} {tr("Docker MySQL 可填写 127.0.0.1 和映射端口；远程地址必须启用 TLS。", "Use 127.0.0.1 and mapped port for Docker. Remote hosts require TLS.")}</p>
    {preview && <p role="status">{tr("设计预览不连接数据库", "Preview does not connect to databases")}</p>}{error && <p className="ops-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <div className="ops-pg-body"><aside><h2>{tr("连接", "Connect")}</h2><nav aria-label={tr("MySQL 连接列表", "MySQL connections")}>{catalog.profiles.map((item) => <Button variant="plain" key={item.id} aria-pressed={profileId === item.id} onClick={() => choose(item.id)}><Database size={16} /><span>{item.name}<small>{item.target.host}:{item.target.port}/{item.target.database}</small></span></Button>)}</nav></aside><main><TextArea aria-label={tr("MySQL SQL 查询", "MySQL query")} spellCheck={false} value={sql} disabled={busy} onChange={(e) => setSql(e.target.value)} /><div className="ops-pg-query-tools"><Button variant="primary" disabled={preview || busy || !sql.trim()} onClick={() => void run()}><Play size={16} />{tr("执行只读查询", "Run read-only query")}</Button><span>{tr("最多 200 行 · 15 秒超时", "200 rows max · 15s timeout")}</span><Button title={tr("复制查询结果", "Copy results")} aria-label={tr("复制查询结果", "Copy results")} disabled={!result} onClick={() => void navigator.clipboard.writeText(JSON.stringify(result, null, 2)).then(() => setNotice(tr("已复制", "Copied"))).catch((e) => setError(nativeMessage(e)))}><Copy size={16} /></Button></div><div className="ops-pg-results">{result ? <table><thead><tr>{result.columns.map((column, i) => <th key={i}>{column}</th>)}</tr></thead><tbody>{result.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell === null ? <em>NULL</em> : cell}</td>)}</tr>)}</tbody></table> : <p>{busy ? tr("正在查询…", "Querying…") : tr("暂无查询结果", "No results")}</p>}</div></main></div>{dialog}
  </div></div>;
}
