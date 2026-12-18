import { nativeMessage } from "@/nativeMessage";
import { t } from "../i18n";
import { isMacPlatform } from "@/platform/shortcuts";
import { Button, Input, Modal, Switch } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { QRCodeSVG } from "qrcode.react";
import { Check, Copy, ExternalLink, FolderPlus, SquareArrowOutUpRight, X } from "lucide-react";
import { useConfirmDialog } from "./ConfirmDialog";
import { EnvironmentPanel } from "./EnvironmentPanel";
import { DependencyHelp } from "./DependencyHelp";
import type { EnvironmentCheck } from "./dependencies";
import "./codexRemote.css";

const modes = { lan: t("同一局域网", "Local network"), public: t("公网 HTTPS", "Public HTTPS"), preview: t("本机预览", "Local preview") };
type Options = {
  mode: keyof typeof modes;
  port: number;
  origin: string;
  ip: string;
  cert: string;
  key: string;
  codex: string;
  frpc: string;
  frpcConfig: string;
};
type Certificate = Pick<Options, "cert" | "key"> & { name: string; fingerprint: string };
type Scope = { readOnly: boolean; projects: string[] };
type FileAccess = { library: boolean; folders: string[]; upload: boolean };
const noFiles: FileAccess = { library: false, folders: [], upload: false };
type PairCode = { url: string; code: string; expiresAt: number };
type Tunnel = {
  state: "starting" | "online" | "retrying" | "stopped";
  attempt: number;
  nextRetryAt?: number;
  error?: string;
};
type Service = {
  url: string;
  mode: "shared" | "local";
  background?: boolean;
  activeTasks?: number;
  frp?: Tunnel;
  projects: { name: string; cwd: string }[];
  devices: {
    id: string; name: string; readOnly: boolean; guest?: boolean; createdAt: number;
    projects?: string[]; workbuddy?: boolean; files?: FileAccess;
  }[];
  pair?: Scope & PairCode & { autoRenew?: boolean };
  guestSupported?: boolean;
  workspaceSupported?: boolean;
  workbuddySupported?: boolean;
  workbuddyReady?: boolean;
  filesSupported?: boolean;
  guestPair?: PairCode;
};
type Status = {
  running: boolean;
  stopping: boolean;
  error?: string;
  suggestedIp?: string;
  suggestedFrpc?: Pick<Options, "frpc" | "frpcConfig"> & { origin?: string };
  state?: Service;
  options?: Options;
  background?: { installed: boolean };
};
const defaultOptions: Options = {
  mode: "public", port: 47831, origin: "", ip: "", cert: "", key: "", codex: "", frpc: "", frpcConfig: "",
};
const storageKey = "codex-remote-settings-v1";
const guestTabKey = "codex-remote-guest-tab";
function readSettings(): { options: Options; ca?: Certificate } {
  try {
    const settings = JSON.parse(localStorage.getItem(storageKey) || "{}");
    return { options: settings.options ? { ...defaultOptions, ...settings.options } : defaultOptions, ca: settings.ca };
  } catch { return { options: defaultOptions }; }
}

type Acceleration = { installed: boolean; legacy: boolean; arch: string };

function LanAcceleration({ visible }: { visible: boolean }) {
  const [component, setComponent] = useState<Acceleration>();
  const [pending, setPending] = useState<"check" | "install" | null>(null);
  const [failure, setFailure] = useState("");
  const checking = useRef(false);

  async function check(install: boolean) {
    if (checking.current) return;
    checking.current = true;
    setPending(install ? "install" : "check");
    setFailure("");
    try {
      const next = await invoke<Acceleration>("codex_lan_acceleration", { install });
      if (!next || (install && !next.installed)) throw Error(t("直连组件暂不可用", "Direct connection unavailable"));
      setComponent(next);
    } catch (error) {
      setFailure(nativeMessage(error));
    } finally {
      checking.current = false;
      setPending(null);
    }
  }

  useEffect(() => {
    if (visible) void check(false);
  }, [visible]);

  if (!visible) return null;
  const installed = component?.installed;
  const action = pending === "install" ? t("正在安装…", "Installing…") : pending === "check" ? t("检测中…", "Checking…") :
    failure ? (component ? t("重试安装", "Retry installation") : t("重新检测", "Check again")) :
    component?.legacy ? t("复用已有组件", "Reuse existing component") : t("安装直连组件", "Install direct connection");
  return <section className="cr-acceleration" aria-label={t("局域网直连加速", "LAN acceleration")}>
    <div>
      <strong>{t("局域网直连加速", "LAN acceleration")}</strong>
      <p>{installed ? t("个人设备在同一网络下会尝试直连，无法直连时继续使用 HTTPS。", "Personal devices on the same network try direct connections and fall back to HTTPS.") :
        component?.legacy ? t("可复用旧版组件。同一网络下，个人设备可通过直连传输文件。", "Reuse the previous component to transfer files directly on the same network.") :
        t("可选。个人设备在同一网络下可直连，未安装时继续使用公网 HTTPS。", "Optional. Personal devices can connect directly on the same network. Public HTTPS works without it.")}</p>
    </div>
    <div role="status">
      {installed ? <span className="cr-ok">{t("已安装", "Installed")}</span> :
        <Button type="button" density="compact" disabled={!!pending || (!component && !failure)}
          onClick={() => void check(!!component)}>{action}</Button>}
    </div>
    {failure && <p role="alert" className="cr-error">{failure}{t("。公网 HTTPS 仍可使用。", ". Public HTTPS still works.")}</p>}
  </section>;
}

function RemoteChecks() {
  const [expanded, setExpanded] = useState(false);
  return <details className="cr-checks" onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>{t("环境检查与软件下载", "Environment checks and downloads")}</summary>
    {expanded && <EnvironmentPanel remoteOnly />}
  </details>;
}

function control<T = Status>(action: string, data: object = {}) {
  return invoke<T>("codex_remote_control", { request: { action, ...data } });
}

