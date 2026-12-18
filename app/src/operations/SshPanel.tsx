import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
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
    if (active && !await confirm({ title: tr("断开 SSH 连接", "Disconnect SSH"), message: `${user}@${host}:${port}\n关闭将断开此 SSH 会话，远端后台服务不保证随之停止。`, confirmLabel: tr("断开并关闭", "Disconnect and close") })) return;
    if (dirty && !await confirm({ title: tr("放弃未保存的主机修改", "Discard host changes?"), message: tr("当前主机配置有未保存的修改。", "This host has unsaved changes."), confirmLabel: tr("放弃修改并关闭", "Discard and close") })) return;
    try { await disconnect(); onClose(); } catch (e) { setError(nativeMessage(e)); }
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
    const resize = () => { fit.fit(); void invoke("terminal_resize", { sessionId: session, cols: term.cols, rows: term.rows }).catch((e) => !disposed && setError(nativeMessage(e))); };
    const observer = new ResizeObserver(resize); observer.observe(container.current); resize(); term.focus();
    const input = term.onData((data) => { void invoke("terminal_write", { sessionId: session, data: encodeTerminalInput(data) }).catch((e) => !disposed && setError(nativeMessage(e))); });
    const poll = async () => {
      try {
        const snapshot = await invoke<{ data: string; active: boolean }>("terminal_snapshot", { sessionId: session });
        if (disposed) return;
        const bytes = Uint8Array.from(atob(snapshot.data), (c) => c.charCodeAt(0));
        if (bytes.length < offset) { term.reset(); offset = 0; }
        if (bytes.length > offset) term.write(bytes.slice(offset));
        offset = bytes.length; setActive(snapshot.active);
        if (!snapshot.active) return;
      } catch (e) { if (disposed) return; setError(nativeMessage(e)); }
      timer = window.setTimeout(poll, 250);
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); observer.disconnect(); input.dispose(); term.dispose(); terminal.current = null; };
  }, [session]);
  const connect = async () => {
    if (pending.current || active || hostBusy || preview) return;
    pending.current = true; setBusy(true); setError("");
    try {
      if (environment === "production" && !await confirm({ title: tr("连接生产主机", "Connect to production"), message: `${user}@${host}:${port}\n此连接进入生产环境，请确认目标。`, confirmLabel: tr("连接生产主机", "Connect to production") })) return;
      const id = await invoke<string>("operations_ssh_connect", { target: { host: host.trim(), user: user.trim(), port: Number(port), identityFile: identityFile || null } });
      if (!mounted.current) { await invoke("terminal_kill", { sessionId: id }); return; }
      currentSession.current = id; setSession(id); setActive(true);
    } catch (e) { if (mounted.current) setError(nativeMessage(e)); }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  };
  return <div className="ops-overlay"><div ref={panel} tabIndex={-1} className="ops-ssh theme-dialog-surface" role="dialog" aria-modal="true" aria-label={tr("SSH 主机", "SSH host")}>
    <header>
      <ThemedIcon kind="ssh" size={21} classic={<Server size={21} />} /><strong>{tr("SSH 主机", "SSH host")}</strong>
      <Button variant="ghost" aria-label={tr("关闭主机工具", "Close hosts")} title={tr("关闭", "Close")} disabled={busy || hostBusy} onClick={() => void close()}><X size={19} /></Button>
    </header>
    <div className="ops-ssh-layout"><HostProfiles target={{ host, user, port: Number(port), identityFile: identityFile || null }} disabled={active || busy} preview={preview} onSelect={(target) => { setHost(target.host); setUser(target.user); setPort(String(target.port)); setIdentityFile(target.identityFile || ""); }} onEnvironmentChange={setEnvironment} onDirtyChange={setDirty} onBusyChange={setHostBusy} /><main>
    <form onSubmit={(e) => { e.preventDefault(); void connect(); }}>
      <label>{tr("主机", "Host")}<Input autoComplete="off" required value={host} disabled={locked} onChange={(e) => setHost(e.target.value)} placeholder={tr("主机名或 IP", "Host or IP")} /></label>
      <label>{tr("用户", "User")}<Input autoComplete="off" required value={user} disabled={locked} onChange={(e) => setUser(e.target.value)} /></label>
      <label>{tr("端口", "Port")}<Input type="number" min={1} max={65535} required value={port} disabled={locked} onChange={(e) => setPort(e.target.value)} /></label>
      <Button variant="primary" type="submit" disabled={preview || locked}>{busy ? tr("正在连接…", "Connecting…") : tr("连接", "Connect")}</Button>
    </form>
    <div className="ops-ssh-tools"><span title={identityFile}>{identityFile || tr("系统默认密钥 / SSH Agent", "System key / SSH Agent")}</span><Button title={tr("选择私钥文件", "Choose private key")} aria-label={tr("选择私钥文件", "Choose private key")} disabled={preview || locked} onClick={() => void open({ multiple: false, directory: false }).then((file) => { if (typeof file === "string") setIdentityFile(file); }).catch((e) => setError(nativeMessage(e)))}><FolderOpen size={17} /></Button>{identityFile && <Button title={tr("使用默认密钥", "Use default key")} aria-label={tr("使用默认密钥", "Use default key")} disabled={locked} onClick={() => setIdentityFile("")}><X size={16} /></Button>}<Button disabled={!active} onClick={() => void disconnect().catch((e) => setError(nativeMessage(e)))}><Unplug size={17} />{tr("断开", "Disconnect")}</Button><Button title={tr("发送 Ctrl+C", "Send Ctrl+C")} aria-label={tr("发送 Ctrl+C", "Send Ctrl+C")} disabled={!active} onClick={() => void invoke("terminal_write", { sessionId: session, data: encodeTerminalInput("\x03") }).catch((e) => setError(nativeMessage(e)))}><Square size={16} /></Button></div>
    {error && <p className="ops-error" role="alert">{error}</p>}
    <div className="ops-ssh-terminal" ref={container}>{!session && <p>{preview ? tr("设计预览不连接 SSH 主机", "SSH disabled in preview") : tr("未连接", "Offline")}</p>}</div>
    <footer>{session ? active ? tr("SSH 进程运行中", "SSH running") : tr("SSH 连接已结束", "SSH disconnected") : tr("仅连接已加入 known_hosts 的主机", "Only hosts in known_hosts are allowed")}</footer></main></div>{dialog}
  </div></div>;
}
