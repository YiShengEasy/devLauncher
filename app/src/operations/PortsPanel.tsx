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
  { address: "127.0.0.1", port: 5173, pid: 4101, process: "node", directory: "/projects/demo/front", projectName: "示例商城", matchKind: "工作目录" },
  { address: "*", port: 8080, pid: 4102, process: "server", directory: "/projects/demo", projectName: "示例商城", matchKind: "配置端口" },
  { address: "127.0.0.1", port: 3306, pid: 1860, process: "mysqld", directory: null, projectName: null, matchKind: null },
];

export function PortsPanel({ preview, onClose, initialPort }: { initialPort?: number; preview: boolean; onClose: () => void }) {
  const [rows, setRows] = useState<PortEntry[]>(preview ? SAMPLE_PORTS : []);
  const [query, setQuery] = useState(initialPort ? ":" + initialPort : "");
  const [filter, setFilter] = useState<"all" | "linked" | "other">("all");
  const [loading, setLoading] = useState(!preview);
  const [checked, setChecked] = useState(preview ? "设计预览" : "");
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
    } catch (e) { setError(String(e)); }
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
    if (!await confirm({ title: "结束监听进程", confirmLabel: "结束进程", message: `进程：${row.process}（PID ${row.pid}）\n目标端口：${row.address}:${row.port}\n该进程当前监听：${expectedPorts.join(", ")}\n\n将发送温和的终止请求；同一进程的其他端口也会停止。系统或工作流可能自动重启该进程。` })) return;
    setClosingPid(row.pid); setError(""); setNotice("");
    try {
      if (preview) {
        setRows((current) => current.filter((item) => item.pid !== row.pid));
        setNotice(`预览：已关闭进程 ${row.pid}`);
      } else {
        const outcome = await invoke<PortStopResult>("operations_port_stop", { pid: row.pid, port: row.port, address: row.address, processName: row.process, directory: row.directory, expectedPorts });
        await refresh();
        setNotice(outcome.listenerStopped ? `进程 ${row.pid} 已不再监听目标端口` : `已发送终止请求，但进程 ${row.pid} 仍在监听；可能正在退出或由服务自动重启`);
      }
    } catch (e) { setError(String(e)); }
    finally { setClosingPid(null); }
  };
  const filtered = rows.filter((row) => {
    if (filter === "linked" && !row.projectName) return false;
    if (filter === "other" && row.projectName) return false;
    if (/^:\d+$/.test(query.trim())) return row.port === Number(query.trim().slice(1));
    return `${row.port} ${row.address} ${row.process} ${row.pid} ${row.projectName ?? ""} ${row.directory ?? ""}`.toLowerCase().includes(query.trim().toLowerCase());
  });
  return <div className="ops-overlay"><div ref={panel} tabIndex={-1} className="ops-ports theme-dialog-surface" role="dialog" aria-modal="true" aria-label="端口管理">
    <header><Network size={21} /><strong>端口管理</strong><span>本机 TCP 监听</span><Button variant="ghost" title="刷新端口" aria-label="刷新端口" disabled={loading || closingPid !== null || preview} onClick={() => void refresh()}><RefreshCw size={18} /></Button><Button variant="ghost" title="关闭" aria-label="关闭端口管理" disabled={closingPid !== null} onClick={onClose}><X size={19} /></Button></header>
    <div className="ops-ports-toolbar"><label><ThemedIcon kind="search" size={18} classic={<Search size={18} />} /><Input density="plain" type="search" aria-label="搜索端口、进程或项目" placeholder="搜索端口、进程或项目" value={query} onChange={(e) => setQuery(e.target.value)} /></label><div role="group" aria-label="端口筛选">{([ ["all", "全部"], ["linked", "已关联项目"], ["other", "未关联"] ] as const).map(([value, label]) => <Button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</Button>)}</div><span>{checked && `${checked} · `}{rows.length} 个监听项</span></div>
    {error && <p className="ops-ports-error ops-error" role="alert">{error}</p>}
    {notice && <p className="ops-ports-notice" role="status">{notice}</p>}
    <div className="ops-ports-scroll"><table><thead><tr><th>端口</th><th>监听地址</th><th>所属项目</th><th>进程</th><th>PID</th><th>工作目录</th><th>操作</th></tr></thead><tbody>{filtered.map((row) => <tr key={`${row.pid}-${row.address}-${row.port}`}><td className="ops-ports-number">{row.port}</td><td>{row.address}</td><td>{row.projectName ? <><strong>{row.projectName}</strong><small>{row.matchKind}匹配</small></> : <span className="ops-muted">{row.matchKind ?? "未关联"}</span>}</td><td>{row.process}</td><td>{row.pid}</td><td className="ops-ports-directory" title={row.directory ?? ""}>{row.directory ?? "—"}</td><td><Button variant="danger" density="compact" title={`结束进程 ${row.pid}，可能同时关闭其其他端口`} aria-label={`关闭端口 ${row.port} 的进程`} disabled={loading || closingPid !== null || row.pid <= 4} onClick={() => void stop(row)}><Square size={13} fill="currentColor" />关闭</Button></td></tr>)}</tbody></table>{!filtered.length && <div className="ops-ports-empty">{loading ? "正在读取监听端口…" : error ? "读取失败，可重试" : query || filter !== "all" ? "没有匹配的监听项" : "暂无可见的 TCP 监听端口"}</div>}</div>
    <footer>关闭会结束占用端口的进程，不会只关闭单个套接字。项目归属按工作目录或配置端口推断。{preview && <span>设计预览数据</span>}</footer>{dialog}
  </div></div>;
}
