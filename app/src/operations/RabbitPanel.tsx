import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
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
    try { await action(); } catch (e) { if (alive.current) setError(nativeMessage(e)); }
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
    if (environment === "production" && !await confirm({ title: tr("连接生产 RabbitMQ", "Connect to production RabbitMQ"), message: `${origin} · ${vhost}`, confirmLabel: tr("连接", "Connect") })) return;
    const version = connectionVersion.current;
    const data = await invoke<Overview>("operations_rabbit_overview", { target, credentials });
    if (!alive.current || version !== connectionVersion.current) return;
    setOverview(data); setConnected(true); await load(1, "queues");
  });
  const disconnect = () => { connectionVersion.current += 1; setConnected(false); setOverview(null); setQueues([]); setConsumers([]); setMessages([]); setSelected(""); setPassword(""); };
  const peek = (name: string) => run(async () => {
    if (!await confirm({ title: tr("查看队列消息", "Inspect messages"), message: tr(`${origin} · ${vhost} / ${name}\n取出的消息会重新入队，可能改变消息顺序。最多查看 5 条，每条显示前 4 KB。`, `${origin} · ${vhost} / ${name}\nRequeueing can change message order. Preview up to 5 messages, 4 KB each.`), confirmLabel: tr("查看并重新入队", "Inspect and requeue") })) return;
    const version = connectionVersion.current;
    const data = await invoke<Message[]>("operations_rabbit_peek", { target, credentials, name, count: 5 });
    if (alive.current && version === connectionVersion.current) { setSelected(name); setMessages(data); setNotice(data.length ? tr(`读取 ${data.length} 条消息并重新入队`, `${data.length} messages requeued`) : tr("队列暂无可查看的消息", "No messages")); }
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
  return <div className="ops-overlay"><div ref={panel} tabIndex={-1} className="ops-rabbit theme-dialog-surface" role="dialog" aria-modal="true" aria-label={tr("RabbitMQ 队列", "RabbitMQ queues")}>
    <header><Activity size={21} /><strong>RabbitMQ</strong><span>{connected ? `${overview?.clusterName} · ${overview?.rabbitmqVersion}` : tr("队列监控", "Queue monitor")}</span><Button variant="ghost" title={tr("关闭队列工具", "Close queues")} aria-label={tr("关闭队列工具", "Close queues")} onClick={() => { disconnect(); onClose(); }}><X size={19} /></Button></header>
    <form className="ops-rabbit-connect" onSubmit={(e) => { e.preventDefault(); if (!preview) void connect(); }}>
      <label>{tr("管理接口地址", "Management URL")}<Input required type="url" value={origin} disabled={connected || busy} onChange={(e) => setOrigin(e.target.value)} /></label>
      <label>{tr("虚拟主机", "Virtual host")}<Input required value={vhost} disabled={connected || busy} onChange={(e) => setVhost(e.target.value)} /></label>
      <label>{tr("用户", "User")}<Input required value={user} disabled={connected || busy} onChange={(e) => setUser(e.target.value)} /></label>
      <label>{tr("密码", "Password")}<Input required type="password" autoComplete="off" value={password} disabled={connected || busy} onChange={(e) => setPassword(e.target.value)} /></label>
      <label>{tr("环境", "Environment")}<Select aria-label={tr("RabbitMQ 环境", "RabbitMQ environment")} value={environment} disabled={connected || busy} onValueChange={setEnvironment}><option value="local">{tr("本地", "Local")}</option><option value="test">{tr("测试", "Test")}</option><option value="production">{tr("生产", "Production")}</option></Select></label>
      <Button variant="primary" type="submit" disabled={preview || connected || busy}>{tr("连接", "Connect")}</Button><Button type="button" disabled={!connected} onClick={disconnect}>{tr("断开", "Disconnect")}</Button>
    </form>
    {preview && <p role="status">{tr("设计预览不连接队列", "Preview has no queue connection")}</p>}{error && <p className="ops-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {connected && <div className="ops-rabbit-summary"><div><small>{tr("消息总数", "Total")}</small><strong>{overview?.queueTotals?.messages ?? "—"}</strong></div><div><small>{tr("待消费", "Ready")}</small><strong>{overview?.queueTotals?.messages_ready ?? "—"}</strong></div><div><small>{tr("虚拟主机", "Virtual host")}</small><strong>{vhost}</strong></div></div>}
    <div className="ops-rabbit-toolbar"><div className="ops-tabs" role="tablist" aria-label={tr("队列视图", "Queue view")}><Button variant="plain" role="tab" aria-selected={tab === "queues"} disabled={!connected || busy} onClick={() => void run(() => load(1, "queues"))}>{tr("队列", "Queues")}</Button><Button variant="plain" role="tab" aria-selected={tab === "consumers"} disabled={!connected || busy} onClick={() => void run(() => load(1, "consumers"))}>{tr("消费者", "Consumers")}</Button></div><Button title={tr("刷新", "Refresh")} aria-label={tr("刷新队列数据", "Refresh queues")} disabled={!connected || busy} onClick={() => void run(() => load(page, tab))}><RefreshCw size={17} /></Button></div>
    <div className="ops-rabbit-results">{!connected ? <div className="ops-rabbit-empty"><Server size={30} /><span>{tr("连接管理接口后查看实时队列", "Connect to view live queues")}</span></div> : tab === "queues" ? <table><thead><tr><th>{tr("队列", "Queues")}</th><th>{tr("状态", "Status")}</th><th>{tr("消息", "Messages")}</th><th>{tr("待消费", "Ready")}</th><th>{tr("未确认", "Unacked")}</th><th>{tr("消费者", "Consumers")}</th><th>{tr("操作", "Actions")}</th></tr></thead><tbody>{queues.map((q) => <tr key={q.name}><td title={q.name}>{q.name}</td><td>{q.state}</td><td>{q.messages}</td><td>{q.messages_ready}</td><td>{q.messages_unacknowledged}</td><td>{q.consumers}</td><td><Button title={tr(`查看 ${q.name} 消息`, `Inspect ${q.name} messages`)} aria-label={tr(`查看 ${q.name} 消息`, `Inspect ${q.name} messages`)} disabled={busy} onClick={() => void peek(q.name)}><Eye size={16} /></Button></td></tr>)}</tbody></table> : <table><thead><tr><th>{tr("队列", "Queues")}</th><th>{tr("消费者", "Consumers")}</th><th>{tr("通道", "Channel")}</th><th>{tr("手动确认", "Manual ack")}</th></tr></thead><tbody>{consumers.map((c, i) => <tr key={`${c.tag}-${i}`}><td>{c.queue}</td><td>{c.tag}</td><td>{c.channel}</td><td>{c.ackRequired ? tr("是", "Yes") : tr("否", "No")}</td></tr>)}</tbody></table>}</div>
    {connected && <footer><Button disabled={busy || page <= 1} onClick={() => void run(() => load(page - 1, tab))}>{tr("上一页", "Previous")}</Button><span>{tr("第", "Page ")} {page} {tr("页 · 每页最多 100 项", " · 100 per page")}</span><Button disabled={busy || (tab === "queues" ? queues : consumers).length < 100} onClick={() => void run(() => load(page + 1, tab))}>{tr("下一页", "Next")}</Button></footer>}
    {selected && <section className="ops-rabbit-messages"><h3>{selected} {tr("· 消息预览", "· Message preview")}</h3>{messages.map((m, i) => <article key={i}><div>#{i + 1} · {m.routingKey || tr("默认路由", "Default route")} · {m.payloadBytes} B {m.redelivered && tr("· 已重新投递", "· Redelivered")} {m.truncated && tr("· 内容截断", "· Truncated")}</div><pre>{m.payload}</pre></article>)}</section>}{dialog}
  </div></div>;
}
