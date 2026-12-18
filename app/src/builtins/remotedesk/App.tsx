import React, { useEffect, useState, useRef } from "react";
import { isMacPlatform } from "@/platform/shortcuts";
import { DependencyHelp } from "@/components/DependencyHelp";
import { Button, Input, Select, isSelectPopupTarget } from "@/components/ui/controls";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { Monitor } from "lucide-react";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { BrowserHost, ConnectTab, CopyButton, useBrowserHost } from "./BrowserHost";
import { MacWindowControls } from "@/components/MacWindowControls";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { animateListEnter, animatePanelEnter } from "@/motion/presets";
import { useGsapContext } from "@/motion/useGsapContext";
import { useReducedMotion } from "@/motion/useReducedMotion";
import {
  backendLabel,
  clientLabel,
  desktopLabel,
  hostAvailabilityMessage,
  normalizeProfile,
  visibleHostCredentials,
  type RdpCapabilities,
  type RdpHostInfo,
  type RdpHostStatus,
  type RdpLaunchResult,
  type RemoteDeskProfile,
} from "./rdpModel";
import "./remoteDesk.css";

type Tab = "rdp" | "host" | "connect";

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

// -----------------------------------------------
// Shared Styles
// -----------------------------------------------

const fieldLabelStyle: React.CSSProperties = {
  fontSize: 12,
  color: "var(--dl-muted)",
};

const cardStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  background: "var(--dl-panel)",
  border: "1px solid var(--dl-border)",
  borderRadius: 10,
  padding: "10px 12px",
};

// -----------------------------------------------
// RDP Profiles Tab
// -----------------------------------------------

