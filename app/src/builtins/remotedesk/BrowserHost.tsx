import { useConfirmDialog } from "@/components/ConfirmDialog";
import { isMacPlatform } from "@/platform/shortcuts";
import { nativeMessage } from "@/nativeMessage";
import { t as trUi } from "../../i18n";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { DependencyHelp } from "@/components/DependencyHelp";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  Check, ChevronRight, Copy, ExternalLink, Globe, Laptop, Link2, MonitorSmartphone,
  QrCode, ShieldCheck, Smartphone, Square, Wifi,
} from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { Button, Input, Select, Switch } from "@/components/ui/controls";
import { shareAddresses, viewerUrl, type HostStatus } from "./browserModel";

interface NgrokStatus {
  running: boolean;
  public_addr: string | null;
  error: string | null;
}

export function useBrowserHost() {
  const [host, setHost] = useState<HostStatus | null>(null);
  const [ngrok, setNgrok] = useState<NgrokStatus | null>(null);
  const [frp, setFrp] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");

  // A response requested before a start/stop must never restore an old invitation.
  useEffect(() => {
    if (busy) return;
    let stale = false;
    let timer: number;
    async function poll() {
      try {
        const state = await invoke<HostStatus>("get_remotedesk_host_status");
        if (stale) return;
        setHost(state);
        if (state.running) {
          const [nextNgrok, nextFrp] = await Promise.all([
            invoke<NgrokStatus>("get_ngrok_status"),
            invoke<{ running: boolean }>("get_frp_status"),
          ]);
          if (stale) return;
          setNgrok(nextNgrok);
          setFrp(nextFrp.running);
        } else {
          setNgrok(null);
          setFrp(false);
        }
        setPollError("");
      } catch (e) {
        if (!stale) setPollError(nativeMessage(e));
      }
      if (!stale) timer = window.setTimeout(poll, 1500);
    }
    void poll();
    return () => { stale = true; window.clearTimeout(timer); };
  }, [busy]);

  async function change(command: string, args?: Record<string, unknown>) {
    setBusy(command);
    setError("");
    try {
      if (command === "start_remotedesk_host") {
        setHost(await invoke<HostStatus>(command, { port: null }));
      } else {
        await invoke(command, args);
        if (command === "stop_remotedesk_host") {
          setHost(null);
          setNgrok(null);
          setFrp(false);
        }
        if (command === "stop_ngrok") setNgrok(null);
        if (command === "stop_frp") setFrp(false);
      }
    } catch (e) {
      setError(nativeMessage(e));
    } finally {
      setBusy("");
    }
  }

  return { host, ngrok, frp, busy, change, error: error || pollError || host?.error };
}

type BrowserState = ReturnType<typeof useBrowserHost>;

export function CopyButton({ value, label, primary }: { value: string; label: string; primary?: boolean }) {
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 2200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  async function copy() {
    try {
      await invoke("set_clipboard_text", { text: value, suppressHistory: true });
      setNotice(trUi("已复制", "Copied"));
    } catch {
      setNotice(trUi("复制失败", "Copy failed"));
    }
  }

  return (
    <Button onClick={copy} aria-label={label} title={notice || label}
      density={primary ? "large" : "compact"} variant={primary ? "primary" : "ghost"}>
      {notice === trUi("已复制", "Copied") ? <Check size={15} /> : primary ? <Link2 size={16} /> : <Copy size={14} />}
      <span aria-live="polite">{notice || (primary && label)}</span>
    </Button>
  );
}

