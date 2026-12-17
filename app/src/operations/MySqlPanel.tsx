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

export function MySqlPanel({ preview, onClose }: { preview: boolean; onClose: () => void }) {
  const [catalog, setCatalog] = useState<Catalog>({ schemaVersion: 1, revision: 0, profiles: [] });
  const [profileId, setProfileId] = useState("");
  const [name, setName] = useState("本机 MySQL"), [environment, setEnvironment] = useState<Profile["environment"]>("local");
  const [target, setTarget] = useState<Target>(emptyTarget), [password, setPassword] = useState("");
  const [hasSavedPassword, setHasSavedPassword] = useState(false);
  const [sql, setSql] = useState("SELECT VERSION() AS version, DATABASE() AS db_name;");
  const [result, setResult] = useState<ResultSet | null>(null);
  const [dockerMysql, setDockerMysql] = useState<{ name: string; port: number }[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const panel = useRef<HTMLDivElement>(null), lock = useRef(false);
  const { confirm, dialog } = useConfirmDialog();
  const change = <K extends keyof Target>(key: K, value: Target[K]) => { setTarget((current) => ({ ...current, [key]: value })); setResult(null); };
  const request = async (action: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (e) { setError(String(e)); } finally { lock.current = false; setBusy(false); }
  };
  useEffect(() => {
    panel.current?.focus();
    if (!preview) void invoke<Catalog>("operations_mysql_profiles_load").then((value) => setCatalog(value)).catch((e) => setError(String(e)));
  }, [preview]);
  useEffect(() => {
    let active = true;
    setHasSavedPassword(false);
    if (profileId && !preview) {
      void invoke<boolean>("operations_mysql_secret_status", { profileId })
        .then((saved) => { if (active) setHasSavedPassword(saved); })
        .catch((e) => { if (active) setError(`检查钥匙串失败：${String(e)}`); });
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
    else { setName("新连接"); setEnvironment("local"); setTarget({ ...emptyTarget }); }
  };
  const save = () => request(async () => {
    if (!name.trim()) throw new Error("请输入连接名称");
    if (!password && !hasSavedPassword) {
      panel.current?.querySelector<HTMLInputElement>('input[type="password"]')?.focus();
      throw new Error("请输入密码，再保存连接到系统钥匙串");
    }
    const id = profileId || crypto.randomUUID();
    const profile: Profile = { id, name: name.trim(), environment, target };
    const next = { ...catalog, profiles: [...catalog.profiles.filter((item) => item.id !== id), profile] };
    const saved = await invoke<Catalog>("operations_mysql_profiles_save", { catalog: next });
    setCatalog(saved);
    if (password) {
      try { await invoke("operations_mysql_secret_save", { profileId: id, credentials: { password } }); }
      catch (e) { setProfileId(id); throw new Error(`连接配置已保存，但密码写入钥匙串失败：${String(e)}`); }
      setPassword(""); setHasSavedPassword(true);
    }
    setProfileId(id);
    setNotice("连接和密码已保存，可直接执行查询");
  });
  const remove = async () => {
    if (!profileId || !await confirm({ title: "移除 MySQL 连接", message: name, confirmLabel: "移除" })) return;
    await request(async () => {
      const saved = await invoke<Catalog>("operations_mysql_profile_remove", { profileId, revision: catalog.revision });
      setCatalog(saved); choose(""); setNotice("连接及钥匙串密码已移除");
    });
  };
  const run = () => request(async () => {
    if (!password && !profileId) {
      panel.current?.querySelector<HTMLInputElement>('input[type="password"]')?.focus();
      throw new Error("请先输入密码并保存连接");
    }
    if (environment === "production" && !await confirm({ title: "查询生产 MySQL", message: `${target.user}@${target.host}:${target.port}/${target.database}\n仅执行只读查询。`, confirmLabel: "执行查询" })) return;
    const value = await invoke<ResultSet>("operations_mysql_query", { profileId: profileId || null, target, credentials: password ? { password } : null, sql });
    setResult(value);
    if (profileId && password && JSON.stringify(catalog.profiles.find((item) => item.id === profileId)?.target) === JSON.stringify(target)) {
      try {
        await invoke("operations_mysql_secret_save", { profileId, credentials: { password } });
        setPassword(""); setHasSavedPassword(true);
      } catch (e) { setError(`查询成功，但密码未能保存到钥匙串：${String(e)}`); }
    }
    setNotice(`返回 ${value.rows.length} 行${value.truncated ? "（已截断）" : ""}`);
  });
  const discoverDocker = () => request(async () => {
    const containers = await invoke<DockerContainer[]>("operations_docker_list", { target: { connection: null, uri: null } });
    const candidates = containers.filter((item) => /(^|\/)mysql(?::|$)/i.test(item.Image)).flatMap((item) => {
      const match = item.Ports?.match(/(?:127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d+)->3306\/tcp/);
      return match ? [{ name: item.Names.join(", "), port: Number(match[1]) }] : [];
    });
    setDockerMysql(candidates); setNotice(candidates.length ? `找到 ${candidates.length} 个本机 Docker MySQL` : "未找到已映射本机端口的 Docker MySQL");
  });
  return <div className="ops-overlay"><div ref={panel} tabIndex={-1} className="ops-postgres ops-mysql theme-dialog-surface" role="dialog" aria-modal="true" aria-label="MySQL 数据库">
    <header><Database size={21} /><strong>MySQL</strong><span>地址连接 · 只读查询</span><Button variant="ghost" title="关闭 MySQL 工具" aria-label="关闭 MySQL 工具" disabled={busy} onClick={onClose}><X size={19} /></Button></header>
    <div className="ops-pg-connect">
      <label>已保存连接<Select aria-label="已保存的 MySQL 连接" value={profileId} disabled={busy} onValueChange={choose}><option value="">新连接</option>{catalog.profiles.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.target.host}:{item.target.port}</option>)}</Select></label>
      <label>连接名称<Input value={name} disabled={busy} onChange={(e) => setName(e.target.value)} /></label>
      <Button type="button" title="新建连接" aria-label="新建连接" disabled={busy} onClick={() => choose("")}><Plus size={17} /></Button>
      <Button type="button" disabled={preview || busy} onClick={() => void save()}>保存连接</Button>
      <Button variant="danger" type="button" title="移除连接" aria-label="移除连接" disabled={!profileId || busy || preview} onClick={() => void remove()}><Trash2 size={17} /></Button>
    </div>
    <div className="ops-pg-connect">
      <label>主机地址<Input value={target.host} disabled={busy} onChange={(e) => change("host", e.target.value)} placeholder="127.0.0.1" /></label>
      <label>端口<Input type="number" min={1} max={65535} value={target.port} disabled={busy} onChange={(e) => change("port", Number(e.target.value))} /></label>
      <label>数据库<Input value={target.database} disabled={busy} onChange={(e) => change("database", e.target.value)} /></label>
      <label>用户<Input value={target.user} disabled={busy} onChange={(e) => change("user", e.target.value)} /></label>
      <label>密码<Input type="password" autoComplete="off" placeholder={hasSavedPassword ? "已保存到系统钥匙串" : "输入密码"} value={password} disabled={busy} onChange={(e) => setPassword(e.target.value)} /></label>
      <label>环境<Select aria-label="MySQL 环境" value={environment} disabled={busy} onValueChange={value => setEnvironment(value as Profile["environment"])}><option value="local">本地</option><option value="test">测试</option><option value="production">生产</option></Select></label>
    </div>
    <div className="ops-pg-security"><label><Input type="checkbox" checked={target.tls} disabled={busy} onChange={(e) => change("tls", e.target.checked)} />TLS 证书与主机名校验</label><Button title="选择 CA 证书" aria-label="选择 CA 证书" disabled={!target.tls || busy || preview} onClick={() => void open({ multiple: false, directory: false, filters: [{ name: "CA 证书", extensions: ["pem", "crt"] }] }).then((file) => { if (typeof file === "string") change("caFile", file); }).catch((e) => setError(String(e)))}><FileKey2 size={17} /></Button><span title={target.caFile ?? ""}>{target.caFile || "本机 Docker MySQL 可不启用 TLS"}</span></div>
    <div className="ops-mysql-discovery"><Button disabled={preview || busy} onClick={() => void discoverDocker()}><RefreshCw size={15} />发现本机 Docker MySQL</Button>{dockerMysql.length > 0 && <Select aria-label="Docker MySQL 容器" defaultValue="" onValueChange={value => { const selected = dockerMysql.find((item) => String(item.port) === value); if (selected) { setName(selected.name); setTarget((current) => ({ ...current, host: "127.0.0.1", port: selected.port, tls: false, caFile: null })); setProfileId(""); } }}><option value="">选择容器端口</option>{dockerMysql.map((item) => <option key={`${item.name}-${item.port}`} value={item.port}>{item.name} · 127.0.0.1:{item.port}</option>)}</Select>}</div>
    <p className="ops-pg-target">{hasSavedPassword ? "密码已保存在系统钥匙串，可直接执行查询；输入新密码并保存可更新。" : "输入密码并保存连接后，下次打开可直接查询。"} Docker MySQL 可填写 127.0.0.1 和映射端口；远程地址必须启用 TLS。</p>
    {preview && <p role="status">设计预览不连接数据库</p>}{error && <p className="ops-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <div className="ops-pg-body"><aside><h2>连接</h2><nav aria-label="MySQL 连接列表">{catalog.profiles.map((item) => <Button variant="plain" key={item.id} aria-pressed={profileId === item.id} onClick={() => choose(item.id)}><Database size={16} /><span>{item.name}<small>{item.target.host}:{item.target.port}/{item.target.database}</small></span></Button>)}</nav></aside><main><TextArea aria-label="MySQL SQL 查询" spellCheck={false} value={sql} disabled={busy} onChange={(e) => setSql(e.target.value)} /><div className="ops-pg-query-tools"><Button variant="primary" disabled={preview || busy || !sql.trim()} onClick={() => void run()}><Play size={16} />执行只读查询</Button><span>最多 200 行 · 15 秒超时</span><Button title="复制查询结果" aria-label="复制查询结果" disabled={!result} onClick={() => void navigator.clipboard.writeText(JSON.stringify(result, null, 2)).then(() => setNotice("已复制")).catch((e) => setError(String(e)))}><Copy size={16} /></Button></div><div className="ops-pg-results">{result ? <table><thead><tr>{result.columns.map((column, i) => <th key={i}>{column}</th>)}</tr></thead><tbody>{result.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell === null ? <em>NULL</em> : cell}</td>)}</tr>)}</tbody></table> : <p>{busy ? "正在查询…" : "暂无查询结果"}</p>}</div></main></div>{dialog}
  </div></div>;
}