function RdpProfiles({ rdpCaps }: { rdpCaps: RdpCapabilities | null }) {
  const profileListRef = useRef<HTMLDivElement>(null);
  const [profiles, setProfiles] = useState<RemoteDeskProfile[]>([]);
  const [editing, setEditing] = useState<RemoteDeskProfile | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [password, setPassword] = useState("");
  const [launching, setLaunching] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const reducedMotion = useReducedMotion();
  const { confirm: confirmAction, dialog: confirmDialog } = useConfirmDialog();

  useEffect(() => {
    invoke<RemoteDeskProfile[]>("load_remotedesk_profiles")
      .then(items => setProfiles(items.map(normalizeProfile)))
      .catch(() => {});
  }, []);

  function startNew() {
    setEditing({
      id: generateId(),
      name: "",
      host: "",
      port: 3389,
      username: "",
      client_mode: "auto",
      has_password: false,
    });
    setPassword("");
    setIsNew(true);
  }

  function startEdit(p: RemoteDeskProfile) {
    setEditing({ ...p });
    setPassword("");
    setIsNew(false);
  }

  async function handleSave() {
    if (!editing) return;
    let profile = { ...editing };

    if (password) {
      await invoke("save_remotedesk_password", { id: profile.id, password });
      profile = { ...profile, has_password: true };
    }

    const updated = isNew
      ? [...profiles, profile]
      : profiles.map(p => p.id === profile.id ? profile : p);

    await invoke("save_remotedesk_profiles", { profiles: updated });
    setProfiles(updated);
    setEditing(null);
  }

  async function handleDelete(id: string) {
    const p = profiles.find(x => x.id === id);
    const confirmed = await confirmAction({
      title: "删除远程桌面连接",
      message: `将删除“${p?.name || p?.host || "未命名"}”及其保存的连接密码。`,
      confirmLabel: "删除连接",
    });
    if (!confirmed) return;
    if (p?.has_password) {
      await invoke("delete_remotedesk_password", { id }).catch(() => {});
    }
    const updated = profiles.filter(x => x.id !== id);
    await invoke("save_remotedesk_profiles", { profiles: updated });
    setProfiles(updated);
  }

  async function handleLaunch(id: string) {
    setLaunching(id);
    setMsg("");
    try {
      const result = await invoke<RdpLaunchResult>("launch_rdp", { id });
      setMsg("已启动 " + clientLabel(result.client));
    } catch (e) {
      setMsg(String(e));
    }
    setLaunching(null);
  }

  useGsapContext(profileListRef, () => {
    if (!profileListRef.current) return;
    animateListEnter(Array.from(profileListRef.current.children), reducedMotion);
  }, [profiles.length, reducedMotion]);

  if (editing) {
    return (
      <div className="rd-stack">
        <div style={{ fontSize: 14, fontWeight: 600, color: "var(--dl-text)", marginBottom: 4 }}>
          {isNew ? "新建 RDP 连接" : "编辑连接"}
        </div>
        {(["name", "host", "username"] as const).map(field => (
          <div key={field} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <label htmlFor={`rdp-${field}`} style={fieldLabelStyle}>
              {field === "name" ? "连接名称" : field === "host" ? "主机地址" : "用户名"}
            </label>
            <Input
              id={`rdp-${field}`}
              value={editing[field]}
              onChange={e => setEditing({ ...editing, [field]: e.target.value })}
              style={{ width: "100%" }}
            />
          </div>
        ))}
        <div style={{ display: "flex", gap: 10 }}>
          <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
            <label htmlFor="rdp-port" style={fieldLabelStyle}>端口</label>
            <Input
              id="rdp-port"
              type="number"
              value={editing.port}
              onChange={e => setEditing({ ...editing, port: Number(e.target.value) })}
              style={{ width: "100%" }}
            />
          </div>
          <div style={{ flex: 2, minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
            <label htmlFor="rdp-password" style={fieldLabelStyle}>
              密码 {editing.has_password ? "(已存储，留空不修改)" : ""}
            </label>
            <Input
              id="rdp-password"
              type="password"
              value={password}
              placeholder={editing.has_password ? "留空不修改" : "可选"}
              onChange={e => setPassword(e.target.value)}
              style={{ width: "100%" }}
            />
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <label htmlFor="rdp-client" style={fieldLabelStyle}>连接客户端</label>
          <Select
            id="rdp-client"
            value={editing.client_mode}
            onValueChange={value => setEditing({
              ...editing,
              client_mode: value as RemoteDeskProfile["client_mode"],
            })}
            style={{ width: "100%" }}
          >
            <option value="auto">自动选择</option>
            <option value="system">系统 RDP</option>
            <option value="free_rdp">FreeRDP</option>
          </Select>
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
          <Button onClick={handleSave} variant="primary">保存</Button>
          <Button onClick={() => setEditing(null)}>取消</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="rd-stack">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ fontSize: 12, color: "var(--dl-muted)" }}>
          {profiles.length} 个 RDP 连接
        </span>
        <Button onClick={startNew} variant="primary">+ 新建</Button>
      </div>

      {rdpCaps && !rdpCaps.recommendedClient && (
        <div style={{ color: "var(--dl-warning)", fontSize: 12, lineHeight: 1.6 }}>
          未检测到 RDP 客户端。安装 FreeRDP 后即可从此处连接。 <DependencyHelp id="freerdp" />
        </div>
      )}

      {profiles.length === 0 && (
        <div style={{ textAlign: "center", color: "var(--dl-muted)", fontSize: 13, padding: "24px 0" }}>
          暂无 RDP 连接，点击「新建」添加
        </div>
      )}

      <div ref={profileListRef} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {profiles.map(p => (
        <div key={p.id} style={cardStyle}>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--dl-text)" }}>{p.name}</div>
            <div style={{ fontSize: 11, color: "var(--dl-muted)", marginTop: 2 }}>
              {p.username}@{p.host}:{p.port}
              <span style={{ marginLeft: 6, color: "var(--dl-muted)" }}>
                {clientLabel(p.client_mode)}
              </span>
              {p.has_password && <span style={{ marginLeft: 6, color: "var(--dl-success)" }}>🔑</span>}
            </div>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <Button
              onClick={() => handleLaunch(p.id)}
              disabled={launching === p.id}
              variant="primary" density="compact"
            >
              {launching === p.id ? "启动中…" : "连接"}
            </Button>
            <Button onClick={() => startEdit(p)} density="compact">编辑</Button>
            <Button onClick={() => handleDelete(p.id)} variant="danger" density="compact">删除</Button>
          </div>
        </div>
        ))}
      </div>

      {msg && (
        <div style={{ fontSize: 11, color: "var(--dl-muted)", textAlign: "center" }}>{msg}</div>
      )}
      {confirmDialog}
    </div>
  );
}

// -----------------------------------------------
// RDP host and saved connections
// -----------------------------------------------