function FrpSettings({ host, frp, change, busy }: BrowserState) {
  const [path, setPath] = useState(() => localStorage.getItem("frpc_path") || (/Win/i.test(navigator.platform) ? "frpc.exe" : "frpc"));
  const [server, setServer] = useState(() => localStorage.getItem("frp_vps_ip") || "");
  const [port, setPort] = useState(() => localStorage.getItem("frp_vps_port") || "7000");
  const [remote, setRemote] = useState(() => localStorage.getItem("frp_remote_port") || "29090");
  const address = viewerUrl(`${server.trim()}:${remote}`);
  const disabled = !!busy || frp;

  function start() {
    localStorage.setItem("frpc_path", path.trim());
    localStorage.setItem("frp_vps_ip", server.trim());
    localStorage.setItem("frp_vps_port", port);
    localStorage.setItem("frp_remote_port", remote);
    void change("start_frp", {
      frpcPath: path.trim(), vpsIp: server.trim(), vpsServerPort: Number(port),
      remotePort: Number(remote), localPort: host?.port,
    });
  }

  return (
    <details className="rd-details">
      <summary><ChevronRight size={15} />{trUi("手动 FRP 端口映射", "Manual FRP port mapping")} {frp && trUi("· 运行中", "· Running")}</summary>
      <form className="rd-stack" onSubmit={e => { e.preventDefault(); start(); }}>
        <p className="rd-warning">{trUi("frp 使用明文 HTTP，仅适用于受信任的专用网络。使用下方地址和本机 PIN 连接。", "frp uses unencrypted HTTP. Use only on trusted private networks. Connect with the address below and this computer’s PIN.")}</p>
        <label>{trUi("frpc 路径", "frpc path")}
          <Input value={path} onChange={e => setPath(e.target.value)} required disabled={disabled} />
        </label>
        <div className="rd-server">
          <label>{trUi("服务器地址", "Server address")}
            <Input value={server} onChange={e => setServer(e.target.value)}
              placeholder={trUi("IP 或域名", "IP or domain")} pattern="[a-zA-Z0-9.\-]+" required disabled={disabled} />
          </label>
          <label>{trUi("frps 端口", "frps port")}
            <Input type="number" value={port} onChange={e => setPort(e.target.value)}
              min={1} max={65535} required disabled={disabled} />
          </label>
          <label>{trUi("映射端口", "Mapped port")}
            <Input type="number" value={remote} onChange={e => setRemote(e.target.value)}
              min={1} max={65535} required disabled={disabled} />
          </label>
        </div>
        {frp ? <>
          {address && <div className="rd-value">
            <code>{address.origin}</code><CopyButton value={address.origin} label={trUi("复制 frp 地址", "Copy frp URL")} />
          </div>}
          <Button disabled={!!busy} onClick={() => change("stop_frp")}>{trUi("停止 frp", "Stop frp")}</Button>
        </> : (
          <Button disabled={disabled || !address || !path.trim()} type="submit">{trUi("启动 frp", "Start frp")}</Button>
        )}
      </form>
    </details>
  );
}

