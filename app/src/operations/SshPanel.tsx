import { wrapPanelTab } from "./panelFocus";
import { Button, Input, isSelectPopupTarget } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { FolderOpen, Server, Square, Unplug, X } from "lucide-react";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { encodeTerminalInput } from "@/components/workflowTerminal";
import { HostProfiles } from "./HostProfiles";
import type { HostEnvironment } from "./hostModel";
import "@xterm/xterm/css/xterm.css";
import "./ssh.css";

export function SshPanel({ preview, onClose }: { preview: boolean; onClose: () => void }) {
  const [host, setHost] = useState("");
  const [user, setUser] = useState("");
  const [port, setPort] = useState("22");
  const [identityFile, setIdentityFile] = useState("");
  const [session, setSession] = useState("");
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [environment, setEnvironment] = useState<HostEnvironment>("test");
  const [dirty, setDirty] = useState(false);
  const [hostBusy, setHostBusy] = useState(false);
  const locked = active || busy || hostBusy;
  const panel = useRef<HTMLDivElement>(null), container = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null), currentSession = useRef("");
  const pending = useRef(false), mounted = useRef(true);
  const { confirm, dialog } = useConfirmDialog();
  const disconnect = async () => {
    if (!currentSession.current) return;
    await invoke("terminal_kill", { sessionId: currentSession.current });
    setActive(false);
  };
  const close = async () => {
    if (pending.current || hostBusy) return;
    if (active && !await confirm({ title: "断开 SSH 连接", message: `${user}@${host}:${port}\n关闭将断开此 SSH 会话，远端后台服务不保证随之停止。`, confirmLabel: "断开并关闭" })) return;
    if (dirty && !await confirm({ title: "放弃未保存的主机修改", message: "当前主机配置有未保存的修改。", confirmLabel: "放弃修改并关闭" })) return;
    try { await disconnect(); onClose(); } catch (e) { setError(String(e)); }
  };
  useEffect(() => {
    mounted.current = true; panel.current?.focus();
    return () => { mounted.current = false; if (currentSession.current) void invoke("terminal_kill", { sessionId: currentSession.current }).catch(() => {}); };
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (isSelectPopupTarget(e.target)) return;
      if (dialog || panel.current?.querySelector('[role="alertdialog"]') || e.defaultPrevented) return;
      if (!container.current?.contains(document.activeElement)) wrapPanelTab(e, panel.current);
      // Escape belongs to interactive remote programs while terminal is focused.
      if (e.key === "Escape" && !container.current?.contains(document.activeElement)) { e.preventDefault(); e.stopPropagation(); void close(); }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [active, busy, dialog, host, user, port, dirty, hostBusy]);
  useEffect(() => {
    if (!session || !container.current) return;
    const term = new Terminal({ cursorBlink: true, fontSize: 13, scrollback: 5000, theme: { background: "#0b1017", foreground: "#e6edf3" } });
    const fit = new FitAddon(); term.loadAddon(fit); term.open(container.current); terminal.current = term;
    let disposed = false, offset = 0, timer: number;
    const resize = () => { fit.fit(); void invoke("terminal_resize", { sessionId: session, cols: term.cols, rows: term.rows }).catch((e) => !disposed && setError(String(e))); };
    const observer = new ResizeObserver(resize); observer.observe(container.current); resize(); term.focus();
    const input = term.onData((data) => { void invoke("terminal_write", { sessionId: session, data: encodeTerminalInput(data) }).catch((e) => !disposed && setError(String(e))); });
    const poll = async () => {
      try {
        const snapshot = await invoke<{ data: string; active: boolean }>("terminal_snapshot", { sessionId: session });
        if (disposed) return;
        const bytes = Uint8Array.from(atob(snapshot.data), (c) => c.charCodeAt(0));
        if (bytes.length < offset) { term.reset(); offset = 0; }
        if (bytes.length > offset) term.write(bytes.slice(offset));
        offset = bytes.length; setActive(snapshot.active);
        if (!snapshot.active) return;
      } catch (e) { if (disposed) return; setError(String(e)); }
      timer = window.setTimeout(poll, 250);
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); observer.disconnect(); input.dispose(); term.dispose(); terminal.current = null; };
  }, [session]);
  const connect = async () => {
    if (pending.current || active || hostBusy || preview) return;
    pending.current = true; setBusy(true); setError("");
    try {
      if (environment === "production" && !await confirm({ title: "连接生产主机", message: `${user}@${host}:${port}\n此连接进入生产环境，请确认目标。`, confirmLabel: "连接生产主机" })) return;
      const id = await invoke<string>("operations_ssh_connect", { target: { host: host.trim(), user: user.trim(), port: Number(port), identityFile: identityFile || null } });
      if (!mounted.current) { await invoke("terminal_kill", { sessionId: id }); return; }
      currentSession.current = id; setSession(id); setActive(true);
    } catch (e) { if (mounted.current) setError(String(e)); }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  };
  return <div className="ops-overlay"><div ref={panel} tabIndex={-1} className="ops-ssh theme-dialog-surface" role="dialog" aria-modal="true" aria-label="SSH 主机">
    <header>
      <ThemedIcon kind="ssh" size={21} classic={<Server size={21} />} /><strong>SSH 主机</strong>
      <Button variant="ghost" aria-label="关闭主机工具" title="关闭" disabled={busy || hostBusy} onClick={() => void close()}><X size={19} /></Button>
    </header>
    <div className="ops-ssh-layout"><HostProfiles target={{ host, user, port: Number(port), identityFile: identityFile || null }} disabled={active || busy} preview={preview} onSelect={(target) => { setHost(target.host); setUser(target.user); setPort(String(target.port)); setIdentityFile(target.identityFile || ""); }} onEnvironmentChange={setEnvironment} onDirtyChange={setDirty} onBusyChange={setHostBusy} /><main>
    <form onSubmit={(e) => { e.preventDefault(); void connect(); }}>
      <label>主机<Input autoComplete="off" required value={host} disabled={locked} onChange={(e) => setHost(e.target.value)} placeholder="主机名或 IP" /></label>
      <label>用户<Input autoComplete="off" required value={user} disabled={locked} onChange={(e) => setUser(e.target.value)} /></label>
      <label>端口<Input type="number" min={1} max={65535} required value={port} disabled={locked} onChange={(e) => setPort(e.target.value)} /></label>
      <Button variant="primary" type="submit" disabled={preview || locked}>{busy ? "正在连接…" : "连接"}</Button>
    </form>
    <div className="ops-ssh-tools"><span title={identityFile}>{identityFile || "系统默认密钥 / SSH Agent"}</span><Button title="选择私钥文件" aria-label="选择私钥文件" disabled={preview || locked} onClick={() => void open({ multiple: false, directory: false }).then((file) => { if (typeof file === "string") setIdentityFile(file); }).catch((e) => setError(String(e)))}><FolderOpen size={17} /></Button>{identityFile && <Button title="使用默认密钥" aria-label="使用默认密钥" disabled={locked} onClick={() => setIdentityFile("")}><X size={16} /></Button>}<Button disabled={!active} onClick={() => void disconnect().catch((e) => setError(String(e)))}><Unplug size={17} />断开</Button><Button title="发送 Ctrl+C" aria-label="发送 Ctrl+C" disabled={!active} onClick={() => void invoke("terminal_write", { sessionId: session, data: encodeTerminalInput("\x03") }).catch((e) => setError(String(e)))}><Square size={16} /></Button></div>
    {error && <p className="ops-error" role="alert">{error}</p>}
    <div className="ops-ssh-terminal" ref={container}>{!session && <p>{preview ? "设计预览不连接 SSH 主机" : "未连接"}</p>}</div>
    <footer>{session ? active ? "SSH 进程运行中" : "SSH 连接已结束" : "仅连接已加入 known_hosts 的主机"}</footer></main></div>{dialog}
  </div></div>;
}
