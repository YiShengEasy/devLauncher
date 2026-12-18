import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { wrapPanelTab } from "./panelFocus";
import { Button, Input } from "@/components/ui/controls";
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Network, RefreshCw, Search, Square, X } from "lucide-react";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import "./ports.css";

interface PortEntry {
  address: string;
  port: number;
  pid: number;
  process: string;
  directory: string | null;
  projectName: string | null;
  matchKind: string | null;
}
interface PortStopResult { listenerStopped: boolean }

const SAMPLE_PORTS: PortEntry[] = [
  { address: "127.0.0.1", port: 5173, pid: 4101, process: "node", directory: "/projects/demo/front", projectName: tr("示例商城", "Sample shop"), matchKind: tr("工作目录", "Working directory") },
  { address: "*", port: 8080, pid: 4102, process: "server", directory: "/projects/demo", projectName: tr("示例商城", "Sample shop"), matchKind: tr("配置端口", "Configured port") },
  { address: "127.0.0.1", port: 3306, pid: 1860, process: "mysqld", directory: null, projectName: null, matchKind: null },
];

export function PortsPanel({ preview, onClose, initialPort }: { initialPort?: number; preview: boolean; onClose: () => void }) {
  const [rows, setRows] = useState<PortEntry[]>(preview ? SAMPLE_PORTS : []);
  const [query, setQuery] = useState(initialPort ? ":" + initialPort : "");
  const [filter, setFilter] = useState<"all" | "linked" | "other">("all");
  const [loading, setLoading] = useState(!preview);
  const [checked, setChecked] = useState(preview ? tr("设计预览", "Preview") : "");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [closingPid, setClosingPid] = useState<number | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const { confirm, dialog } = useConfirmDialog();
  const refresh = useCallback(async () => {
    if (preview) return;
    setLoading(true); setError("");
    try {
      setRows(await invoke<PortEntry[]>("operations_ports"));
      setChecked(new Date().toLocaleTimeString());
    } catch (e) { setError(nativeMessage(e)); }
    finally { setLoading(false); }
  }, [preview]);
  useEffect(() => { panel.current?.focus(); void refresh(); }, [refresh]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (dialog || event.defaultPrevented || closingPid !== null) return;
      wrapPanelTab(event, panel.current);
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [closingPid, dialog, onClose]);
  const stop = async (row: PortEntry) => {
    if (closingPid !== null) return;
    const expectedPorts = [...new Set(rows.filter((item) => item.pid === row.pid).map((item) => item.port))].sort((a, b) => a - b);
    if (!await confirm({ title: tr("结束监听进程", "Stop listening process"), confirmLabel: tr("结束进程", "End process"), message: tr(`进程：${row.process}（PID ${row.pid}）\n目标端口：${row.address}:${row.port}\n该进程当前监听：${expectedPorts.join(", ")}\n\n将发送温和的终止请求；同一进程的其他端口也会停止。系统或工作流可能自动重启该进程。`, `Process: ${row.process} (PID ${row.pid})\nTarget: ${row.address}:${row.port}\nListening on: ${expectedPorts.join(", ")}\n\nRequest a graceful shutdown of the process and all its ports. The system or workflow may restart it.`) })) return;
    setClosingPid(row.pid); setError(""); setNotice("");
    try {
      if (preview) {
        setRows((current) => current.filter((item) => item.pid !== row.pid));
        setNotice(tr(`预览：已关闭进程 ${row.pid}`, `Preview: stopped ${row.pid}`));
      } else {
        const outcome = await invoke<PortStopResult>("operations_port_stop", { pid: row.pid, port: row.port, address: row.address, processName: row.process, directory: row.directory, expectedPorts });
        await refresh();
        setNotice(outcome.listenerStopped ? tr(`进程 ${row.pid} 已不再监听目标端口`, `Process ${row.pid} no longer listens on this port`) : tr(`已发送终止请求，但进程 ${row.pid} 仍在监听；可能正在退出或由服务自动重启`, `Shutdown requested. Process ${row.pid} is still listening or restarting.`));
      }
    } catch (e) { setError(nativeMessage(e)); }
    finally { setClosingPid(null); }
  };
  const filtered = rows.filter((row) => {
    if (filter === "linked" && !row.projectName) return false;
    if (filter === "other" && row.projectName) return false;
    if (/^:\d+$/.test(query.trim())) return row.port === Number(query.trim().slice(1));
    return `${row.port} ${row.address} ${row.process} ${row.pid} ${row.projectName ?? ""} ${row.directory ?? ""}`.toLowerCase().includes(query.trim().toLowerCase());
  });
  return <div className="ops-overlay"><div ref={panel} tabIndex={-1} className="ops-ports theme-dialog-surface" role="dialog" aria-modal="true" aria-label={tr("端口管理", "Ports")}>
    <header><Network size={21} /><strong>{tr("端口管理", "Ports")}</strong><span>{tr("本机 TCP 监听", "Local TCP listeners")}</span><Button variant="ghost" title={tr("刷新端口", "Refresh ports")} aria-label={tr("刷新端口", "Refresh ports")} disabled={loading || closingPid !== null || preview} onClick={() => void refresh()}><RefreshCw size={18} /></Button><Button variant="ghost" title={tr("关闭", "Close")} aria-label={tr("关闭端口管理", "Close ports")} disabled={closingPid !== null} onClick={onClose}><X size={19} /></Button></header>
    <div className="ops-ports-toolbar"><label><ThemedIcon kind="search" size={18} classic={<Search size={18} />} /><Input density="plain" type="search" aria-label={tr("搜索端口、进程或项目", "Find a port, process or project")} placeholder={tr("搜索端口、进程或项目", "Find a port, process or project")} value={query} onChange={(e) => setQuery(e.target.value)} /></label><div role="group" aria-label={tr("端口筛选", "Filter ports")}>{([ ["all", tr("全部", "All")], ["linked", tr("已关联项目", "Linked")], ["other", tr("未关联", "Unlinked")] ] as const).map(([value, label]) => <Button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</Button>)}</div><span>{checked && `${checked} · `}{rows.length} {tr("个监听项", " listeners")}</span></div>
    {error && <p className="ops-ports-error ops-error" role="alert">{error}</p>}
    {notice && <p className="ops-ports-notice" role="status">{notice}</p>}
    <div className="ops-ports-scroll"><table><thead><tr><th>{tr("端口", "Port")}</th><th>{tr("监听地址", "Address")}</th><th>{tr("所属项目", "Project")}</th><th>{tr("进程", "Process")}</th><th>PID</th><th>{tr("工作目录", "Working directory")}</th><th>{tr("操作", "Actions")}</th></tr></thead><tbody>{filtered.map((row) => <tr key={`${row.pid}-${row.address}-${row.port}`}><td className="ops-ports-number">{row.port}</td><td>{row.address}</td><td>{row.projectName ? <><strong>{row.projectName}</strong><small>{row.matchKind}{tr("匹配", "Match")}</small></> : <span className="ops-muted">{row.matchKind ?? tr("未关联", "Unlinked")}</span>}</td><td>{row.process}</td><td>{row.pid}</td><td className="ops-ports-directory" title={row.directory ?? ""}>{row.directory ?? "—"}</td><td><Button variant="danger" density="compact" title={tr(`结束进程 ${row.pid}，可能同时关闭其其他端口`, `Stop process ${row.pid} and its other ports`)} aria-label={tr(`关闭端口 ${row.port} 的进程`, `Stop process on port ${row.port}`)} disabled={loading || closingPid !== null || row.pid <= 4} onClick={() => void stop(row)}><Square size={13} fill="currentColor" />{tr("关闭", "Close")}</Button></td></tr>)}</tbody></table>{!filtered.length && <div className="ops-ports-empty">{loading ? tr("正在读取监听端口…", "Loading ports…") : error ? tr("读取失败，可重试", "Could not load. Retry.") : query || filter !== "all" ? tr("没有匹配的监听项", "No matching listeners") : tr("暂无可见的 TCP 监听端口", "No visible TCP listeners")}</div>}</div>
    <footer>{tr("关闭会结束占用端口的进程，不会只关闭单个套接字。项目归属按工作目录或配置端口推断。", "Stopping a process closes all its ports. Projects are inferred from the working directory or configured port.")}{preview && <span>{tr("设计预览数据", "Preview data")}</span>}</footer>{dialog}
  </div></div>;
}