function Invitation({ host, ngrok }: { host: HostStatus; ngrok: string | null }) {
  const [selected, setSelected] = useState("");
  const choices = shareAddresses(host, ngrok);
  const origin = choices.find(item => item.value === selected)?.value ?? choices[0]?.value;
  const isPublic = origin?.startsWith("https:");
  const link = origin && host.token && `${origin}/#${host.token}`;

  return (
    <>
      {link ? (
        <div className="rd-invitation">
          <QRCodeSVG role="img" title={trUi("远程桌面连接二维码", "Remote desktop QR code")} value={link} marginSize={4} level="M" size={204} />
          <div className="rd-stack">
            <h2>{trUi("手机扫码连接", "Scan to connect")}</h2>
            <p className="rd-muted">{isPublic ? trUi("使用浏览器打开公网链接。", "Open the public URL in a browser.") : trUi("让手机和本机连接同一局域网。", "Connect your phone to the same local network.")}</p>
            {choices.length > 1 && <Select aria-label={trUi("分享地址", "Share URL")} options={choices} value={origin} onValueChange={setSelected} />}
            <CopyButton key={origin} primary value={link} label={trUi("复制一键链接", "Copy direct link")} />
            <p className="rd-muted">{trUi("电脑浏览器打开链接即可控制本机。", "Open this link in a desktop browser to control this computer.")}</p>
          </div>
        </div>
      ) : (
        <p className="rd-warning">{trUi("未找到局域网地址。请连接 Wi-Fi 或切换网络后，停止并重新开启共享。", "No LAN address. Connect to Wi-Fi or switch networks, then restart sharing.")}</p>
      )}
      <section className="rd-manual rd-separated">
        {origin && <div>
          <h3>{trUi("浏览器地址", "Browser URL")}</h3>
          <div className="rd-value">
            <code>{origin}</code><CopyButton key={origin} value={origin} label={trUi("复制浏览器地址", "Copy URL")} />
          </div>
        </div>}
        {host.pin && <div>
          <h3>{trUi("手动连接 PIN", "Manual PIN")}</h3>
          <div className="rd-value rd-pin">
            <code>{host.pin}</code><CopyButton value={host.pin} label={trUi("复制 PIN", "Copy PIN")} />
          </div>
        </div>}
      </section>
      <p className="rd-muted">
        {isPublic ? trUi("公网流量经 ngrok 转发。", "Public traffic is routed via ngrok.") : trUi("局域网使用明文传输，仅限可信网络。", "LAN traffic is unencrypted. Use trusted networks only.")}
        {trUi("持有二维码或链接的人可直接操作本机。关闭窗口后仍会共享，停止共享后链接失效。", "Anyone with this code or link can control this computer. Sharing continues after closing. Stop sharing to revoke access.")}
      </p>
    </>
  );
}

function ActiveShare(props: BrowserState & { host: HostStatus }) {
  const { host, ngrok, frp, busy, change, error } = props;
  const tunnel = ngrok?.running && !ngrok.error ? ngrok.public_addr : null;
  const [showInvite, setShowInvite] = useState(false);
  useEffect(() => { setShowInvite(false); }, [host.connections]);

  return (
    <div className="rd-page">
      <div className="rd-row">
        <h2>{host.connections ? trUi("远程设备已连接", "Device connected") : trUi("等待设备连接", "Waiting for device")}</h2>
        {showInvite && <Button className="rd-hide" variant="ghost" onClick={() => setShowInvite(false)}>{trUi("隐藏连接信息", "Hide connection details")}</Button>}
        <Button variant="danger" disabled={!!busy} onClick={() => change("stop_remotedesk_host")}>
          <Square size={13} fill="currentColor" />{busy === "stop_remotedesk_host" ? trUi("正在停止…", "Stopping…") : trUi("停止共享", "Stop sharing")}
        </Button>
      </div>
      {error && <p role="alert">{error} {error.startsWith(trUi("未找到 ngrok", "ngrok missing")) && <DependencyHelp id="ngrok" />}</p>}
      {host.connections > 0 && !showInvite ? (
        <div className="rd-centered">
          <ThemedIcon kind="remotedesk" size={48} classic={<MonitorSmartphone size={48} strokeWidth={1.35} aria-hidden />} />
          <h2>{host.connections} {trUi("台设备正在控制本机", " devices controlling this computer")}</h2>
          <p className="rd-muted">{trUi("关闭窗口后仍会共享。停止共享将断开所有设备，链接和 PIN 同时失效。", "Sharing continues after closing. Stop to disconnect all devices and invalidate the URL and PIN.")}</p>
          <Button onClick={() => setShowInvite(true)}><QrCode size={16} />{trUi("显示连接信息", "Show connection details")}</Button>
        </div>
      ) : (
        <Invitation key={tunnel} host={host} ngrok={tunnel} />
      )}
      <details className="rd-details rd-separated">
        <summary>
          <ChevronRight size={15} /><Globe size={15} />{trUi("高级隧道设置", "Advanced tunnels")}
          <span className="rd-muted">{ngrok?.running ? trUi("ngrok 运行中", "ngrok running") : frp ? trUi("frp 运行中", "frp running") : "ngrok / frp"}</span>
        </summary>
        <div className="rd-stack">
          <div className="rd-row">
            <div>
              <h3>ngrok HTTPS</h3>
              <p className="rd-muted">{tunnel ? trUi("公网地址已加入分享地址列表。", "Public URL added to share links.") : ngrok?.error ? trUi("公网连接不可用。", "Internet access unavailable.") : ngrok?.running ? trUi("正在获取公网地址…", "Getting public URL…") : trUi("需已安装并配置 ngrok。开启后可从公网访问本机。", "Requires configured ngrok. Enabling allows public access.")}</p>
            </div>
            <Button disabled={!!busy} onClick={() => ngrok?.running
              ? change("stop_ngrok") : change("start_ngrok", { localPort: host.port })}>
              {ngrok?.running ? trUi("停止 ngrok", "Stop ngrok") : trUi("开启公网连接", "Enable Internet access")}
            </Button>
          </div>
          {ngrok?.error && <p role="alert">{ngrok.error}</p>}
          <FrpSettings {...props} />
        </div>
      </details>
    </div>
  );
}

