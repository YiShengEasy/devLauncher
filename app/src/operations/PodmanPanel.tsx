import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { wrapPanelTab } from "./panelFocus";
import { DependencyHelp } from "@/components/DependencyHelp";
import { Button, Input, Select, isSelectPopupTarget } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Box, Copy, Play, RefreshCw, RotateCw, Square, X } from "lucide-react";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import "./podman.css";

interface Connection { Name: string; URI: string }
interface Target { connection: string | null; uri: string | null }
interface Container { Id: string; Names: string[]; Image: string; State: string; Status: string; Ports: unknown }
interface Logs { stdout: string; stderr: string; truncated: boolean }

export function PodmanPanel({ preview, onClose, engine = "podman", onEngine }: { preview: boolean; onClose: () => void; engine?: "podman" | "docker"; onEngine: (engine: "docker" | "podman") => void }) {
  const engineName = engine === "docker" ? "Docker" : "Podman";
  const command = (action: string) => `operations_${engine}_${action}`;
  const [connections, setConnections] = useState<Connection[]>([]);
  const [installed, setInstalled] = useState(false);
  const [target, setTarget] = useState<Target | null>(null);
  const [containers, setContainers] = useState<Container[]>([]);
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  const [detail, setDetail] = useState<Record<string, unknown> | null>(null);
  const [logs, setLogs] = useState<Logs | null>(null);
  const [tab, setTab] = useState<"detail" | "logs">("detail");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [checked, setChecked] = useState("");
  const lock = useRef(false), panel = useRef<HTMLDivElement>(null);
  const { confirm, dialog } = useConfirmDialog();
  const request = async (action: () => Promise<void>) => {
    if (lock.current) return; lock.current = true; setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (e) { setError(nativeMessage(e)); } finally { lock.current = false; setBusy(false); }
  };
  const discover = () => request(async () => {
    const result = await invoke<{ installed: boolean; message: string; connections: Connection[] }>(command("connections"));
    setInstalled(result.installed); setConnections(result.connections); setNotice(result.message);
    const local = { connection: null, uri: null };
    setTarget(engine === "docker" && result.installed ? local : null); setContainers([]); setSelected(""); setDetail(null); setLogs(null); setChecked("");
    if (engine === "docker" && result.installed) await refresh(local);
  });
  useEffect(() => { panel.current?.focus(); if (!preview) void discover(); }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (isSelectPopupTarget(e.target)) return;
      if (dialog || e.defaultPrevented) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (!busy) onClose(); }
      wrapPanelTab(e, panel.current);
    }; window.addEventListener("keydown", key, true); return () => window.removeEventListener("keydown", key, true);
  }, [busy, dialog, onClose]);
  const refresh = async (next: Target) => {
    setContainers([]); setSelected(""); setDetail(null); setLogs(null); setChecked("");
    setContainers(await invoke<Container[]>(command("list"), { target: next }));
    setChecked(new Date().toLocaleTimeString());
  };
  const select = (container: Container) => request(async () => {
    setSelected(container.Id); setDetail(null); setLogs(null); setTab("detail");
    setDetail(await invoke<Record<string, unknown>>(command("detail"), { target, id: container.Id }));
  });
  const selectedContainer = containers.find((c) => c.Id === selected);
  const label = target?.connection ? `${target.connection} · ${target.uri}` : tr(`本机 ${engineName} 引擎`, `Local ${engineName} engine`);
  const act = async (operation: "start" | "stop" | "restart") => {
    if (!target || !selectedContainer || busy) return;
    const name = { start: tr("启动", "Start"), stop: tr("停止", "Stop"), restart: tr("重启", "Restart") }[operation];
    if (!await confirm({ title: tr(`${name}容器`, `${name} container`), message: tr(`执行目标：${label}\n容器：${selectedContainer.Names.join(", ")}\nID：${selectedContainer.Id}\n此操作直接作用于上述引擎中的容器。`, `Target: ${label}\nContainer: ${selectedContainer.Names.join(", ")}\nID: ${selectedContainer.Id}\nThis directly affects the specified container.`), confirmLabel: name })) return;
    await request(async () => {
      await invoke(command("action"), { target, id: selectedContainer.Id, operation });
      await refresh(target); setNotice(tr(`已提交${name}，列表已刷新`, `${name} submitted. List refreshed.`));
    });
  };
  const showLogs = () => request(async () => { setTab("logs"); setLogs(null); setLogs(await invoke<Logs>(command("logs"), { target, id: selected })); });
  return <div className="ops-overlay"><div ref={panel} tabIndex={-1} className="ops-podman theme-dialog-surface" role="dialog" aria-modal="true" aria-label={tr(`${engineName} 容器`, `${engineName} containers`)}>
    <header><Box size={21} /><strong>{tr("容器管理", "Containers")}</strong>
      <Select aria-label={tr("容器引擎", "Engine")} value={engine} disabled={busy} onValueChange={value => onEngine(value === "docker" ? "docker" : "podman")}>
        <option value="docker">Docker</option><option value="podman">Podman</option>
      </Select><Button aria-label={tr(`重新检测 ${engineName}`, `Check ${engineName} again`)} title={tr(`重新检测 ${engineName}`, `Check ${engineName} again`)} disabled={preview || busy} onClick={() => void discover()}><RefreshCw size={18} /></Button><Button variant="ghost" aria-label={tr("关闭容器工具", "Close containers")} title={tr("关闭", "Close")} disabled={busy} onClick={onClose}><X size={19} /></Button></header>
    <div className="ops-podman-toolbar"><Select aria-label={tr("容器执行目标", "Container target")} disabled={!installed || busy || preview || engine === "docker"} value={target ? JSON.stringify(target) : ""} onValueChange={value => { const next = value ? JSON.parse(value) as Target : null; setTarget(next); if (next) void request(() => refresh(next)); }}><option value="" disabled>{tr("选择执行目标", "Select target")}</option><option value={JSON.stringify({ connection: null, uri: null })}>{tr("本机引擎（非远程）", "Local engine")}</option>{connections.map((c) => <option key={c.Name} value={JSON.stringify({ connection: c.Name, uri: c.URI })}>{c.Name} · {c.URI}</option>)}</Select><Input type="search" placeholder={tr("搜索容器或镜像", "Search containers or images")} aria-label={tr("搜索容器或镜像", "Search containers or images")} value={query} onChange={(e) => setQuery(e.target.value)} /><Button title={tr("刷新容器", "Refresh containers")} aria-label={tr("刷新容器", "Refresh containers")} disabled={!target || busy} onClick={() => target && void request(() => refresh(target))}><RefreshCw size={17} /></Button></div>
    {target && <p className="ops-podman-target">{label}{checked && ` · ${checked}`}</p>}
    {error && <p className="ops-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice} {!installed && <DependencyHelp id={engine} />}</p>}
    {preview && <p role="status">{tr("设计预览不连接容器引擎", "Preview has no engine connection")}</p>}
    <div className="ops-podman-body"><nav aria-label={tr("容器列表", "Containers")}>{containers.filter((c) => `${c.Names.join(" ")} ${c.Image}`.toLowerCase().includes(query.toLowerCase())).map((container) => <Button variant="plain" key={container.Id} className="ops-container-row" aria-pressed={selected === container.Id} disabled={busy} onClick={() => void select(container)}><Box size={21} /><span><strong>{container.Names.join(", ")}</strong><small>{container.Image}</small><small>{container.Status || container.State}</small></span><i className={`ops-dot ${container.State === "running" ? "running" : "stopped"}`} /></Button>)}{!containers.length && <p className="ops-muted">{busy ? tr("正在读取…", "Loading…") : !target ? tr("尚未选择执行目标", "Select a target") : checked ? tr("该引擎没有容器", "No containers") : tr("容器状态不可用", "Status unavailable")}</p>}</nav>
    <section aria-label={tr("容器详情", "Container details")}>{selectedContainer ? <><h2>{selectedContainer.Names.join(", ")}</h2><code className="ops-container-id">{selectedContainer.Id}</code><div className="ops-podman-actions"><Button disabled={busy || selectedContainer.State === "running"} onClick={() => void act("start")}><Play size={15} />{tr("启动", "Start")}</Button><Button variant="danger" disabled={busy || selectedContainer.State !== "running"} onClick={() => void act("stop")}><Square size={15} />{tr("停止", "Stop")}</Button><Button disabled={busy} onClick={() => void act("restart")}><RotateCw size={15} />{tr("重启", "Restart")}</Button></div>
      <div className="ops-tabs" role="tablist" aria-label={tr("容器信息", "Container info")}><Button variant="plain" role="tab" aria-selected={tab === "detail"} onClick={() => setTab("detail")}>{tr("详情", "Details")}</Button><Button variant="plain" role="tab" aria-selected={tab === "logs"} disabled={busy} onClick={() => void showLogs()}>{tr("最近日志", "Recent logs")}</Button></div>
      {tab === "detail" ? <dl className="ops-container-detail">{detail && Object.entries(detail).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{typeof value === "object" ? JSON.stringify(value, null, 2) : String(value ?? "—")}</dd></div>)}</dl> : <><div className="ops-podman-actions"><Button disabled={busy} title={tr("刷新日志", "Refresh logs")} aria-label={tr("刷新日志", "Refresh logs")} onClick={() => void showLogs()}><RefreshCw size={16} /></Button><Button disabled={!logs} title={tr("复制日志", "Copy logs")} aria-label={tr("复制容器日志", "Copy logs")} onClick={() => void navigator.clipboard.writeText(`${logs?.stdout ?? ""}\n${logs?.stderr ?? ""}`).then(() => setNotice(tr("日志已复制", "Logs copied"))).catch((e) => setError(nativeMessage(e)))}><Copy size={16} /></Button></div>{logs?.truncated && <p role="status">{tr("日志超过读取上限，内容已截断", "Logs truncated")}</p>}<pre>{logs ? `${logs.stdout}${logs.stderr ? `\n[stderr]\n${logs.stderr}` : ""}` || tr("暂无日志", "No logs") : busy ? tr("正在读取日志…", "Loading logs…") : tr("日志不可用", "Logs unavailable")}</pre></>}
    </> : <div className="ops-empty">{tr("选择容器", "Select container")}</div>}</section></div>{dialog}
  </div></div>;
}
