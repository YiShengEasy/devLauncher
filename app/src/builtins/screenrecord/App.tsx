import { nativeMessage } from "@/nativeMessage";
import { t as trUi } from "../../i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Input } from "@/components/ui/controls";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Check, CircleDot, Copy, FolderOpen, Monitor, RefreshCw, Square, X } from "lucide-react";
import { hideMainWindowToTray } from "@/mainWindowControl";
import { openPermissionSettings } from "@/permissions/permissionHealth";
import { chooseDisplay, clock, displayLayout, type Display, type Recording } from "./model";
import "./screenrecord.css";

const label = { idle: trUi("录制屏幕", "Record screen"), starting: trUi("正在准备", "Preparing"), recording: trUi("正在录制", "Recording"), stopping: trUi("正在保存", "Saving"), saved: trUi("录制已保存", "Recording saved"), error: trUi("录制异常", "Recording error"), unsupported: trUi("当前平台暂不支持录屏", "Recording unsupported") };

export default function ScreenRecordApp() {
  const [displays, setDisplays] = useState<Display[]>([]);
  const [selected, select] = useState<string>();
  const [status, setStatus] = useState<Recording>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [copied, setCopied] = useState(false);
  const [hidePanel, setHidePanel] = useState(true);
  const serial = useRef(0);
  const active = status && ["starting", "recording", "stopping"].includes(status.phase);
  const target = chooseDisplay(displays, active ? status?.displayId ?? selected : selected);
  const layout = displayLayout(displays);

  const refresh = useCallback(async () => {
    try {
      const items = await invoke<Display[]>("screenrecord_displays");
      setDisplays(items);
      select(current => current ?? chooseDisplay(items, undefined)?.id);
      setProblem("");
    } catch (e) { setProblem(nativeMessage(e)); }
  }, []);
  const poll = useCallback(async () => {
    const n = ++serial.current;
    try {
      const next = await invoke<Recording>("screenrecord_status");
      if (n === serial.current) setStatus(next);
    } catch (e) { setProblem(nativeMessage(e)); }
  }, []);
  useEffect(() => {
    const onFocus = () => { void poll(); void refresh(); };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") void getCurrentWindow().hide();
    };
    const event = listen<Recording>("screenrecord-status", ({ payload }) => {
      ++serial.current;
      setStatus(payload);
    });
    window.addEventListener("focus", onFocus);
    window.addEventListener("keydown", onKey);
    onFocus();
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("keydown", onKey);
      void event.then(off => off());
    };
  }, [poll, refresh]);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(poll, 500);
    return () => window.clearInterval(timer);
  }, [active, poll]);

  const act = async () => {
    if (!status || busy || (!active && !target)) return;
    setProblem(""); setBusy(true); setCopied(false);
    try {
      if (active) await invoke("screenrecord_stop");
      else {
        await hideMainWindowToTray();
        if (hidePanel) await getCurrentWindow().hide();
        await invoke("screenrecord_start", { displayId: target!.id });
      }
      await poll();
    } catch (error) {
      setProblem(nativeMessage(error));
      await getCurrentWindow().show();
      await poll();
    } finally { setBusy(false); }
  };

  const unavailable = status?.phase === "unsupported";
  const reason = problem || status?.error || (!active && !target && status && !unavailable
    ? selected ? trUi("原显示器已断开，请重新选择。", "Display disconnected. Select another.") : trUi("未找到显示器，请刷新。", "No displays. Refresh to retry.") : "");
  return <main className="rec-window theme-window-surface">
    <header data-tauri-drag-region>
      <Button variant="ghost" density="compact" aria-label={trUi("隐藏录屏面板", "Hide controls")} onClick={() => getCurrentWindow().hide()}><X size={16}/></Button>
      <strong>{status ? label[status.phase] : trUi("正在读取显示器", "Loading displays")}</strong>
      <Button variant="ghost" density="compact" title={trUi("刷新显示器", "Refresh displays")} aria-label={trUi("刷新显示器", "Refresh displays")} disabled={busy || active} onClick={() => { void poll(); void refresh(); }}><RefreshCw size={15}/></Button>
    </header>
    {reason && <p role="alert">{reason} {/权限|允许 DevLauncher 录屏/.test(reason) &&
      <Button variant="ghost" density="compact" onClick={() => openPermissionSettings("screenRecording").catch(e => setProblem(nativeMessage(e)))}>{trUi("打开系统设置", "System Settings")}</Button>}
    </p>}
    <section className="rec-content">
      <div className="rec-diagram" aria-label={trUi("显示器布局", "Display layout")}>
        <div>{displays.map((d, i) => <Button variant="plain" key={d.id} aria-label={trUi("选择显示器 ", "Select display ") + (i + 1) + " " + d.name}
          disabled={busy || active} style={layout[i]} aria-pressed={d.id === target?.id}
          onClick={() => select(d.id)}>{d.primary && <i/>}{i + 1}</Button>)}</div>
      </div>
      <div className="rec-screens" aria-label={trUi("录制目标", "Target")}>
        {displays.map((d, i) => <Button variant="ghost" key={d.id} aria-pressed={d.id === target?.id}
          disabled={busy || active} onClick={() => select(d.id)}>
          <Monitor size={18}/><span>{i + 1} · {d.primary ? trUi("主屏", "Primary") : trUi("副屏", "Secondary")}</span>
          <span title={d.name}>{d.name}</span><small>{d.width} × {d.height}</small>
          <Check size={16} style={{ visibility: d.id === target?.id ? "visible" : "hidden" }}/>
        </Button>)}
      </div>
      {active ? <p className="rec-progress"><CircleDot size={18}/>{clock(status!.elapsedMs)}</p> :
        <label className="rec-option"><Input type="checkbox" checked={hidePanel} onChange={e => setHidePanel(e.target.checked)}/>{trUi("开始后隐藏控制面板", "Hide controls on start")}</label>}
      {status?.path && !active && <div className="rec-file">
        <Button variant="ghost" density="compact" title={status.path} onClick={() => revealItemInDir(status.path!).catch(e => setProblem(nativeMessage(e)))}>
          <FolderOpen size={16}/>{trUi("在访达中显示", "Show in Finder")}
        </Button>
        <Button variant="ghost" density="compact" onClick={() => invoke("set_clipboard_text", { text: status.path, suppressHistory: true }).then(() => setCopied(true)).catch(e => setProblem(nativeMessage(e)))}>
          <Copy size={15}/>{copied ? trUi("路径已复制", "Path copied") : trUi("复制路径", "Copy path")}
        </Button><small>{clock(status.elapsedMs)}</small>
      </div>}
    </section>
    <footer>
      <p>{trUi("无声视频保存到「影片 / DevLauncher」", "Silent video saved to Movies / DevLauncher")}<br/>{trUi("从菜单栏停止，或用绑定键返回面板", "Stop in menu bar or press shortcut to return")}</p>
      <Button variant="danger" density="large" className="rec-action" onClick={act} disabled={!status || busy || unavailable || status.phase === "stopping" || (!active && !target)}>
        {active ? <Square size={14} fill="currentColor"/> : <i/>}
        {active ? status?.phase === "stopping" ? trUi("正在保存…", "Saving…") : trUi("停止并保存", "Stop and save") : trUi("开始录制", "Start recording")}
      </Button>
    </footer>
  </main>;
}