interface Gateway {
  origin: string | null;
  running: boolean;
  supported: boolean;
  durations: boolean;
  frp?: string;
  quick?: {
    configured: boolean;
    autoStart: boolean;
    canAutoStart: boolean;
    canTrust?: boolean;
    trusted?: boolean;
    multiGrant?: boolean;
    grants?: { id: string; trusted: boolean; autoStart: boolean }[];
    id?: string | null;
    minutes?: number | null;
  };
  devices: { id: string; name: string; desktop: boolean; connected?: boolean; until?: number }[];
}

function durationChoices() {
  return [
    { value: "15", label: trUi("15 分钟", "15 minutes") },
    { value: "60", label: trUi("1 小时", "1 hour") },
    { value: "240", label: trUi("4 小时", "4 hours") },
  ];
}

function QuickSettings({ gateway, quick, target, busy, save }: {
  gateway: Gateway;
  quick: NonNullable<Gateway["quick"]>;
  target?: string;
  busy: boolean;
  save: (device?: Gateway["devices"][number], minutes?: number, autoStart?: boolean) => void;
}) {
  // A shortcut has its own target and duration, independent of temporary grants.
  const [selection, select] = useState("");
  const [minutes, duration] = useState(String(quick.minutes ?? 15));
  const [autoStart, setAutoStart] = useState(quick.canAutoStart && quick.configured && quick.autoStart);
  const id = selection || quick.id || target;
  const phone = gateway.devices.find(d => d.id === id);
  const ttl = gateway.durations ? minutes : "15";
  const changed = quick.configured
    ? quick.id !== id || quick.minutes !== Number(ttl) || quick.autoStart !== autoStart
    : !!selection || ttl !== "15" || autoStart;
  const ready = gateway.running && gateway.supported && gateway.devices.length > 0;
  return <section className="rd-stack rd-separated rd-quick">
    <div className="rd-row">
      <h3>{trUi("灵动岛快捷远控", "Island remote control")}
        {changed && <span className="rd-muted"> · {trUi("未保存", "Unsaved")}</span>}
      </h3>
      {quick.configured && <Button density="compact" variant="ghost" disabled={busy}
        onClick={() => save()}>{trUi("移除快捷设备", "Remove shortcut")}</Button>}
    </div>
    {ready && <>
      <div className="rd-target">
        <Select aria-label={trUi("快捷设备", "Shortcut device")} value={phone?.id ?? ""} disabled={busy}
          options={gateway.devices.map(d => ({ value: d.id, label: d.name }))} onValueChange={select} />
        {gateway.durations && <Select aria-label={trUi("每次远控时长", "Duration per session")} value={ttl}
          options={durationChoices()} onValueChange={duration} disabled={busy} />}
      </div>
      <div className="rd-row">
        <Switch label={trUi("启动 DevLauncher 时自动开启", "Enable when DevLauncher starts")}
          checked={autoStart} disabled={busy || !quick.canAutoStart} onCheckedChange={setAutoStart} />
        <Button disabled={busy || !phone || (quick.configured && !changed)} onClick={() => phone && save(phone, Number(ttl), autoStart)}>
          {!quick.configured ? trUi("设置快捷设备", "Set shortcut") : changed ? trUi("保存", "Save") : trUi("已保存", "Saved")}
        </Button>
      </div>
    </>}
    <p className="rd-muted">{!quick.canAutoStart
      ? trUi("如需自动开启，请先在「配对与远程访问设置」中开启登录自启。", "To start automatically, enable launch at login in Pairing and remote access.")
      : trUi("仅限一台个人设备，每次最长 4 小时。手动停止远控会关闭自动开启，保留灵动岛快捷开关。",
        "One personal device, up to 4 hours per session. Stopping control disables automatic startup and keeps the Island shortcut.")}</p>
  </section>;
}