function RdpTab({ active }: { active: boolean }) {
  const [rdpCaps, setRdpCaps] = useState<RdpCapabilities | null>(null);
  const [rdpStatus, setRdpStatus] = useState<RdpHostStatus>({
    running: false,
    backend: null,
    desktopSession: "unknown",
    address: null,
    port: null,
    tls: false,
    nla: false,
    errorCode: null,
    errorMessage: null,
  });
  const [rdpHostInfo, setRdpHostInfo] = useState<RdpHostInfo | null>(null);
  const [rdpStarting, setRdpStarting] = useState(false);
  const [rdpError, setRdpError] = useState("");
  useEffect(() => {
    if (!active || rdpStarting) return;
    let stale = false;
    const poll = () => {
      invoke<RdpHostStatus>("get_rdp_host_status").then(next => {
        if (stale) return;
        setRdpStatus(next);
        if (!next.running) setRdpHostInfo(null);
      }).catch(error => { if (!stale) setRdpError(String(error)); });
    };
    invoke<RdpCapabilities>("get_rdp_capabilities")
      .then(next => { if (!stale) setRdpCaps(next); })
      .catch(() => { if (!stale) setRdpCaps(null); });
    if (isMacPlatform()) return () => { stale = true; };
    poll();
    const timer = rdpStatus.running ? window.setInterval(poll, 3000) : undefined;
    return () => {
      stale = true;
      window.clearInterval(timer);
    };
  }, [active, rdpStarting, rdpStatus.running]);

  async function handleRdpStart() {
    setRdpStarting(true);
    setRdpError("");
    try {
      const info = await invoke<RdpHostInfo>("start_rdp_host");
      setRdpHostInfo(info);
      setRdpStatus(current => ({
        ...current,
        running: true,
        backend: info.backend,
        desktopSession: info.desktopSession,
        address: info.address,
        port: info.port,
        tls: info.tls,
        nla: info.nla,
        errorCode: null,
        errorMessage: null,
      }));
    } catch (error) {
      setRdpError(String(error));
    }
    setRdpStarting(false);
  }

  async function handleRdpStop() {
    setRdpStarting(true);
    setRdpError("");
    try {
      await invoke("stop_rdp_host");
      setRdpHostInfo(null);
      setRdpStatus(current => ({ ...current, running: false }));
    } catch (error) {
      setRdpError(String(error));
    }
    setRdpStarting(false);
  }

  const rdpCredentials = visibleHostCredentials(rdpStatus, rdpHostInfo);
  const capabilityMessage = hostAvailabilityMessage(rdpCaps?.hostErrorCode);
  const runtimeMessage = hostAvailabilityMessage(rdpStatus.errorCode)
    || rdpStatus.errorMessage
    || rdpError.split(":").slice(1).join(":").trim()
    || rdpError;

  return (
    <div className="rd-page">
      <RdpProfiles rdpCaps={rdpCaps} />
      {!isMacPlatform() && <section className="rd-stack rd-separated">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <div>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--dl-text)" }}>
              RDP 当前桌面
            </div>
            <div style={{ marginTop: 2, fontSize: 11, color: "var(--dl-muted)" }}>
              {desktopLabel(rdpStatus.desktopSession || rdpCaps?.desktopSession || "unknown")}
            </div>
          </div>
          <span style={{
            flexShrink: 0,
            padding: "2px 7px",
            borderRadius: 5,
            background: rdpStatus.running ? "rgba(74,222,128,0.14)" : "var(--dl-control-bg)",
            color: rdpStatus.running ? "var(--dl-success)" : "var(--dl-muted)",
            fontSize: 10,
          }}>
            {rdpStatus.running ? "运行中" : backendLabel(rdpCaps?.recommendedHost ?? null)}
          </span>
        </div>

        {!rdpStatus.running ? (
          <Button
            onClick={handleRdpStart}
            disabled={rdpStarting || !rdpCaps?.recommendedHost}
            variant="primary" density="large" style={{ width: "100%" }}
          >
            {rdpStarting ? "启动中…" : "开启 RDP 主机"}
          </Button>
        ) : (
          <Button onClick={handleRdpStop} disabled={rdpStarting} variant="danger" density="large" style={{ width: "100%" }}>
            停止 RDP 主机
          </Button>
        )}

        {!rdpStatus.running && capabilityMessage && (
          <div style={{ color: "var(--dl-warning)", fontSize: 11, lineHeight: 1.6 }}>{capabilityMessage}</div>
        )}
        {runtimeMessage && (
          <div style={{ color: "var(--dl-danger)", fontSize: 11, lineHeight: 1.6 }}>{runtimeMessage}</div>
        )}

        {rdpStatus.running && rdpStatus.address && rdpStatus.port && (
          <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
            <InfoRow label="RDP 地址" value={rdpStatus.address + ":" + rdpStatus.port} copy />
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <InfoRow label="主机后端" value={backendLabel(rdpStatus.backend)} />
              <InfoRow
                label="连接安全"
                value={(rdpStatus.tls ? "TLS" : "无 TLS") + " · " + (rdpStatus.nla ? "NLA" : "无 NLA")}
              />
            </div>
            {rdpCredentials && (
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <InfoRow label="临时用户名" value={rdpCredentials.username} copy />
                <InfoRow label="临时密码" value={rdpCredentials.password} copy />
              </div>
            )}
          </div>
        )}
      </section>}
    </div>
  );
}