function remainingTime(ms: number) {
  const seconds = Math.ceil(ms / 1000);
  return Math.floor(seconds / 60) + t(" 分 ", " min ") + String(seconds % 60).padStart(2, "0") + t(" 秒", " sec");
}

function tunnelLabel(frp: Tunnel, now: number) {
  if (frp.state === "online") return t("公网隧道已连接", "Public tunnel connected");
  if (frp.state === "starting") return t("正在连接公网隧道", "Connecting public tunnel");
  if (frp.state === "stopped") return t("公网隧道已停止", "Public tunnel stopped");
  const seconds = Math.ceil(((frp.nextRetryAt ?? now) - now) / 1000);
  return t("公网隧道重连中", "Reconnecting public tunnel") + (seconds > 0 ? " · " + seconds + t(" 秒后重试", " sec until retry") : "");
}

function PhoneAddress({ url }: { url: string }) {
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 2800);
    return () => window.clearTimeout(timer);
  }, [notice]);
  // The QR fragment grants access. Copy and open only the public origin.
  const origin = new URL(url).origin;
  const copied = notice === t("已复制网址", "URL copied");
  return <div className="cr-address">
    <code>{origin}</code>
    <div>
      <Button type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(origin); setNotice(t("已复制网址", "URL copied")); }
        catch { setNotice(t("请选中网址并手动复制", "Select and copy the URL manually")); }
      }}>
        {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? notice : t("复制网址", "Copy URL")}
      </Button>
      <Button type="button" onClick={() => void openUrl(origin).catch(() => setNotice(t("请复制网址后用浏览器打开", "Copy the URL and open it in your browser")))}>
        <ExternalLink size={14} /> {t("打开网页", "Open page")}
      </Button>
    </div>
    <span role="status" className={copied ? "sr-only" : "cr-error"}>{notice}</span>
  </div>;
}

// Never substitute a personal pairing code when the guest code is absent.
function GuestPairing({ url, pair, busy, now, size, change }: {
  url: string; pair?: PairCode; busy: boolean; now: number; size?: number;
  change: (action: "guestPair" | "cancelGuestPair") => void;
}) {
  return <>
    <div className={"cr-access" + (pair && size ? " cr-with-qr" : "")}>
      {pair && size && <QRCodeSVG title={t("游客配对二维码", "Guest pairing QR code")} value={pair.url}
        size={size} marginSize={4} role="img" />}
      <div className="cr-instructions">
        <strong>{pair && size ? t("请游客扫码配对", "Ask the guest to scan to pair") : t("游客配对", "Guest pairing")}</strong>
        <p>{t("游客只能新建和续聊自己在此浏览器中的文字对话，无法查看项目或他人的对话。", "Guests can only start and continue their own text chats in this browser. Projects and other conversations stay private.")}</p>
        {pair && <>
          <PhoneAddress url={url} />
          <div className="cr-code"><span>{t("游客配对码", "Guest code")}</span><code>{pair.code}</code></div>
          <div className="cr-grant">
            <time dateTime={new Date(pair.expiresAt).toISOString()} role="timer">
              {remainingTime(pair.expiresAt - now)} {t("后到期", " until expiry")}
            </time>
          </div>
        </>}
        <p>{t("同一码可在 1 小时内配对多台设备。游客使用本机的 Codex 额度。", "Pair multiple devices within one hour. Guests use this computer’s Codex quota.")}</p>
      </div>
    </div>
    <div className="cr-guest-actions">
      <Button variant={pair ? "secondary" : "primary"} disabled={busy} onClick={() => change("guestPair")}>
        {pair ? t("更换游客码", "Replace guest code") : t("生成游客码", "Generate guest code")}
      </Button>
      {pair && <Button variant="danger" disabled={busy}
        onClick={() => change("cancelGuestPair")}>{t("停用游客码", "Disable guest code")}</Button>}
      {pair && <p>{t("更换或停用后，已配对的游客仍可访问。", "Paired guests keep access after replacement or deactivation.")}</p>}
    </div>
  </>;
}