export function GatewayShare({ gateway }: { gateway: Gateway }) {
  const [busy, pending] = useState(false);
  const [error, fail] = useState("");
  const { confirm, dialog } = useConfirmDialog();
  const granted = gateway.devices.filter(d => d.desktop).sort((a, b) => Number(!!b.connected) - Number(!!a.connected));
  const active = granted[0];
  const quick = gateway.quick;
  const trusted = quick?.trusted ? gateway.devices.find(d => d.id === quick.id) : undefined;
  const phone = active ?? trusted ?? gateway.devices.find(d => d.id === quick?.id) ?? gateway.devices[0];
  const ready = gateway.running && gateway.supported && !!phone;
  const choices = durationChoices();
  const trustedDevices = quick?.multiGrant ? gateway.devices.filter(d => quick.grants?.some(g => g.trusted && g.id === d.id))
    : trusted ? [trusted] : [];

  async function saveQuick(device?: Gateway["devices"][number], minutes = 15, autoStart = false) {
    if (busy) return;
    pending(true);
    fail("");
    try {
      if (device && (!quick?.configured || device.id !== quick.id || minutes !== quick.minutes || autoStart)) {
        const time = choices.find(item => item.value === String(minutes))!.label;
        if (!await confirm({
          title: trUi(`将「${device.name}」设为快捷设备？`, `Set “${device.name}” as the shortcut device?`),
          message: (autoStart ? trUi("每次启动 DevLauncher 时会自动开启远控，也可以从灵动岛开启。",
            "Control will start with DevLauncher and can also be enabled from the Island.") :
            trUi("可从灵动岛一键开启远控。", "You can start control from the Island with one click.")) +
            trUi(`每次允许该设备查看屏幕并操作键鼠 ${time}。保存不会改变当前的远控状态。`,
              ` Each time, this device can view the screen and use the mouse and keyboard for ${time}. Saving leaves current access unchanged.`),
          confirmLabel: trUi("确认保存", "Save shortcut"), tone: "primary",
        })) return;
      }
      await invoke("desktop_quick_control", device ? { action: "configure", id: device.id, minutes, autoStart } : { action: "clear" });
      window.dispatchEvent(new Event("rd-refresh"));
    } catch (e) { fail(nativeMessage(e)); }
    finally { pending(false); }
  }
  async function stop(id?: string) {
    if (busy || !active) return;
    pending(true);
    fail("");
    try {
      if (id) await invoke("codex_remote_control", { request: { action: "desktop", id, enabled: false } });
      else await invoke("desktop_quick_control", { action: "stop" });
      window.dispatchEvent(new Event("rd-refresh"));
    } catch (e) { fail(nativeMessage(e)); }
    finally { pending(false); }
  }
  const setup = () => invoke("show_codexremote_window").catch(e => fail(nativeMessage(e)));
  return <section className="rd-stack rd-gateway">
    <div className="rd-row">
      <h2><MonitorSmartphone size={18} />{trUi("已配对设备", "Paired devices")}</h2>
      <Button variant="primary" onClick={setup}>{trUi("设备与权限", "Device access")}</Button>
    </div>
    <p className="rd-muted">{!gateway.running ? trUi("在「设备与权限」启动手机服务。", "Start the mobile service in Device access.") :
      !gateway.supported ? trUi("请在「设备与权限」更新后台。", "Update the service in Device access.") :
      trUi("在「设备与权限」扫码配对，管理桌面、文件和 Codex 权限。", "Pair by QR code and manage desktop, file and Codex permissions in Device access.")}</p>
    {quick?.multiGrant && granted.length > 1 && <div className="rd-row">
      <span>{trUi(`${granted.length} 台已授权 · 同时仅限一台控制`, `${granted.length} authorized · One controller at a time`)}</span>
      <Button variant="danger" disabled={busy} onClick={() => void stop()}>{trUi("停止全部远控", "Stop all control")}</Button>
    </div>}
    {granted.map(device => <div className="rd-row" key={device.id}>
      <strong className="rd-grant">{device.name}{granted.length > 1 && " · " + device.id.slice(0, 6)}
        {device.connected && trUi(" · 正在控制", " · In control")} · {device.until ? trUi("授权至 ", "Until ") +
        new Date(device.until).toLocaleString([], {month:"short", day:"numeric", hour:"2-digit", minute:"2-digit"}) : trUi("已授权", "Authorized")}</strong>
      <Button variant="danger" disabled={busy} onClick={() => void stop(device.id)}
        aria-label={trUi("停止远控", "Stop control") + " · " + device.name + " · " + device.id.slice(0, 6)}>{trUi("停止远控", "Stop control")}</Button>
    </div>)}
    {trustedDevices.map(device => {
      const enabled = quick?.multiGrant ? quick.grants?.find(g => g.id === device.id)?.autoStart : quick?.autoStart;
      return <div className="rd-row rd-trust" key={device.id}>
        <span><ShieldCheck size={15} aria-hidden />{device.name} · {enabled ? device.desktop
          ? trUi("随时连接已开启", "Anytime access on") : trUi("等待恢复", "Pending restoration")
          : trUi("随时连接已暂停", "Anytime access paused")}</span>
      </div>;
    })}
    {quick && !quick.trusted && (ready || quick.configured) && <details className="rd-details rd-separated">
      <summary><ChevronRight size={15} />{trUi("灵动岛快捷设置", "Island shortcut")}</summary>
      <QuickSettings
        key={JSON.stringify([quick.id, quick.minutes, quick.autoStart, quick.canAutoStart])}
        gateway={gateway} quick={quick} target={phone?.id} busy={busy} save={saveQuick} />
    </details>}
    {error && <p role="alert">{error}</p>}
    {dialog}
  </section>;
}

