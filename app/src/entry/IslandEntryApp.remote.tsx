import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { MonitorSmartphone, Power, Settings2, Globe, X } from "lucide-react";
import { Button } from "@/components/ui/controls";
import { t } from "@/i18n";
import { nativeMessage } from "@/nativeMessage";
import { isMacPlatform } from "@/platform/shortcuts";

type Device = {
  name: string;
  desktop: boolean;
  readOnly: boolean;
  desktopUntil?: number | null;
  lastSeenAt?: number | null;
  desktopConnected?: boolean;
};
type Remote = {
  devices?: Device[];
  group?: {
    pending: boolean;
    online: boolean;
    members: { name: string; pending: boolean; online: boolean; favorite: boolean; openMarker?: string; resumeMarker?: string | null; localIndex?: number | null }[];
  };
  running: boolean;
  frp?: string | null;
  active: boolean;
  until?: number | null;
  configured: boolean;
  autoStart: boolean;
  trusted?: boolean;
  name?: string | null;
  minutes?: number | null;
};
type Action = "openTarget" | "start" | "stop" | "settings";
type State = { remote?: Remote; busy?: boolean; failure?: string };

export function watchRemote(render: (state: State) => void) {
  let disposed = false, expanded = false, reading = false, refreshAgain = false;
  let state: State = {};
  let timer: ReturnType<typeof setTimeout>;
  let feedback: ReturnType<typeof setTimeout>;
  const update = (patch: State) => {
    if (disposed) return;
    state = { ...state, ...patch };
    render(state);
  };
  function schedule() {
    clearTimeout(timer);
    if (disposed || document.hidden || state.busy || reading) return;
    const interval = expanded ? 4000 : state.remote?.active ? 10000 : 30000;
    const expiry = (state.remote?.until ?? 0) - Date.now();
    timer = setTimeout(refresh, expiry > 0 ? Math.min(interval, expiry + 100) : interval);
  }
  async function refresh() {
    clearTimeout(timer);
    if (disposed || document.hidden) return;
    if (reading || state.busy) {
      refreshAgain = true;
      return;
    }
    reading = true;
    refreshAgain = false;
    try {
      const remote = await invoke<Remote>("desktop_quick_control", { action: "status" });
      if (!state.busy && !refreshAgain) update({ remote });
    } catch {
      if (!state.busy && !refreshAgain) update({ remote: undefined });
    } finally {
      reading = false;
      if (refreshAgain && !state.busy) void refresh();
      else schedule();
    }
  }
  const unlisten = listen("desktop-quick-changed", refresh, { target: "island" }).catch(() => undefined);
  document.addEventListener("visibilitychange", refresh);
  void refresh();

  return {
    expand(open: boolean) {
      expanded = open;
      if (expanded) void refresh();
      else schedule();
    },
    async run(action: Action, marker?: string) {
      if (disposed || state.busy) return;
      clearTimeout(timer);
      clearTimeout(feedback);
      if (reading) refreshAgain = true;
      update({ busy: true, failure: undefined });
      try {
        const result = await invoke<Remote | null>("desktop_quick_control", marker ? { action, id: marker } : { action });
        if (result) update({ remote: result });
      } catch (error) {
        update({ failure: nativeMessage(error) || t("操作失败", "Action failed") });
        if (!disposed) feedback = setTimeout(() => update({ failure: undefined }), 4000);
        refreshAgain = true;
      } finally {
        update({ busy: false });
        if (refreshAgain) void refresh();
        else schedule();
      }
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      clearTimeout(feedback);
      document.removeEventListener("visibilitychange", refresh);
      void unlisten.then(stop => stop?.());
    },
  };
}

export function useIslandRemote(expanded: boolean, enabled = true) {
  const [state, setState] = useState<State>();
  const watcher = useRef<ReturnType<typeof watchRemote> | null>(null);
  useEffect(() => {
    if (!enabled || !isTauri() || !isMacPlatform()) return;
    const api = watchRemote(setState);
    watcher.current = api;
    return () => { watcher.current = null; api.dispose(); };
  }, [enabled]);
  useEffect(() => watcher.current?.expand(expanded), [expanded, enabled]);
  return enabled && state ? { ...state, run: (action: Action, marker?: string) => void watcher.current?.run(action, marker) } : undefined;
}