function FilePermissions({ device, busy, save }: {
  device: Service["devices"][number]; busy: boolean; save: (grant: FileAccess) => Promise<void>;
}) {
  const [draft, setDraft] = useState<FileAccess>();
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");
  const locked = busy || picking;
  const current = device.files ?? noFiles;
  const enabled = !!(current.library || current.folders.length || current.upload);
  function dismiss() {
    if (!locked) setDraft(undefined);
  }
  async function choose(grant: FileAccess) {
    setError("");
    setPicking(true);
    try {
      const paths = await open({ title: t("选择要共享的文件夹", "Choose a folder to share"), directory: true, multiple: true });
      if (!paths?.length) return;
      const folders = [...new Set([...grant.folders, ...paths])];
      if (folders.length > 8) return setError(t("每台设备最多共享 8 个文件夹，请重新选择。", "Choose up to eight folders per device."));
      setDraft({ ...grant, folders });
    } catch (e) { setError(nativeMessage(e)); }
    finally { setPicking(false); }
  }
  async function apply(grant: FileAccess) {
    if (locked) return;
    setError("");
    try {
      await save({ ...grant, upload: grant.upload && !device.readOnly });
      setDraft(undefined);
    } catch (e) { setError(nativeMessage(e)); }
  }
  return <>
    <Button disabled={busy} onClick={() => { setError(""); setDraft(current); }}>
      {enabled ? t("管理文件访问", "Manage file access") : t("开启文件访问", "Enable file access")}
    </Button>
    {draft && <Modal className="cr-files" aria-label={t("文件访问", "File access")} dismiss={dismiss}>
      <header>
        <strong>{t("文件访问 ·", "File access ·")} {device.name}</strong>
        <p>{new Date(device.createdAt).toLocaleString(t("zh-CN", "en-US"))} {t("配对", "· Paired")}</p>
        <p>{t("这台设备可从外网浏览和下载授权范围内的文件。请只共享可信内容。", "This device can browse and download shared files over the internet. Share trusted content only.")}</p>
      </header>
      <div>
        <Switch label={t("文件库", "Library")} checked={draft.library} disabled={locked}
          onCheckedChange={library => setDraft({ ...draft, library })} />
        <p>{t("包含当前和今后收录的文件，排除标记为敏感的文件。", "Includes current and future library files except those marked sensitive.")}</p>
      </div>
      <div>
        <div className="cr-row">
          <b>{t("共享文件夹 ·", "Shared folders ·")} {draft.folders.length}/8</b>
          <Button density="compact" disabled={locked || draft.folders.length >= 8}
            onClick={() => void choose(draft)}><FolderPlus size={14} /> {t("添加文件夹", "Add folder")}</Button>
        </div>
        <p>{t("包含所选文件夹及其子文件夹，也包括未收录到文件库的文件。", "Includes all files in selected folders and subfolders, including files outside the library.")}</p>
        {draft.folders.map(path => <div key={path} className="cr-row cr-folder">
          <code>{path}</code>
          <Button variant="ghost" density="compact" disabled={locked} aria-label={t("移除 ", "Remove ") + path}
            onClick={() => setDraft({ ...draft, folders: draft.folders.filter(item => item !== path) })}>
            <X size={15} />
          </Button>
        </div>)}
      </div>
      <div>
        <Switch label={t("允许上传到收件夹", "Allow inbox uploads")} checked={!device.readOnly && draft.upload}
          disabled={locked || device.readOnly} onCheckedChange={upload => setDraft({ ...draft, upload })} />
        {device.readOnly ? <p>{t("只读设备无法上传。", "Read-only devices cannot upload.")}</p> :
          <p>{t("可浏览、下载并上传文件至", "Browse, download and upload to")} <code>{t("~/Downloads/DevLauncher 收件夹", "the ~/Downloads/DevLauncher inbox")}</code>{t("，不会覆盖已有文件。", " without overwriting files.")}</p>}
      </div>
      {error && <p className="cr-error" role="alert">{error}</p>}
      <footer>
        {enabled && <Button variant="danger" disabled={locked} onClick={() => void apply(noFiles)}>{t("关闭全部文件访问", "Disable all file access")}</Button>}
        <Button disabled={locked} onClick={dismiss}>{t("取消", "Cancel")}</Button>
        <Button variant="primary" disabled={locked || (!draft.library && !draft.folders.length && !draft.upload)}
          onClick={() => void apply(draft)}>{t("保存权限", "Save permissions")}</Button>
      </footer>
    </Modal>}
  </>;
}