export function BrowserHost(props: BrowserState) {
  const [gateway, setGateway] = useState<Gateway>();
  useEffect(() => {
    if (!isMacPlatform()) return;
    let revision = 0, timer: number;
    async function refresh() {
      clearTimeout(timer);
      const id = ++revision;
      try {
        const result = await invoke<Gateway>("codex_remote_control", {request:{action:"status"}});
        if (id === revision) setGateway(result);
      } catch {
        if (id === revision) setGateway(undefined);
      }
      if (id === revision) timer = window.setTimeout(refresh, 5000);
    }
    void refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener("rd-refresh", refresh);
    return () => {
      revision++;
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("rd-refresh", refresh);
    };
  }, []);
  if (!gateway) return <StandaloneShare {...props} />;
  return <div className="rd-page">
    <GatewayShare key={gateway.origin} gateway={gateway} />
    {props.host?.running ? <StandaloneShare {...props} /> :
      <details className="rd-details rd-separated">
        <summary><ChevronRight size={15} />{trUi("高级选项 · 局域网、ngrok、手动映射", "Advanced · LAN, ngrok, manual mapping")}</summary>
        <StandaloneShare {...props} />
      </details>}
  </div>;
}

function StandaloneShare(props: BrowserState) {
  const { host, busy, error, change } = props;
  if (host?.running) return <ActiveShare {...props} host={host} />;
  return (
    <div className="rd-page">
      <div className="rd-centered">
        <div className="rd-devices" aria-hidden>
          <Smartphone size={36} strokeWidth={1.45} /><Wifi size={24} strokeWidth={1.7} /><Laptop size={56} strokeWidth={1.35} />
        </div>
        <h2>{trUi("用手机或电脑控制本机", "Control this computer remotely")}</h2>
        <p className="rd-muted">{trUi("手机扫码，或在另一台电脑的浏览器中打开链接。", "Scan with your phone or open the URL on another computer.")}</p>
        <Button variant="primary" density="large" disabled={!!busy || !host}
          onClick={() => change("start_remotedesk_host")}>
          <QrCode size={17} />{busy ? trUi("正在开启…", "Starting…") : trUi("开启共享", "Start sharing")}
        </Button>
        {error && <p role="alert">{error}</p>}
      </div>
      <section className="rd-safety rd-separated">
        <ShieldCheck size={18} aria-hidden />
        <div className="rd-stack">
          <h3>{trUi("仅在可信网络中共享", "Only share on trusted networks")}</h3>
          <p className="rd-muted">{trUi("局域网使用明文传输。持有链接的人可以查看屏幕并操作鼠标、键盘。", "LAN traffic is unencrypted. Anyone with the link can see your screen and control your mouse and keyboard.")}</p>
          {/Mac/.test(navigator.platform) && <p className="rd-muted">{trUi("首次使用请在系统设置的「隐私与安全性」中允许 DevLauncher 录制屏幕并使用辅助功能。", "Allow Screen Recording and Accessibility for DevLauncher in System Settings → Privacy & Security.")}</p>}
        </div>
      </section>
    </div>
  );
}