function remoteInfo(remote: Remote) {
  const gateway = !remote.running || remote.frp === "stopped" ? t("外网未启动", "Gateway offline")
    : remote.frp === "retrying" ? t("外网重连中", "Reconnecting")
    : remote.frp === "starting" ? t("外网连接中", "Connecting")
    : remote.frp === "online" ? t("外网在线", "Gateway online") : t("服务运行中", "Service running");
  const access = remote.trusted && remote.autoStart && remote.until
    ? t("随时连接至 ", "Anytime access until ") + new Date(remote.until).toLocaleString([], {month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"})
    : remote.active ? remote.until
    ? t("远控授权至 ", "Control until ") + new Date(remote.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : t("远控已开启", "Control enabled") : t("远控已关闭", "Control off");
  return [gateway, remote.name, access].filter(Boolean).join(" · ");
}

export function RemoteSignal({ remote }: State) {
  if (!remote?.active) return null;
  const title = remoteInfo(remote);
  return <span className="island-remote-signal" role="status" aria-label={title} title={title}>
    <MonitorSmartphone size={13} aria-hidden />
  </span>;
}

export function RemoteControl({ remote, busy, failure, run }: State & { run: (action: Action) => void }) {
  const grants = remote?.devices?.filter(d => d.desktop && (d.desktopUntil == null || d.desktopUntil > Date.now())).length ?? 0;
  const anytime = !!remote?.trusted && remote.autoStart;
  const action = remote?.active || anytime ? "stop" : remote?.configured && remote.running ? "start" : "settings";
  const detail = action === "stop" && grants > 1 ? t("停止全部远控并暂停自动开启", "Stop all desktop access and pause auto-start")
    : anytime ? t("暂停随时连接", "Pause anytime access")
    : action === "start" && remote?.trusted ? t("恢复随时连接至配对到期", "Resume anytime access until pairing expires")
    : action === "stop" ? remote?.autoStart
    ? t("停止远控并取消自动开启", "Stop control and disable auto-start") : t("停止远控", "Stop control")
    : action === "start" ? t(`开启外网远控 ${remote?.minutes ?? 15} 分钟`, `Enable remote control for ${remote?.minutes ?? 15} minutes`)
    : t("打开外网远控设置", "Open remote control settings");
  const label = action === "stop" && grants > 1 ? t(`已授权 ${grants} 台`, `${grants} allowed`)
    : anytime ? remote?.active ? t("随时连接", "Anytime") : t("等待恢复", "Pending")
    : action === "start" && remote?.trusted ? t("恢复远控", "Resume")
    : action === "stop" ? t("远控已开", "Remote on")
    : action === "start" ? t("开启远控", "Enable control") : t("远控设置", "Remote setup");
  const title = [failure, remote && remoteInfo(remote), detail].filter(Boolean).join("\n");
  const Icon = action === "settings" ? Settings2 : Power;
  return <Button variant="plain" className="island-remote" aria-label={detail} title={title}
    aria-pressed={action === "settings" ? undefined : action === "stop"}
    aria-busy={!!busy} disabled={busy} onClick={() => run(action)}>
    <span className="island-remote-icon" aria-hidden data-gateway={remote?.running ? remote.frp ?? "running" : "offline"}>
      <Icon size={13} />
    </span>
    {failure ? <span role="alert">{t("操作失败", "Failed")}</span> :
      busy ? t("处理中", "Working") : label}
  </Button>;
}

export function DeviceButton({ remote, open, toggle }: State & { open: boolean; toggle: () => void }) {
  const count = remote?.devices && remote.devices.length + (remote.group?.members.filter(d => d.localIndex == null).length ?? 0);
  const label = remote?.group ? t("我的设备", "My devices") : t("配对设备", "Paired devices");
  return <Button variant="plain" className="island-remote island-device-button"
    aria-expanded={open} title={label} aria-label={label} onClick={toggle}>
    <MonitorSmartphone size={14} aria-hidden />
    {count != null && <span>{count}</span>}
  </Button>;
}

function timestamp(ms: number) {
  return new Date(ms).toLocaleString(t("zh-CN", "en"), {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

export function DeviceShelf({ remote, manage, close, resume, openTarget, busy }: State & { openTarget?: (marker: string) => void; resume?: (marker: string) => void; manage: () => void; close: () => void }) {
  const devices = remote?.devices;
  const group = remote?.group;
  const title = group ? t("我的设备", "My devices") : t("配对设备", "Paired devices");
  const empty = !devices ? t("暂时无法读取设备", "Devices unavailable")
    : t("在设备管理中生成二维码，配对你的手机。", "Open device management to pair your phone with a QR code.");
  return <section className="ishelf island-devices" aria-label={title}>
    <div className="ishelf-bar">
      <strong>{title}</strong>
      <small>{group ? group.pending ? t("待批准", "Awaiting approval")
        : group.online ? t("设备组在线", "Group online") : t("设备组离线", "Group offline")
        : devices?.length ?? ""}</small>
      <Button variant="plain" onClick={manage}><Settings2 size={14} />{t("设备管理", "Manage devices")}</Button>
      <Button variant="plain" onClick={close} aria-label={t("关闭设备面板", "Close devices")}><X size={14} /></Button>
    </div>
    {devices?.length || group?.members.length ? <ul>
      {group?.members.map((member, index) => {
        const local = member.localIndex == null ? null : devices?.[member.localIndex];
        const granted = local?.desktop && (local.desktopUntil == null || local.desktopUntil > Date.now());
        return <li key={"member-" + index}
          data-access={granted && local?.desktopConnected ? "connected" : group.online && member.online && !member.pending ? "granted" : undefined}>
          <MonitorSmartphone size={17} aria-hidden />
          <strong title={member.name}>{member.favorite && "★ "}{member.name}</strong>
          <small>{granted ? local?.desktopConnected ? t("远控已连接", "Control connected") : t("远控已授权", "Control allowed")
            : local ? local.readOnly ? t("只读", "Read only") : t("已配对", "Paired") : t("设备组", "Group")}</small>
          <span>{member.pending ? t("待批准", "Pending") : !group.online ? t("未知", "Unknown")
            : member.online ? t("在线", "Online") : t("离线", "Offline")}</span>
          {openTarget && member.openMarker && group.online && member.online && !member.pending &&
            <Button variant="plain" density="compact" disabled={busy} onClick={() => openTarget(member.openMarker!)}>{t("连接", "Connect")}</Button>}
          {resume && member.resumeMarker && group.online && member.online && !member.pending && remote?.configured && !remote.active &&
            <Button variant="plain" density="compact" disabled={busy} onClick={() => resume(member.resumeMarker!)}>{t("恢复远控", "Resume control")}</Button>}
        </li>;
      })}
      {devices?.map((device, index) => {
        if (group?.members.some(member => member.localIndex === index)) return null;
        const granted = device.desktop && (device.desktopUntil == null || device.desktopUntil > Date.now());
        const connected = granted && device.desktopConnected;
        const browser = device.name === "浏览器" || device.name === "Browser";
        const Icon = browser ? Globe : MonitorSmartphone;
        const status = connected ? t("远控已连接", "Control connected")
          : granted ? t("远控已授权", "Control allowed")
          : device.readOnly ? t("只读", "Read only") : t("已配对", "Paired");
        return <li key={index} data-access={connected ? "connected" : granted ? "granted" : "paired"}>
          <Icon size={17} aria-hidden />
          <strong title={device.name}>{browser ? t("浏览器", "Browser") : device.name}</strong>
          <small>{device.lastSeenAt ? t("最近活动 ", "Last active ") + timestamp(device.lastSeenAt) : ""}</small>
          <span>{status}{granted && device.desktopUntil ? t(" 至 ", " until ") + timestamp(device.desktopUntil) : ""}</span>
        </li>;
      })}</ul> : <small className="island-devices-empty">{empty}</small>}
  </section>;
}