export function CodexRemoteSettings({ standalone = false }: { standalone?: boolean }) {
  const [settings, setSettings] = useState(readSettings);
  const { options, ca } = settings;
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [requirements, setRequirements] = useState<EnvironmentCheck[]>([]);
  const [transition, setTransition] = useState<"enable" | "disable">();
  const [error, setError] = useState("");
  const [statusError, setStatusError] = useState("");
  const [scope, setScope] = useState<Scope>({ readOnly: true, projects: [] });
  const [restricted, setRestricted] = useState(false);
  const [guestTab, setGuestTab] = useState(() => {
    try { return localStorage.getItem(guestTabKey) === "1"; } catch { return false; }
  });
  const [now, setNow] = useState(Date.now);
  const { confirm, dialog } = useConfirmDialog();
  const sequence = useRef(0);
  const pairOptions = useRef<HTMLDetailsElement>(null);
  const running = status?.running;
  const state = status?.stopping || statusError ? undefined : status?.state;
  const background = status?.background;
  const independent = !!background && !!running;
  const effectiveOptions = running && status?.options ? status.options : options;
  const preview = !independent && effectiveOptions.mode === "preview";
  const tasks = state?.activeTasks ?? 0;
  const hasDevices = !!state?.devices.length;
  const cannotSwitch = !!tasks || hasDevices;
  const pair = state?.pair && state.pair.expiresAt > now ? state.pair : undefined;
  const guestPair = state?.guestPair && state.guestPair.expiresAt > now ? state.guestPair : undefined;
  const invalidGuestCode = guestPair && (guestPair.code === state?.pair?.code ||
    !/^[A-Z0-9]{12}$/.test(guestPair.code) ||
    guestPair.url !== new URL("/#pair=" + guestPair.code, state?.url).href);
  const devices = state?.devices.filter(device => (device.guest === true) === guestTab) ?? [];
  const qrSize = preview ? undefined : standalone ? 208 : 156;
  const preset = status?.suggestedFrpc;
  const presetSelected = preset && preset.frpc === options.frpc && preset.frpcConfig === options.frpcConfig &&
    (!preset.origin || options.origin === preset.origin) && options.port === defaultOptions.port;
  const selected = state?.projects.filter(p => scope.projects.includes(p.cwd)).map(p => p.cwd) ?? [];
  const generated = ca && ca.cert === options.cert && ca.key === options.key;
  const hasFrpc = !!(options.frpcConfig || options.frpc);
  const showBackground = background && (background.installed || independent || preset?.origin);
  const missing = options.mode === "public" && !options.origin.trim() ? t("请填写公网 HTTPS 地址", "Enter a public HTTPS URL") :
    options.mode === "lan" && !options.ip.trim() ? t("请填写本机局域网 IPv4 地址", "Enter this computer’s LAN IPv4 address") :
    options.mode === "lan" && !(options.cert.trim() && options.key.trim()) ? t("请生成或选取证书和私钥", "Generate or select a certificate and private key") : "";

  function change(patch: Partial<Options>) {
    if (patch.mode || patch.codex !== undefined) setRequirements([]);
    setSettings(current => ({ ...current, options: { ...current.options, ...patch } }));
  }

  function selectTab(guest: boolean) {
    setError("");
    setGuestTab(guest);
    try { localStorage.setItem(guestTabKey, guest ? "1" : "0"); } catch { /* session only */ }
  }

  useEffect(() => {
    // Opening the standalone window from guest settings must keep the personal QR hidden.
    const hidePersonal = (event: StorageEvent) => {
      if (event.key === guestTabKey && event.newValue === "1") setGuestTab(true);
    };
    window.addEventListener("storage", hidePersonal);
    return () => window.removeEventListener("storage", hidePersonal);
  }, []);

  useEffect(() => {
    let disposed = false;
    let timer: number;
    let initialized = false;
    async function refresh() {
      const seq = sequence.current;
      try {
        const result = await control("status");
        if (disposed || seq !== sequence.current) return;
        setStatusError("");
        setStatus(result);
        if (!initialized) {
          initialized = true;
          setSettings(current => {
            const next = result.running && result.options ? result.options : current.options;
            // Only guide a fresh install to LAN. Never override saved, running or dedicated FRP settings.
            const firstUse = next === defaultOptions && !result.running && !result.suggestedFrpc;
            return { ...current, options: { ...next, mode: firstUse ? "lan" : next.mode,
              origin: next.origin || result.suggestedFrpc?.origin || "", ip: next.ip || result.suggestedIp || "" } };
          });
        }
      } catch (e) {
        if (!disposed && seq === sequence.current) setStatusError(nativeMessage(e));
      } finally {
        if (!disposed) {
          setNow(Date.now());
          timer = window.setTimeout(refresh, 1000);
        }
      }
    }
    void refresh();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, []);

  async function perform(task: () => Promise<void>) {
    sequence.current++;
    setBusy(true);
    setError("");
    try { await task(); }
    finally { sequence.current++; setBusy(false); }
  }

  function run(task: () => Promise<void>) {
    return perform(task).catch(e => setError(nativeMessage(e)));
  }

  function save(next: typeof settings) {
    // Only connection options, filenames and the public certificate's fingerprint.
    // Device credentials, QR data and pairing codes never go to web storage.
    localStorage.setItem(storageKey, JSON.stringify(next));
  }

  async function start() {
    const trimmed = { ...options };
    for (const key of ["origin", "codex", "cert", "key", "frpc", "frpcConfig", "ip"] as const) {
      trimmed[key] = options[key].trim();
    }
    if (trimmed.mode === "public" && trimmed.frpc && !trimmed.frpcConfig) {
      throw Error(t("请指定独立 frpc 配置，或清空程序路径以使用外部转发", "Choose a dedicated frpc configuration or clear the executable path to use external forwarding"));
    }
    if (isMacPlatform()) {
      // Custom locations and inconclusive checks must fall through to the actual launcher.
      const checks = await invoke<EnvironmentCheck[]>("check_environment", { scope: "startup" }).catch(() => []);
      const needed = Array.isArray(checks) ? checks.filter(check =>
        (check.id === "node" || (check.id === "codex" && !trimmed.codex)) &&
        (check.state === "missing" || check.state === "outdated")) : [];
      setRequirements(needed);
      if (needed.length) return;
    }
    const next = await control("start", { options: trimmed });
    setStatus(next);
    setSettings({ ...settings, options: trimmed });
    setRestricted(false);
    setScope({ readOnly: true, projects: [] });
    save({ ...settings, options: trimmed });
  }

  async function configureBackground(enable: boolean) {
    if (!enable && !(await confirm({
      title: t("停用并关闭远程访问？", "Disable remote access?"), confirmLabel: t("确认关闭", "Confirm shutdown"),
      message: t("将关闭公网隧道，停用登录自启，并注销所有已配对设备。再次使用时需要重新配对。", "This will close the public tunnel, disable launch at login and revoke all paired devices. Pair again to reconnect."),
    }))) return;
    await run(async () => {
      setTransition(enable ? "enable" : "disable");
      try {
        const result = await control(enable ? "enableBackground" : "disableBackground");
        setStatus(result);
        setRestricted(false);
        setScope({ readOnly: true, projects: [] });
        setNow(Date.now());
      } finally { setTransition(undefined); }
    });
  }

  async function createPair() {
    if (!scope.readOnly && !(await confirm({
      title: t("允许手机操作 Codex？", "Allow phone control of Codex?"), tone: "primary", confirmLabel: t("生成控制配对码", "Generate control code"),
      message: t("有效期内，任何拿到此码的设备都可以发消息、停止任务和处理审批。限定项目只过滤列表与会话，文件和命令权限仍由本机 Codex 沙箱决定。", "Anyone with this code can send messages, stop tasks and handle approvals while it is valid. Project restrictions only filter lists and conversations. The local Codex sandbox controls file and command access."),
    }))) return;
    await run(async () => {
      if (restricted && !selected.length) throw Error(t("请选择需要授权的项目", "Select projects to authorize"));
      setStatus(await control("pair", { readOnly: scope.readOnly, projects: restricted ? selected : [] }));
      if (pairOptions.current) pairOptions.current.open = false;
      setNow(Date.now());
    });
  }

  async function setWorkBuddyAccess(device: Service["devices"][number]) {
    const enabled = !device.workbuddy;
    const paired = device.name + t("（", " (paired ") + new Date(device.createdAt).toLocaleString(t("zh-CN", "en-US")) + t(" 配对）", ")");
    const scope = device.readOnly
      ? t("这台设备只有查看权限。", "This device has read-only access.")
      : t("在 Mac 上登录 CodeBuddy 后，这台设备还能用文字续聊，消耗所登录账号的额度。", "Sign into CodeBuddy on your Mac to continue text chats on this device using that account’s quota.");
    if (!(await confirm({
      title: enabled ? t("允许访问 WorkBuddy？", "Allow WorkBuddy access?") : t("关闭 WorkBuddy 访问？", "Disable WorkBuddy access?"),
      message: enabled
        ? paired + t(" 能查看本机全部 WorkBuddy 会话，可能包含敏感信息。", " can view all local WorkBuddy conversations, which may contain sensitive information.") + scope
        : paired + t(" 将无法再访问 WorkBuddy。Codex 配对和权限保持不变。", " will lose WorkBuddy access. Codex pairing and permissions stay unchanged."),
      confirmLabel: enabled ? t("允许访问", "Allow access") : t("关闭访问", "Disable access"),
      tone: enabled ? "primary" : "danger",
    }))) return;
    await run(async () => setStatus(await control("workbuddy", { id: device.id, enabled })));
  }

  function pathInput(key: "cert" | "key" | "codex" | "frpc" | "frpcConfig", label: string, hint: string) {
    return <div className="cr-row">
      <label htmlFor={"cr-" + key}>{label}</label>
      <Input id={"cr-" + key} value={options[key]} placeholder={hint} spellCheck={false}
        onChange={e => change({ [key]: e.target.value })} />
      <Button type="button" onClick={() => void run(async () => {
        const path = await open({ title: label, directory: false, multiple: false });
        if (path) change({ [key]: path });
      })}>{t("选取", "Choose")}</Button>
    </div>;
  }

  const pairForm = state && (
    <fieldset className="cr-permissions" disabled={busy}>
      <div className="cr-tabs" role="group" aria-label={t("设备权限", "Permissions")}>
        <Button aria-pressed={scope.readOnly} onClick={() => setScope({ ...scope, readOnly: true })}>{t("只读", "Read only")}</Button>
        <Button aria-pressed={!scope.readOnly} onClick={() => setScope({ ...scope, readOnly: false })}>{t("可操作", "Control")}</Button>
      </div>
      <div className="cr-row">
        <label className="cr-check">
          <Input type="checkbox" checked={restricted} onChange={e => setRestricted(e.target.checked)} />
          {restricted ? t("仅限选中项目", "Selected projects only") : t("限制项目（默认全部）", "Restrict projects (default: all)")}
        </label>
        {restricted && <Button disabled={busy} onClick={() => void run(async () => setStatus(await control("refresh")))}>{t("刷新项目", "Refresh projects")}</Button>}
      </div>
      {restricted && <div className="cr-projects">
        {state.projects.length === 0 && <p>{t("暂未读取到项目", "No projects found")}</p>}
        {state.projects.map(({ name, cwd }) => <label key={cwd} className="cr-check" title={cwd}>
          <Input type="checkbox" checked={scope.projects.includes(cwd)} onChange={e => setScope({
            ...scope, projects: e.target.checked ? [...scope.projects, cwd] : scope.projects.filter(path => path !== cwd),
          })} />
          <span>{name}<small>{cwd}</small></span>
        </label>)}
      </div>}
      <Button variant="primary" disabled={busy || (restricted && !selected.length)}
        onClick={() => void createPair()}>{pair ? t("替换配对码", "Replace code") : t("生成配对码", "Generate code")}</Button>
    </fieldset>
  );

  return <>
    <section className="codex-remote" aria-label={t("Codex 远程访问", "Codex Remote")}>
      {!standalone && <Button className="cr-open-window" disabled={busy}
        onClick={() => void run(() => invoke<void>("show_codexremote_window"))}>
        <SquareArrowOutUpRight size={14} /> {t("在独立窗口打开", "Open in separate window")}
      </Button>}
      {isMacPlatform() && <RemoteChecks />}
      {showBackground && <section className="cr-background" aria-label={t("后台公网访问", "Background public access")}>
        <div className="cr-top">
          <div>
            <strong role="status" className={state?.frp?.state === "online" ? "cr-ok" : ""}>
              {transition === "enable" ? t("正在开启后台服务…", "Starting background service…") : transition === "disable" ? t("正在停用后台服务…", "Disabling background service…") :
                !independent ? t("后台公网访问", "Background public access") : !state ? t("正在连接后台服务", "Connecting to background service") :
                state.background ? t("后台服务运行中", "Background service running") : t("独立服务运行中", "Standalone service running")}
            </strong>
            <p>{background.installed
              ? t("登录 Mac 后自动启动，退出 DevLauncher 后继续运行。", "Starts at Mac login and keeps running when DevLauncher quits.")
              : independent ? t("正在管理已启动的独立服务。尚未开启登录自启。", "Managing the running standalone service. Launch at login is off.") :
              t("登录 Mac 后自动启动，使用本机专用 FRP 配置。退出 DevLauncher 后继续运行。", "Starts at Mac login with a dedicated local FRP configuration and keeps running when DevLauncher quits.")}</p>
            {!independent && preset?.origin && <code>{preset.origin}</code>}
          </div>
          <div className="cr-service-actions">
            {!background.installed && <Button variant="primary" disabled={busy || cannotSwitch}
              onClick={() => void configureBackground(true)}>{t("开启登录自启", "Enable at login")}</Button>}
            {independent && <Button variant="danger" disabled={busy || tasks > 0}
              onClick={() => void configureBackground(false)}>{t("停用并关闭", "Disable and stop")}</Button>}
          </div>
        </div>
        {state?.frp && <div className="cr-tunnel">
          <span className={state.frp.state === "online" ? "cr-ok" : ""}>FRP · {tunnelLabel(state.frp, now)}</span>
          <span>{tasks ? t("有任务正在执行或等待确认", "Tasks running or awaiting approval") : t("后台服务空闲", "Background service idle")}</span>
          {state.frp.error && <p className="cr-error">{state.frp.error}</p>}
        </div>}
        {tasks > 0 && <p>{t("请先处理待审批请求并等待任务结束，再切换或关闭服务。", "Handle pending approvals and wait for tasks to finish before switching or stopping the service.")}</p>}
        {!background.installed && hasDevices && <p>{t("开启登录自启前，请先让手机退出或在下方撤销设备授权。", "Sign out on your phone or revoke its access below before enabling launch at login.")}</p>}
        {independent && !state && !status.error && <p>{t("服务正在启动或恢复，连接成功后会自动显示配对设置。", "Starting or restoring the service. Pairing options will appear when connected.")}</p>}
      </section>}
      {!independent && (!status || running) && <div className="cr-top">
        <div>
          <strong role="status" className={state ? "cr-ok" : ""}>
            {!status ? t("正在读取服务状态", "Checking service status") :
              status.stopping ? t("正在关闭", "Stopping") : !state ? t("正在连接本机 Codex", "Connecting to local Codex") : t("本机服务已启动", "Local service running")}
          </strong>
          <p>{state
            ? modes[effectiveOptions.mode] + (effectiveOptions.mode === "public" && effectiveOptions.frpcConfig ? t(" · 已启动 frpc 进程", " · frpc started") : "")
            : t("服务随 DevLauncher 退出而关闭，手机断开不会自动停止任务。", "The service stops when DevLauncher quits. Disconnecting the phone does not stop tasks.")}</p>
        </div>
        {running && <Button variant="danger" disabled={busy || status.stopping}
          onClick={() => void run(async () => setStatus(await control("stop")))}>{t("关闭服务", "Stop service")}</Button>}
      </div>}
      {(error || statusError || status?.error) && <p className="cr-error" role="alert">{error || statusError || status?.error}</p>}

      {status && !running && <fieldset disabled={busy}>
        <div>
          <strong>{showBackground ? t("手动启动", "Manual start") : t("选择连接方式", "Choose connection method")}</strong>
          <p>{t("开启服务时会检查运行环境。请先登录 Codex，再用手机扫码配对。", "Startup checks your environment. Sign in to Codex before scanning the pairing code.")}</p>
        </div>
        <div className="cr-tabs" aria-label={t("连接方式", "Connection method")} role="group">
          {Object.entries(modes).map(([mode, label]) => <Button key={mode} aria-pressed={mode === options.mode}
            onClick={() => change({ mode: mode as Options["mode"] })}>{label}</Button>)}
        </div>
        {options.mode === "public" && <>
          <div className="cr-row">
            <label htmlFor="cr-origin">{t("公网入口", "Public URL")}</label>
            <Input id="cr-origin" value={options.origin} onChange={e => change({ origin: e.target.value })}
              placeholder="https://codex.example.com" spellCheck={false} />
          </div>
          <p>{hasFrpc ? t("将使用下方的 frpc 配置。", "Uses the frpc configuration below.") : t("已有外部转发时，只填 HTTPS 域名。", "With external forwarding, enter only the HTTPS domain.")}
            {t("将请求转发到", "Forward requests to")} <code>http://127.0.0.1:{options.port}</code>{t("，保留 Host 和 Origin。只使用可信的中转服务。", " and preserve Host and Origin. Use a trusted relay only.")}</p>
          {preset && <div className="cr-top">
            <p>{t("已找到本机 Codex 专用 FRP 配置", "Dedicated Codex FRP configuration found")}</p>
            <Button disabled={presetSelected} onClick={() => change({ port: defaultOptions.port, ...preset, origin: preset.origin || options.origin })}>
              {presetSelected ? t("已选用本机配置", "Local configuration selected") : t("使用本机配置", "Use local configuration")}
            </Button>
          </div>}
          <details open={!presetSelected && hasFrpc}>
            <summary>{t("高级 · 托管独立 frpc 进程", "Advanced · Managed frpc process")}{hasFrpc ? t("（已配置）", " (configured)") : t("（可选）", " (optional)")}</summary>
            {pathInput("frpcConfig", t("配置文件", "Configuration file"), t("选择专用的 frpc.toml 或 frpc.ini", "Choose a dedicated frpc.toml or frpc.ini"))}
            {pathInput("frpc", t("frpc 程序", "frpc executable"), t("自动从 PATH 查找", "Find in PATH"))}
            <p>{t("已在外部运行转发时，两项均留空。选定配置后，程序和该配置中的所有隧道将随服务启停。", "Leave both blank for external forwarding. Selecting a configuration starts and stops the executable and all configured tunnels with this service.")}</p>
          </details>
        </>}
        {options.mode === "lan" && <>
          <div className="cr-row">
            <label htmlFor="cr-ip">{t("本机 IPv4", "Local IPv4")}</label>
            <Input id="cr-ip" value={options.ip} placeholder="192.168.1.8" onChange={e => change({ ip: e.target.value })} />
            <Button disabled={!options.ip} onClick={() => void run(async () => {
              const next = await control<Certificate>("certificate", { ip: options.ip.trim() });
              const updated = { ca: next, options: { ...options, cert: next.cert, key: next.key } };
              setSettings(updated);
              save(updated);
            })}>{t("生成 30 天证书", "Generate 30-day certificate")}</Button>
          </div>
          <p>{t("手机和电脑连接同一局域网。生成证书后，在手机上安装并信任公钥证书。也可选取与此 IP 匹配的可信证书。", "Connect your phone and computer to the same LAN. Install and trust the generated public certificate on your phone or choose a trusted certificate matching this IP.")}</p>
          <details open={!generated && !!(options.cert || options.key)}>
            <summary>{generated ? t("已生成本机证书", "Local certificate generated") : t("已有 PEM 证书", "Existing PEM certificate")}</summary>
            {pathInput("cert", t("服务器证书", "Server certificate"), t("含服务器证书及所需证书链", "Include the certificate and required chain"))}
            {pathInput("key", t("服务器私钥", "Server private key"), t("私钥只保留在本机", "Keep the private key on this computer"))}
          </details>
        </>}
        {options.mode === "preview" && <p>{t("仅本机浏览器可用，适合先检查会话和授权。手机访问请选择局域网或公网。", "Use a local browser to check sessions and permissions. Choose LAN or public access for phones.")}</p>}
        <details open={!!options.codex || options.port !== defaultOptions.port}>
          <summary>{t("高级 · 服务端口与 Codex 程序", "Advanced · Port and Codex executable")}</summary>
          <div className="cr-row">
            <label htmlFor="cr-port">{t("服务端口", "Service port")}</label>
            <Input id="cr-port" type="number" min="1" max="65535" value={options.port || ""}
              onChange={e => change({ port: Number(e.target.value) })} />
          </div>
          {pathInput("codex", t("Codex 程序", "Codex executable"), t("自动查找桌面应用内置的 Codex", "Find Codex in the desktop app"))}
        </details>
        {requirements.length > 0 && <div className="cr-requirements" role="status">
          <strong>{t("启动前需要完成以下安装或升级", "Install or update these components first")}</strong>
          {requirements.map(item => <div key={item.id}>
            <span>{item.id === "node" ? "Node.js 22.13+" : "Codex"} · {item.detail}</span>
            <DependencyHelp id={item.id} />
          </div>)}
          {requirements.some(item => item.id === "codex") && <p>{t("已有 Codex CLI？可在上方高级设置中选择程序路径。", "Already have Codex CLI? Choose its path in Advanced above.")}</p>}
        </div>}
        <div className="cr-start">
          <p id="cr-start-hint">{missing || (requirements.length ? t("完成安装后，点击右侧按钮重新检查并启动。", "After installation, check again and start.") : t("退出 DevLauncher 时，手动开启的服务会关闭。", "Manual services stop when DevLauncher quits."))}</p>
          <Button variant="primary" disabled={!!missing || busy} aria-describedby="cr-start-hint"
            onClick={() => void run(start)}>{requirements.length ? t("重新检查并启动", "Check and start") : t("开启服务", "Start service")}</Button>
        </div>
      </fieldset>}

      {isMacPlatform() && <LanAcceleration visible={!!status && (independent || effectiveOptions.mode === "public")} />}
      {!independent && effectiveOptions.mode === "lan" && generated && <details open={!running}>
        <summary>{t("在手机上信任此局域网证书", "Trust this LAN certificate on your phone")}</summary>
        <p>{t("仅将", "Send only")} <code>{ca.name}</code> {t("通过可信渠道传到手机，核对下方 SHA-256 指纹。请勿传输服务器私钥。停止使用后请移除证书。", " to your phone via a trusted channel. Verify the SHA-256 fingerprint below. Never send the server private key. Remove the certificate after use.")}</p>
        <p>{t("Android 在系统设置中搜索“安装 CA 证书”。iPhone 安装描述文件后，在“设置 → 通用 → 关于本机 → 证书信任设置”中确认。", "On Android, search settings for “Install CA certificate”. On iPhone, install the profile and confirm under Settings → General → About → Certificate Trust Settings.")}</p>
        <code>{ca.fingerprint}</code>
        <Button onClick={() => void run(() => control<void>("showCertificates"))}>{t("打开公钥证书目录", "Show public certificate folder")}</Button>
      </details>}
      {state && <>
        <div className="cr-tabs cr-audience" role="group" aria-label={t("配对类型", "Pairing type")}>
          <Button aria-pressed={!guestTab} disabled={busy} onClick={() => selectTab(false)}>{t("我的设备", "My devices")}</Button>
          <Button aria-pressed={guestTab} disabled={busy} onClick={() => selectTab(true)}>{t("游客模式", "Guest mode")}</Button>
        </div>
        {guestTab ? (
          state.guestSupported !== true ? <div className="cr-instructions" role="status">
            <strong>{t("当前服务不支持游客模式", "This service does not support guests")}</strong>
            <p>{t("请更新远程服务。使用后台服务时，请在任务完成后停用，再从新版 DevLauncher 开启登录自启。停用会注销所有已配对设备。", "Update the remote service. For background access, wait for tasks to finish, disable the service and enable launch at login in the new DevLauncher. Disabling revokes all paired devices.")}</p>
          </div> : invalidGuestCode ? <p className="cr-error" role="alert">{t("游客码异常，已隐藏。请检查远程服务版本。", "Invalid guest code hidden. Check the service version.")}</p> :
          <GuestPairing url={state.url} pair={guestPair} busy={busy} now={now} size={qrSize}
            change={action => void run(async () => {
              setStatus(await control(action));
              setNow(Date.now());
            })} />
        ) : <>
          <div className={"cr-access" + (pair && qrSize ? " cr-with-qr" : "")}>
            {pair && qrSize && <QRCodeSVG title={t("手机配对二维码", "Phone pairing QR code")} value={pair.url}
              size={qrSize} marginSize={4} role="img" />}
            <div className="cr-instructions">
              {state.workspaceSupported && state.background !== undefined &&
                <Button type="button" disabled={busy} onClick={() => void run(() => invoke<void>("show_codexshared_window"))}>
                  {t("打开共享会话", "Open shared chat")}
                </Button>}
              <strong>{preview ? t("本机预览", "Local preview") : pair ? t("用手机扫码配对", "Scan with your phone") : t("手机访问网址", "Phone URL")}</strong>
              <PhoneAddress key={state.url} url={state.url} />
              {pair && <>
                <div className="cr-code">
                  <span>{preview ? t("输入配对码", "Enter pairing code") : t("手动配对码", "Manual pairing code")}</span>
                  <code>{pair.code}</code>
                </div>
                <div className="cr-grant">
                  <span>{pair.readOnly ? t("只读", "Read only") : t("可操作", "Control")} · {pair.projects?.length ? pair.projects.length + t(" 个项目", " projects") : t("全部项目", "All projects")}</span>
                  <time dateTime={new Date(pair.expiresAt).toISOString()} role="timer">
                    {remainingTime(pair.expiresAt - now)} {t("后", " until ")}{pair.autoRenew ? t("自动换码", "automatic renewal") : t("到期", "expiry")}
                  </time>
                </div>
                <p>{t("有效期内可多次配对。请勿转发二维码或配对码。", "Reuse while valid. Keep the QR and pairing codes private.")}</p>
              </>}
              {!pair && <p>{preview ? t("生成配对码后，在本机浏览器中输入。", "Generate a code and enter it in your local browser.") : t("已配对的手机可以直接访问。新设备请先在下方生成配对码。", "Paired phones can connect directly. Generate a code below for new devices.")}</p>}
            </div>
          </div>
          {pair ? <div className="cr-pair-actions">
            <details ref={pairOptions}>
              <summary>{t("更换配对码与权限", "Replace code and permissions")}</summary>
              <p>{t("替换后旧码失效，已配对设备的权限保持不变。", "The old code expires. Existing device permissions stay the same.")}</p>
              {pairForm}
            </details>
            <Button variant="danger" disabled={busy}
              onClick={() => void run(async () => setStatus(await control("cancelPair")))}>{t("停用配对码", "Disable code")}</Button>
          </div> : <div className="cr-pair-new">
            <strong>{t("配对新设备", "Pair new device")}</strong>
            {pairForm}
          </div>}
          {state.workbuddySupported ? <section className="cr-workbuddy" aria-label="WorkBuddy">
            <div className="cr-workbuddy-header">
              <strong>WorkBuddy</strong>
              <span className={state.workbuddyReady ? "cr-ok" : ""} role="status">
                {state.workbuddyReady ? t("已配置文字续聊", "Text replies enabled") : t("仅可查看", "View only")}
              </span>
              <div className="cr-row">
                <Button disabled={busy} onClick={() => void run(() => control<void>("workbuddyLogin"))}>
                  {state.workbuddyReady ? t("重新登录 CodeBuddy", "Sign in to CodeBuddy again") : t("登录 CodeBuddy", "Sign in to CodeBuddy")}
                </Button>
                <Button disabled={busy} onClick={() => void run(async () => setStatus(await control("refresh")))}>
                  {t("刷新状态", "Refresh status")}
                </Button>
              </div>
            </div>
            <p>{t("在下方为拥有全部项目权限的个人设备单独开启。只读设备可查看本机全部会话，可操作设备还可文字续聊。", "Enable separately below for personal devices with access to all projects. Read-only devices can see all local chats. Control devices can also reply by text.")}</p>
            <p>{state.workbuddyReady
              ? t("在电脑上重新打开会话即可看到手机消息。请避免两端同时发送。", "Reopen the conversation on your computer to see phone messages. Avoid sending from both devices at once.")
              : t("首次登录会在 Mac 上安装独立的 CodeBuddy CLI。请按终端提示完成登录，再点击「刷新状态」。", "First sign-in installs CodeBuddy CLI on your Mac. Follow the terminal prompts, then refresh status.")}</p>
          </section> : independent && state.workbuddySupported === undefined &&
            <p>{t("更新本机远程服务后可为个人设备开启 WorkBuddy。", "Update the local service to enable WorkBuddy for personal devices.")}</p>}
        </>}
        <div className="cr-devices">
          <strong>{guestTab ? t("已授权游客设备", "Authorized guests") : t("已授权设备", "Authorized devices")} · {devices.length}</strong>
          {!guestTab && state.filesSupported && <p>{t("文件互传需为「全部项目」的个人设备单独开启文件访问。上传到电脑还需选择「可操作」，并允许上传到收件夹。", "Enable file access individually for personal devices with all projects. Uploads also require control access and inbox uploads.")}</p>}
          <p>{state.background ? t("设备授权有效期为 7 天。后台服务自动恢复时保留授权，手动停用会注销所有设备。", "Access lasts seven days and survives automatic service recovery. Manually disabling revokes all devices.")
            : t("设备授权有效期为 7 天，重启服务后需重新配对。", "Access lasts seven days. Pair again after restarting the service.")}</p>
          {!devices.length && <p>{guestTab ? t("还没有游客配对。", "No paired guests.") : t("还没有已配对的设备。", "No paired devices.")}</p>}
          {devices.map(device => <div className="cr-top" key={device.id}>
            <div>
              <b>{device.name}</b> · {device.guest ? t("游客 · 仅自己的对话", "Guest · Own chats only") : <>
                {device.readOnly ? t("只读", "Read only") : t("可操作", "Control")} · {device.projects?.length ? device.projects.length + t(" 个项目", " projects") : t("全部项目", "All projects")}
              </>}
              <p>{new Date(device.createdAt).toLocaleString(t("zh-CN", "en-US"))} {t("配对", "· Paired")}</p>
              {state.filesSupported && !device.guest && !device.projects?.length && device.files &&
                <p className="cr-ok">{[
                  device.files.library && t("文件库", "Library"),
                  device.files.folders.length > 0 && device.files.folders.length + t(" 个共享文件夹", " shared folders"),
                  device.files.upload && !device.readOnly && t("收件夹可上传", "Inbox uploads allowed"),
                ].filter(Boolean).join(" · ")}</p>}
            </div>
            {state.workbuddySupported && !device.guest && device.projects?.length === 0 &&
              <Button disabled={busy} onClick={() => void setWorkBuddyAccess(device)}>
                {device.workbuddy ? t("关闭 WorkBuddy", "Disable WorkBuddy") : t("开启 WorkBuddy", "Enable WorkBuddy")}
              </Button>}
            {state.filesSupported && !device.guest && device.projects?.length === 0 &&
              <FilePermissions key={JSON.stringify([device.readOnly, device.files])} device={device} busy={busy}
                save={({ library, folders, upload }) => perform(async () => {
                  setStatus(await control("files", { id: device.id, library, folders, upload }));
                })} />}
            <Button variant="danger" disabled={busy} onClick={async () => {
              const consequence = device.guest
                ? t("该游客将无法再访问原有对话。", "This guest will lose access to existing conversations.") + (guestPair ? t("当前游客码也会停用。", "The current guest code will also be disabled.") : "")
                : t("需要重新配对才能访问。", "Pair again to regain access.") + (pair ? t("当前配对码也会停用。", "The current pairing code will also be disabled.") : "");
              if (await confirm({ title: t("撤销设备授权？", "Revoke device access?"), message: device.name + " · " + consequence, confirmLabel: t("撤销授权", "Revoke access") })) {
                void run(async () => setStatus(await control("revoke", { id: device.id })));
              }
            }}>{t("撤销", "Undo")}</Button>
          </div>)}
        </div>
        {!guestTab && <p className="cr-mode">{state.mode === "shared"
          ? t("已连接共享服务，可实时控制此实例托管的任务。", "Connected to the shared service. Control tasks hosted here in real time.")
          : state.workspaceSupported && state.background !== undefined
            ? t("在「共享会话」或手机发起任务，两端都能追加指令、停止和审批。原生 Codex 独占时仅支持排队。", "Start tasks from Shared chat or your phone. Both can add instructions, stop tasks and handle approvals. When native Codex has exclusive access, only queuing is available.")
            : t("独立服务可续聊历史会话。桌面任务可排队追加，手机发起的任务可实时控制。", "The standalone service can resume past chats. Queue instructions for desktop tasks and control phone tasks live.")}</p>}
      </>}
    </section>
    {dialog}
  </>;
}
