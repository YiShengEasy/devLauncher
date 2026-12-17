import { wrapPanelTab } from "./panelFocus";
import { Button, Input, Select, isSelectPopupTarget } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Activity, Eye, RefreshCw, Server, X } from "lucide-react";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import "./rabbit.css";

interface Queue { name: string; state: string; messages: number; messages_ready: number; messages_unacknowledged: number; consumers: number; durable: boolean }
interface Consumer { queue: string; tag: string; channel: string; ackRequired: boolean }
interface Message { payload: string; payloadBytes: number; routingKey: string; redelivered: boolean; truncated: boolean }
interface Overview { rabbitmqVersion: string; clusterName: string; queueTotals: { messages?: number; messages_ready?: number } | null }

export function RabbitPanel({ preview, onClose }: { preview: boolean; onClose: () => void }) {
  const [origin, setOrigin] = useState("http://127.0.0.1:15672");
  const [vhost, setVhost] = useState("/"), [user, setUser] = useState(""), [password, setPassword] = useState("");
  const [environment, setEnvironment] = useState("local");
  const [connected, setConnected] = useState(false), [overview, setOverview] = useState<Overview | null>(null);
  const [queues, setQueues] = useState<Queue[]>([]), [consumers, setConsumers] = useState<Consumer[]>([]);
  const [page, setPage] = useState(1), [tab, setTab] = useState<"queues" | "consumers">("queues");
  const [selected, setSelected] = useState(""), [messages, setMessages] = useState<Message[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const panel = useRef<HTMLDivElement>(null), lock = useRef(false), alive = useRef(true), connectionVersion = useRef(0);
  const { confirm, dialog } = useConfirmDialog();
  const target = { origin: origin.trim(), vhost, user };
  const credentials = { password };
  const run = async (action: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (e) { if (alive.current) setError(String(e)); }
    finally { lock.current = false; if (alive.current) setBusy(false); }
  };
  const load = async (nextPage: number, nextTab: "queues" | "consumers") => {
    const version = connectionVersion.current;
    if (nextTab === "queues") {
      const data = await invoke<Queue[]>("operations_rabbit_queues", { target, credentials, page: nextPage });
      if (alive.current && version === connectionVersion.current) { setQueues(data); setPage(nextPage); setTab(nextTab); }
    } else {
      const data = await invoke<Consumer[]>("operations_rabbit_consumers", { target, credentials, page: nextPage });
      if (alive.current && version === connectionVersion.current) { setConsumers(data); setPage(nextPage); setTab(nextTab); }
    }
  };
  const connect = () => run(async () => {
    if (environment === "production" && !await confirm({ title: "连接生产 RabbitMQ", message: `${origin} · ${vhost}`, confirmLabel: "连接" })) return;
    const version = connectionVersion.current;
    const data = await invoke<Overview>("operations_rabbit_overview", { target, credentials });
    if (!alive.current || version !== connectionVersion.current) return;
    setOverview(data); setConnected(true); await load(1, "queues");
  });
  const disconnect = () => { connectionVersion.current += 1; setConnected(false); setOverview(null); setQueues([]); setConsumers([]); setMessages([]); setSelected(""); setPassword(""); };
  const peek = (name: string) => run(async () => {
    if (!await confirm({ title: "查看队列消息", message: `${origin} · ${vhost} / ${name}\n取出的消息会重新入队，可能改变消息顺序。最多查看 5 条，每条显示前 4 KB。`, confirmLabel: "查看并重新入队" })) return;
    const version = connectionVersion.current;
    const data = await invoke<Message[]>("operations_rabbit_peek", { target, credentials, name, count: 5 });
    if (alive.current && version === connectionVersion.current) { setSelected(name); setMessages(data); setNotice(data.length ? `读取 ${data.length} 条消息并重新入队` : "队列暂无可查看的消息"); }
  });
  useEffect(() => { alive.current = true; panel.current?.focus(); return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (isSelectPopupTarget(e.target)) return;
      if (dialog || e.defaultPrevented) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); disconnect(); onClose(); }
      wrapPanelTab(e, panel.current);
    }; window.addEventListener("keydown", key, true); return () => window.removeEventListener("keydown", key, true);
  }, [dialog, onClose]);
  return <div className="ops-overlay"><div ref={panel} tabIndex={-1} className="ops-rabbit theme-dialog-surface" role="dialog" aria-modal="true" aria-label="RabbitMQ 队列">
    <header><Activity size={21} /><strong>RabbitMQ</strong><span>{connected ? `${overview?.clusterName} · ${overview?.rabbitmqVersion}` : "队列监控"}</span><Button variant="ghost" title="关闭队列工具" aria-label="关闭队列工具" onClick={() => { disconnect(); onClose(); }}><X size={19} /></Button></header>
    <form className="ops-rabbit-connect" onSubmit={(e) => { e.preventDefault(); if (!preview) void connect(); }}>
      <label>管理接口地址<Input required type="url" value={origin} disabled={connected || busy} onChange={(e) => setOrigin(e.target.value)} /></label>
      <label>虚拟主机<Input required value={vhost} disabled={connected || busy} onChange={(e) => setVhost(e.target.value)} /></label>
      <label>用户<Input required value={user} disabled={connected || busy} onChange={(e) => setUser(e.target.value)} /></label>
      <label>密码<Input required type="password" autoComplete="off" value={password} disabled={connected || busy} onChange={(e) => setPassword(e.target.value)} /></label>
      <label>环境<Select aria-label="RabbitMQ 环境" value={environment} disabled={connected || busy} onValueChange={setEnvironment}><option value="local">本地</option><option value="test">测试</option><option value="production">生产</option></Select></label>
      <Button variant="primary" type="submit" disabled={preview || connected || busy}>连接</Button><Button type="button" disabled={!connected} onClick={disconnect}>断开</Button>
    </form>
    {preview && <p role="status">设计预览不连接队列</p>}{error && <p className="ops-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {connected && <div className="ops-rabbit-summary"><div><small>消息总数</small><strong>{overview?.queueTotals?.messages ?? "—"}</strong></div><div><small>待消费</small><strong>{overview?.queueTotals?.messages_ready ?? "—"}</strong></div><div><small>虚拟主机</small><strong>{vhost}</strong></div></div>}
    <div className="ops-rabbit-toolbar"><div className="ops-tabs" role="tablist" aria-label="队列视图"><Button variant="plain" role="tab" aria-selected={tab === "queues"} disabled={!connected || busy} onClick={() => void run(() => load(1, "queues"))}>队列</Button><Button variant="plain" role="tab" aria-selected={tab === "consumers"} disabled={!connected || busy} onClick={() => void run(() => load(1, "consumers"))}>消费者</Button></div><Button title="刷新" aria-label="刷新队列数据" disabled={!connected || busy} onClick={() => void run(() => load(page, tab))}><RefreshCw size={17} /></Button></div>
    <div className="ops-rabbit-results">{!connected ? <div className="ops-rabbit-empty"><Server size={30} /><span>连接管理接口后查看实时队列</span></div> : tab === "queues" ? <table><thead><tr><th>队列</th><th>状态</th><th>消息</th><th>待消费</th><th>未确认</th><th>消费者</th><th>操作</th></tr></thead><tbody>{queues.map((q) => <tr key={q.name}><td title={q.name}>{q.name}</td><td>{q.state}</td><td>{q.messages}</td><td>{q.messages_ready}</td><td>{q.messages_unacknowledged}</td><td>{q.consumers}</td><td><Button title={`查看 ${q.name} 消息`} aria-label={`查看 ${q.name} 消息`} disabled={busy} onClick={() => void peek(q.name)}><Eye size={16} /></Button></td></tr>)}</tbody></table> : <table><thead><tr><th>队列</th><th>消费者</th><th>通道</th><th>手动确认</th></tr></thead><tbody>{consumers.map((c, i) => <tr key={`${c.tag}-${i}`}><td>{c.queue}</td><td>{c.tag}</td><td>{c.channel}</td><td>{c.ackRequired ? "是" : "否"}</td></tr>)}</tbody></table>}</div>
    {connected && <footer><Button disabled={busy || page <= 1} onClick={() => void run(() => load(page - 1, tab))}>上一页</Button><span>第 {page} 页 · 每页最多 100 项</span><Button disabled={busy || (tab === "queues" ? queues : consumers).length < 100} onClick={() => void run(() => load(page + 1, tab))}>下一页</Button></footer>}
    {selected && <section className="ops-rabbit-messages"><h3>{selected} · 消息预览</h3>{messages.map((m, i) => <article key={i}><div>#{i + 1} · {m.routingKey || "默认路由"} · {m.payloadBytes} B {m.redelivered && "· 已重新投递"} {m.truncated && "· 内容截断"}</div><pre>{m.payload}</pre></article>)}</section>}{dialog}
  </div></div>;
}