function InfoRow({ label, value, copy }: { label: string; value: string; copy?: boolean }) {
  return (
    <div>
      <div className="rd-muted">{label}</div>
      <div className="rd-value">
        <code>{value}</code>
        {copy && <CopyButton value={value} label={"复制" + label} />}
      </div>
    </div>
  );
}

// Main App
// -----------------------------------------------

export function RemoteDeskApp() {
  const rootRef = useRef<HTMLDivElement>(null);
  const tabContentRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<Tab>("host");
  const [rdpVisited, setRdpVisited] = useState(false);
  const browser = useBrowserHost();
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    const win = getCurrentWindow();
    const unlisten = win.listen("tauri://window-close-requested", () => {
      win.hide();
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !isSelectPopupTarget(e.target)) win.hide();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      unlisten.then(f => f());
    };
  }, []);

  const tabs: { id: Tab; label: string }[] = [
    { id: "host", label: "共享本机" },
    { id: "connect", label: "连接电脑" },
    { id: "rdp", label: "RDP" },
  ];

  useGsapContext(rootRef, () => {
    if (!rootRef.current) return;
    animatePanelEnter(rootRef.current, reducedMotion);
  }, [reducedMotion]);

  useGsapContext(tabContentRef, () => {
    if (!tabContentRef.current) return;
    tabContentRef.current.scrollTop = 0;
    animateListEnter(tabContentRef.current.querySelectorAll(":scope > :not([hidden])"), reducedMotion);
  }, [tab, reducedMotion]);

  return (
    <div ref={rootRef} className="glass rd-window">
      <header className="rd-titlebar" data-tauri-drag-region>
        <h1 data-tauri-drag-region><ThemedIcon kind="remotedesk" size={17} classic={<Monitor size={17} aria-hidden />} />远程桌面</h1>
        {browser.host?.running && (
          <Button variant="ghost" density="compact" className="rd-running" onClick={() => setTab("host")}>
            <span aria-hidden />共享中 · {browser.host.connections} 台已连接
          </Button>
        )}
        <MacWindowControls
          onClose={() => getCurrentWindow().hide()}
          onMinimize={() => getCurrentWindow().minimize().catch(() => getCurrentWindow().hide())}
          closeTitle={browser.host?.running ? "隐藏窗口并继续共享" : "关闭远程桌面"}
          minimizeTitle="最小化远程桌面"
        />
      </header>
      <nav className="rd-tabs" aria-label="远程桌面">
        {tabs.map(t => (
          <Button
            key={t.id}
            onClick={() => {
              if (t.id === "rdp") setRdpVisited(true);
              setTab(t.id);
            }}
            variant="ghost"
            aria-pressed={tab === t.id}
          >
            {t.label}
          </Button>
        ))}
      </nav>
      <div ref={tabContentRef} className="motion-list motion-scroll-area rd-scroll">
        <div hidden={tab !== "host"}><BrowserHost {...browser} /></div>
        {tab === "connect" && <ConnectTab />}
        {rdpVisited && <div hidden={tab !== "rdp"}><RdpTab active={tab === "rdp"} /></div>}
      </div>
    </div>
  );
}