export function ConnectTab() {
  const [input, setInput] = useState("");
  const [error, setError] = useState("");

  async function connect() {
    const url = viewerUrl(input);
    if (!url) {
      setError(trUi("请输入有效的共享链接，或填写主机地址和端口。", "Enter a valid link or a host and port."));
      return;
    }
    try {
      await openUrl(url.href);
      setInput("");
    } catch {
      setError(trUi("无法启动浏览器，请手动将链接粘贴到浏览器打开。", "Could not launch browser. Open the URL manually."));
    }
  }

  return (
    <form className="rd-page" onSubmit={e => { e.preventDefault(); void connect(); }}>
      <div className="rd-centered">
        <ThemedIcon kind="remotedesk" size={48} classic={<MonitorSmartphone size={48} strokeWidth={1.35} aria-hidden />} />
        <h2>{trUi("连接另一台电脑", "Connect to another PC")}</h2>
        <p className="rd-muted">{trUi("在对方电脑上开启「共享本机」，将链接粘贴到下方。", "Enable sharing on the other computer and paste its URL below.")}</p>
      </div>
      <label htmlFor="remote-host">{trUi("共享链接或主机地址", "Share link or host")}
        <Input id="remote-host" value={input} autoComplete="off" spellCheck={false}
          onChange={e => { setInput(e.target.value); setError(""); }}
          placeholder={trUi("示例 192.168.1.8:19090", "e.g. 192.168.1.8:19090")} required />
      </label>
      <p className="rd-muted">{trUi("如果只填写地址，浏览器会提示你输入对方的 PIN。", "If you enter only an address, the browser will ask for the host PIN.")}</p>
      <Button type="submit" variant="primary" density="large" disabled={!input.trim()}>
        <ExternalLink size={16} />{trUi("在浏览器中连接", "Open in browser")}
      </Button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
