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
import { Button, Input, Select } from "@/components/ui/controls";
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
        if (!stale) setPollError(String(e));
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
      setError(String(e));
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
      setNotice("已复制");
    } catch {
      setNotice("复制失败");
    }
  }

  return (
    <Button onClick={copy} aria-label={label} title={notice || label}
      density={primary ? "large" : "compact"} variant={primary ? "primary" : "ghost"}>
      {notice === "已复制" ? <Check size={15} /> : primary ? <Link2 size={16} /> : <Copy size={14} />}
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
      <summary><ChevronRight size={15} />自建 frp {frp && "· 运行中"}</summary>
      <form className="rd-stack" onSubmit={e => { e.preventDefault(); start(); }}>
        <p className="rd-warning">frp 使用明文 HTTP，仅适用于受信任的专用网络。使用下方地址和本机 PIN 连接。</p>
        <label>frpc 路径
          <Input value={path} onChange={e => setPath(e.target.value)} required disabled={disabled} />
        </label>
        <div className="rd-server">
          <label>服务器地址
            <Input value={server} onChange={e => setServer(e.target.value)}
              placeholder="IP 或域名" pattern="[a-zA-Z0-9.\-]+" required disabled={disabled} />
          </label>
          <label>frps 端口
            <Input type="number" value={port} onChange={e => setPort(e.target.value)}
              min={1} max={65535} required disabled={disabled} />
          </label>
          <label>映射端口
            <Input type="number" value={remote} onChange={e => setRemote(e.target.value)}
              min={1} max={65535} required disabled={disabled} />
          </label>
        </div>
        {frp ? <>
          {address && <div className="rd-value">
            <code>{address.origin}</code><CopyButton value={address.origin} label="复制 frp 地址" />
          </div>}
          <Button disabled={!!busy} onClick={() => change("stop_frp")}>停止 frp</Button>
        </> : (
          <Button disabled={disabled || !address || !path.trim()} type="submit">启动 frp</Button>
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
          <QRCodeSVG role="img" title="远程桌面连接二维码" value={link} marginSize={4} level="M" size={204} />
          <div className="rd-stack">
            <h2>手机扫码连接</h2>
            <p className="rd-muted">{isPublic ? "使用浏览器打开公网链接。" : "让手机和本机连接同一局域网。"}</p>
            {choices.length > 1 && <Select aria-label="分享地址" options={choices} value={origin} onValueChange={setSelected} />}
            <CopyButton key={origin} primary value={link} label="复制一键链接" />
            <p className="rd-muted">电脑浏览器打开链接即可控制本机。</p>
          </div>
        </div>
      ) : (
        <p className="rd-warning">未找到局域网地址。请连接 Wi-Fi 或切换网络后，停止并重新开启共享。</p>
      )}
      <section className="rd-manual rd-separated">
        {origin && <div>
          <h3>浏览器地址</h3>
          <div className="rd-value">
            <code>{origin}</code><CopyButton key={origin} value={origin} label="复制浏览器地址" />
          </div>
        </div>}
        {host.pin && <div>
          <h3>手动连接 PIN</h3>
          <div className="rd-value rd-pin">
            <code>{host.pin}</code><CopyButton value={host.pin} label="复制 PIN" />
          </div>
        </div>}
      </section>
      <p className="rd-muted">
        {isPublic ? "公网流量经 ngrok 转发。" : "局域网使用明文传输，仅限可信网络。"}
        持有二维码或链接的人可直接操作本机。关闭窗口后仍会共享，停止共享后链接失效。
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
        <h2>{host.connections ? "远程设备已连接" : "等待设备连接"}</h2>
        {showInvite && <Button className="rd-hide" variant="ghost" onClick={() => setShowInvite(false)}>隐藏连接信息</Button>}
        <Button variant="danger" disabled={!!busy} onClick={() => change("stop_remotedesk_host")}>
          <Square size={13} fill="currentColor" />{busy === "stop_remotedesk_host" ? "正在停止…" : "停止共享"}
        </Button>
      </div>
      {error && <p role="alert">{error} {error.startsWith("未找到 ngrok") && <DependencyHelp id="ngrok" />}</p>}
      {host.connections > 0 && !showInvite ? (
        <div className="rd-centered">
          <ThemedIcon kind="remotedesk" size={48} classic={<MonitorSmartphone size={48} strokeWidth={1.35} aria-hidden />} />
          <h2>{host.connections} 台设备正在控制本机</h2>
          <p className="rd-muted">关闭窗口后仍会共享。停止共享将断开所有设备，链接和 PIN 同时失效。</p>
          <Button onClick={() => setShowInvite(true)}><QrCode size={16} />显示连接信息</Button>
        </div>
      ) : (
        <Invitation key={tunnel} host={host} ngrok={tunnel} />
      )}
      <details className="rd-details rd-separated">
        <summary>
          <ChevronRight size={15} /><Globe size={15} />外网连接
          <span className="rd-muted">{ngrok?.running ? "ngrok 运行中" : frp ? "frp 运行中" : "ngrok / frp"}</span>
        </summary>
        <div className="rd-stack">
          <div className="rd-row">
            <div>
              <h3>ngrok HTTPS</h3>
              <p className="rd-muted">{tunnel ? "公网地址已加入分享地址列表。" : ngrok?.error ? "公网连接不可用。" : ngrok?.running ? "正在获取公网地址…" : "需已安装并配置 ngrok。开启后可从公网访问本机。"}</p>
            </div>
            <Button disabled={!!busy} onClick={() => ngrok?.running
              ? change("stop_ngrok") : change("start_ngrok", { localPort: host.port })}>
              {ngrok?.running ? "停止 ngrok" : "开启公网连接"}
            </Button>
          </div>
          {ngrok?.error && <p role="alert">{ngrok.error}</p>}
          <FrpSettings {...props} />
        </div>
      </details>
    </div>
  );
}

