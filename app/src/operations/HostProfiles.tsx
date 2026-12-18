import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { Button, Input, Select } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Plus, RefreshCw, Save, Server, Trash2 } from "lucide-react";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { EMPTY_HOST_CATALOG, HOST_ENVIRONMENTS, sameSshTarget, saveHostProfile, type HostCatalog, type HostEnvironment, type HostProfile, type SshTarget } from "./hostModel";

export function HostProfiles({ target, disabled, preview, onSelect, onEnvironmentChange, onDirtyChange, onBusyChange }: {
  target: SshTarget; disabled: boolean; preview: boolean;
  onSelect: (target: SshTarget) => void;
  onEnvironmentChange: (environment: HostEnvironment) => void;
  onDirtyChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const [catalog, setCatalog] = useState<HostCatalog>(EMPTY_HOST_CATALOG);
  const [selected, setSelected] = useState("");
  const [name, setName] = useState("");
  const [environment, setEnvironment] = useState<HostEnvironment>("test");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false), [ready, setReady] = useState(preview);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const lock = useRef(false), mounted = useRef(true);
  const { confirm, dialog } = useConfirmDialog();
  const profile = catalog.profiles.find((p) => p.id === selected);
  const dirty = profile ? name !== profile.name || environment !== profile.environment || !sameSshTarget(target, profile.target)
    : !!(name || target.host || target.user || target.identityFile || target.port !== 22);
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  const request = async (action: () => Promise<void>) => {
    if (lock.current || disabled) return;
    lock.current = true; setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (e) { if (mounted.current) setError(nativeMessage(e)); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  };
  const apply = (next?: HostProfile) => {
    setSelected(next?.id || ""); setName(next?.name || ""); setEnvironment(next?.environment || "test");
    onEnvironmentChange(next?.environment || "test");
    onSelect(next?.target || { host: "", user: "", port: 22, identityFile: null });
  };
  const load = async () => {
    const result = preview ? catalog : await invoke<HostCatalog>("operations_hosts_load");
    if (!mounted.current) return;
    setCatalog(result); setReady(true); apply(result.profiles.find((p) => p.id === selected));
  };
  useEffect(() => {
    mounted.current = true;
    if (!preview) void request(load);
    return () => { mounted.current = false; };
  }, []);
  const discard = () => !dirty ? Promise.resolve(true) : confirm({ title: tr("放弃未保存的主机修改", "Discard host changes?"), message: tr("当前主机配置有未保存的修改。", "This host has unsaved changes."), confirmLabel: tr("放弃修改", "Discard changes") });
  const select = async (next?: HostProfile) => {
    if (disabled || lock.current || next?.id === selected) return;
    if (await discard()) { apply(next); setNotice(""); setError(""); }
  };
  const persist = async (next: HostCatalog) => {
    const saved = preview ? { ...next, revision: next.revision + 1 } : await invoke<HostCatalog>("operations_hosts_save", { catalog: next });
    if (mounted.current) setCatalog(saved);
    return saved;
  };
  const save = () => request(async () => {
    if (!name.trim() || !target.host.trim() || !target.user.trim() || !Number.isInteger(target.port) || target.port < 1 || target.port > 65535) throw new Error(tr("请填写主机名称、地址、用户和有效端口", "Enter a host name, address, user and valid port"));
    const next: HostProfile = { id: selected || crypto.randomUUID(), name: name.trim(), environment,
      target: { ...target, host: target.host.trim(), user: target.user.trim() } };
    const saved = await persist(saveHostProfile(catalog, next));
    if (!mounted.current) return;
    apply(saved.profiles.find((p) => p.id === next.id)); setNotice(preview ? tr("仅保存在本次预览", "Saved for this preview only") : tr("主机配置已保存", "Host saved"));
  });
  const remove = async () => {
    if (!profile || disabled || busy) return;
    if (!await confirm({ title: tr("删除主机配置", "Delete host"), message: `${profile.name} · ${HOST_ENVIRONMENTS[profile.environment]}\n${profile.target.user}@${profile.target.host}:${profile.target.port}\n仅删除本机保存的连接，不修改服务器或密钥文件。`, confirmLabel: tr("删除配置", "Delete profile") })) return;
    await request(async () => { await persist({ ...catalog, profiles: catalog.profiles.filter((p) => p.id !== profile.id) }); if (mounted.current) { apply(); setNotice(tr("主机配置已删除", "Host deleted")); } });
  };
  return <aside className="ops-host-profiles" aria-label={tr("已保存主机", "Saved hosts")}>
    <div className="ops-host-heading"><strong>{tr("主机", "Host")}</strong><Button title={tr("新建主机", "New host")} aria-label={tr("新建主机", "New host")} disabled={disabled || busy || !ready} onClick={() => void select()}><Plus size={17} /></Button><Button title={tr("重新加载主机", "Reload hosts")} aria-label={tr("重新加载主机", "Reload hosts")} disabled={disabled || busy} onClick={() => void discard().then((yes) => { if (yes) return request(load); })}><RefreshCw size={16} /></Button></div>
    <Input type="search" aria-label={tr("搜索主机", "Search hosts")} placeholder={tr("搜索主机", "Search hosts")} value={query} onChange={(e) => setQuery(e.target.value)} />
    <nav aria-label={tr("主机列表", "Host list")}>{catalog.profiles.filter((p) => `${p.name} ${p.target.host}`.toLowerCase().includes(query.toLowerCase())).map((p) => <Button variant="plain" key={p.id} aria-pressed={selected === p.id} disabled={disabled || busy} onClick={() => void select(p)}><Server size={17} /><span><strong>{p.name}</strong><small>{p.target.host}:{p.target.port}</small><small>{HOST_ENVIRONMENTS[p.environment]}</small></span></Button>)}{!catalog.profiles.length && <p>{busy ? tr("正在读取…", "Loading…") : ready ? tr("尚未保存主机", "No saved hosts") : tr("主机配置不可用", "Host profile unavailable")}</p>}</nav>
    <label>{tr("名称", "Name")}<Input aria-label={tr("主机配置名称", "Profile name")} value={name} disabled={disabled || busy} onChange={(e) => setName(e.target.value)} /></label>
    <label>{tr("环境", "Environment")}<Select aria-label={tr("主机环境", "Host environment")} value={environment} disabled={disabled || busy} onValueChange={value => { const env = value as HostEnvironment; setEnvironment(env); onEnvironmentChange(env); }}>{Object.entries(HOST_ENVIRONMENTS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</Select></label>
    <div className="ops-host-heading"><Button title={tr("保存主机配置", "Save host")} aria-label={tr("保存主机配置", "Save host")} disabled={disabled || busy || !ready || !dirty} onClick={() => void save()}><Save size={17} />{tr("保存", "Save")}</Button><Button variant="danger" title={tr("删除主机配置", "Delete host")} aria-label={tr("删除主机配置", "Delete host")} disabled={disabled || busy || !profile} onClick={() => void remove()}><Trash2 size={17} /></Button></div>
    {error && <p role="alert" className="ops-error">{error}</p>}{notice && <p role="status">{notice}</p>}{dialog}
  </aside>;
}