export function BrowserHost(props: BrowserState) {
  const { host, busy, error, change } = props;
  if (host?.running) return <ActiveShare {...props} host={host} />;
  return (
    <div className="rd-page">
      <div className="rd-centered">
        <div className="rd-devices" aria-hidden>
          <Smartphone size={36} strokeWidth={1.45} /><Wifi size={24} strokeWidth={1.7} /><Laptop size={56} strokeWidth={1.35} />
        </div>
        <h2>用手机或电脑控制本机</h2>
        <p className="rd-muted">手机扫码，或在另一台电脑的浏览器中打开链接。</p>
        <Button variant="primary" density="large" disabled={!!busy || !host}
          onClick={() => change("start_remotedesk_host")}>
          <QrCode size={17} />{busy ? "正在开启…" : "开启共享"}
        </Button>
        {error && <p role="alert">{error}</p>}
      </div>
      <section className="rd-safety rd-separated">
        <ShieldCheck size={18} aria-hidden />
        <div className="rd-stack">
          <h3>仅在可信网络中共享</h3>
          <p className="rd-muted">局域网使用明文传输。持有链接的人可以查看屏幕并操作鼠标、键盘。需要跨网连接时，开启共享后可配置 ngrok。</p>
          {/Mac/.test(navigator.platform) && <p className="rd-muted">首次使用请在系统设置的「隐私与安全性」中允许 DevLauncher 录制屏幕并使用辅助功能。</p>}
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
      setError("请输入有效的共享链接，或填写主机地址和端口。");
      return;
    }
    try {
      await openUrl(url.href);
      setInput("");
    } catch {
      setError("无法启动浏览器，请手动将链接粘贴到浏览器打开。");
    }
  }

  return (
    <form className="rd-page" onSubmit={e => { e.preventDefault(); void connect(); }}>
      <div className="rd-centered">
        <ThemedIcon kind="remotedesk" size={48} classic={<MonitorSmartphone size={48} strokeWidth={1.35} aria-hidden />} />
        <h2>连接另一台电脑</h2>
        <p className="rd-muted">在对方电脑上开启「共享本机」，将链接粘贴到下方。</p>
      </div>
      <label htmlFor="remote-host">共享链接或主机地址
        <Input id="remote-host" value={input} autoComplete="off" spellCheck={false}
          onChange={e => { setInput(e.target.value); setError(""); }}
          placeholder="示例 192.168.1.8:19090" required />
      </label>
      <p className="rd-muted">如果只填写地址，浏览器会提示你输入对方的 PIN。</p>
      <Button type="submit" variant="primary" density="large" disabled={!input.trim()}>
        <ExternalLink size={16} />在浏览器中连接
      </Button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
