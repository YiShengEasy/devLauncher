import { nativeMessage } from "@/nativeMessage";
import { t } from "../i18n";
import { isMacPlatform, isWindowsPlatform } from "@/platform/shortcuts";
import { Button, Input, Modal, Select, Switch } from "@/components/ui/controls";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { QRCodeSVG } from "qrcode.react";
import { ChevronDown, Folder, Network, Radio, Plus, Clock, Shield, MessagesSquare, Monitor, QrCode, Settings2, Smartphone, Users, Check, Copy, ExternalLink, FolderPlus, SquareArrowOutUpRight, X } from "lucide-react";
import { useConfirmDialog } from "./ConfirmDialog";
import { EnvironmentPanel } from "./EnvironmentPanel";
import { DeviceDirectory, DeviceActivity, deviceIcon, officeRoster } from "../builtins/codexremote/DeviceDirectory";
import { ConnectGroup, routeRows, type Group } from "../builtins/codexremote/ConnectGroup";
import { hub } from "@/builtins/filehub/api";
import "./codexRemote.css";

const modes = { lan: t("同一局域网", "Local network"), public: t("公网 HTTPS", "Public HTTPS"), preview: t("本机预览", "Local preview") };
type Options = {
  native?: boolean; login?: boolean;
  mode: keyof typeof modes;
  port: number;
  origin: string;
  ip: string;
  cert: string;
  key: string;
  codex: string;
};
type Certificate = Pick<Options, "cert" | "key"> & { name: string; fingerprint: string; ip?: string; expiresAt?: number };
type Scope = { readOnly: boolean; projects: string[] };
type FileAccess = { library: boolean; folders: string[]; upload: boolean };
const deviceLabel = (device: { name: string; id: string }) => device.name + " · " + device.id.slice(0, 6);
const noFiles: FileAccess = { library: false, folders: [], upload: false };
type PairCode = { url: string; code: string; expiresAt: number };
type Service = {
  connect?: Group;
  connectInvite?: string;
  portalOrigin?: string;
  groupOffice?: boolean;
  desktopOnly?: boolean;
  groupPair?: Pick<PairCode, "code" | "expiresAt">;
  url: string;
  mode: "shared" | "local";
  background?: boolean;
  activeTasks?: number;
  projects: { name: string; cwd: string }[];
  devices: {
    id: string; name: string; readOnly: boolean; guest?: boolean; codex?: boolean; groupCodex?: boolean; createdAt: number;
    lastSeen?: number | null; desktopConnected?: boolean; desktopOnly?: boolean; groupBinding?: string; desktopTrusted?: boolean;
    projects?: string[]; desktop?: boolean; desktopUntil?: number | null; files?: FileAccess;
  }[];
  anytimePairSupported?: boolean;
  pair?: Scope & PairCode & { autoRenew?: boolean; anytime?: boolean };
  guestSupported?: boolean;
  workspaceSupported?: boolean;
  desktopSupported?: boolean;
  desktopDurations?: boolean;
  desktopPairingLifetime?: boolean;
  desktopMultiGrant?: boolean;
  trackpadSupported?: boolean;
  fileDropSupported?: boolean;
  dropReceipts?: boolean;
  filesSupported?: boolean;
  guestPair?: PairCode;
};
type Status = {
  remoteOrigin?: string | null;
  running: boolean;
  stopping: boolean;
  repairable?: boolean;
  error?: string;
  suggestedIp?: string;
  state?: Service;
  quick?: {
    id?: string | null; trusted: boolean; configured: boolean; autoStart: boolean; canTrust: boolean;
    multiGrant?: boolean; grants?: { id: string; trusted: boolean; autoStart: boolean; minutes?: number | null }[];
  };
  options?: Options;
  background?: { installed: boolean };
};
const defaultOptions: Options = {
  native: isMacPlatform(), login: false, mode: "lan", port: 47831, origin: "", ip: "", cert: "", key: "", codex: "",
};
const storageKey = "codex-remote-settings-v1";
const guestTabKey = "codex-remote-guest-tab";
function readSettings(): { options: Options; ca?: Certificate } {
  try {
    const settings = JSON.parse(localStorage.getItem(storageKey) || "{}");
    if (!settings.options) return { options: defaultOptions, ca: settings.ca };
    const options = { ...defaultOptions, native: false };
    for (const key of Object.keys(options) as (keyof Options)[]) {
      const value = settings.options[key];
      if (typeof value === typeof options[key]) Object.assign(options, { [key]: value });
    }
    if (isMacPlatform() || isWindowsPlatform()) {
      options.origin = "";
      options.login = false;
      if (options.mode === "public") options.mode = "lan";
    }
    const current = { options, ca: settings.ca };
    if (Object.keys(settings.options).some(key => !Object.hasOwn(options, key)) ||
        ((isMacPlatform() || isWindowsPlatform()) && (settings.options.origin || settings.options.mode === "public"))) {
      localStorage.setItem(storageKey, JSON.stringify(current));
    }
    return current;
  } catch { return { options: defaultOptions }; }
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
  if (seconds >= 3600) {
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor(seconds / 3600) % 24;
    const minutes = Math.floor(seconds / 60) % 60;
    return (days ? days + t(" 天 ", "d ") : "") + hours + t(" 小时 ", "h ") + minutes + t(" 分", "m");
  }
  return Math.floor(seconds / 60) + t(" 分 ", " min ") + String(seconds % 60).padStart(2, "0") + t(" 秒", " sec");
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
        <span className="cr-pair-kind"><Users size={15} />{t("游客访问", "Guest access")}</span>
        <strong>{pair && size ? t("请游客扫码配对", "Ask the guest to scan to pair") : t("游客配对", "Guest pairing")}</strong>
        <p>{t("游客只能新建和续聊自己在此浏览器中的文字对话，无法查看项目或他人的对话。", "Guests can only start and continue their own text chats in this browser. Projects and other conversations stay private.")}</p>
        {pair && <>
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
    {pair && <div className="cr-endpoints"><PhoneAddress url={url} /></div>}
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

function PermissionRow({ icon: Icon, label, detail, children }: {
  icon: typeof Monitor; label: string; detail: ReactNode; children?: ReactNode;
}) {
  return <div className="cr-permission" role="group" aria-label={label}>
    <div className="cr-permission-label">
      <span className="cr-permission-icon" data-kind={Icon === Monitor ? "desktop" : Icon === Folder ? "files" : Icon === Network ? "network" : "codex"}>
        <Icon size={18} aria-hidden />
      </span>
      <div><b>{label}</b><small>{detail}</small></div>
    </div>
    {children && <div className="cr-actions">{children}</div>}
  </div>;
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
        <strong>{t("文件访问", "File access")}</strong>
        <p>{deviceLabel(device)} · {t("配对于 ", "Paired ")}{new Date(device.createdAt).toLocaleString(t("zh-CN", "en-US"))}</p>
      </header>
      <div className="cr-file-options">
        <p>{t("此设备可从外网浏览和下载已授权的文件。请只共享可信内容。", "This device can browse and download shared files over the internet. Share trusted content only.")}</p>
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

export function CodexRemoteSettings({ windowControls }: { windowControls?: ReactNode }) {
  const standalone = !!windowControls;
  const [settings, setSettings] = useState(readSettings);
  const { options, ca } = settings;
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [transition, setTransition] = useState<"enable" | "disable">();
  const [error, setError] = useState("");
  const [statusError, setStatusError] = useState("");
  const [scope, setScope] = useState<Scope>({ readOnly: true, projects: [] });
  const [restricted, setRestricted] = useState(false);
  const [guestChoice, setGuestTab] = useState(() => {
    try { return localStorage.getItem(guestTabKey) === "1"; } catch { return false; }
  });
  const [desktopChoice, setDesktopChoice] = useState<Record<string, string>>({});
  const durationChoices = [
    { value: "15", label: t("15 分钟", "15 minutes") },
    { value: "60", label: t("1 小时", "1 hour") },
    { value: "240", label: t("4 小时", "4 hours") },
  ];
  const [now, setNow] = useState(Date.now);
  const { confirm, dialog } = useConfirmDialog();
  const sequence = useRef(0);
  const pairOptions = useRef<HTMLDetailsElement>(null);
  const running = status?.running;
  const state = status?.stopping || statusError ? undefined : status?.state;
  const background = status?.background;
  const cloudOrigin = status?.remoteOrigin || undefined;
  const desktopOnly = state?.desktopOnly ?? isWindowsPlatform();
  const independent = !!running && (!!background || !!state?.background);
  const effectiveOptions = running && status?.options ? status.options : options;
  const native = !independent && !!effectiveOptions.native;
  const [panel, showPanel] = useState<"settings" | "group" | "files" | "access" | "activity">();
  const [issuingDesktop, setIssuingDesktop] = useState(false);
  const [pairOpen, showPair] = useState<boolean>();
  const [expanded, expand] = useState<string>();
  useEffect(() => {
    if (!running) { showPanel(undefined); showPair(undefined); expand(undefined); }
  }, [running]);
  const group = cloudOrigin && !native && state?.background ? state.connect : undefined;
  const groupPage = !!group && panel === "group";
  const settingsPage = !!state && panel === "settings";
  const guestTab = !desktopOnly && !native && guestChoice && !panel;
  const managing = standalone && !!state && (!!panel || guestTab);
  const accessPage = panel === "access";
  const filesPage = panel === "files";
  const activityPage = panel === "activity";
  const preview = !independent && effectiveOptions.mode === "preview";
  const tasks = state?.activeTasks ?? 0;
  const hasDevices = !!state?.devices.length;
  const cannotSwitch = !!tasks || hasDevices;
  const portal = state?.portalOrigin === cloudOrigin ? cloudOrigin : undefined;
  const offline = independent && (!portal || desktopOnly);
  const expired = group?.expiresAt != null && group.expiresAt <= now;
  const setup = group && (!group.enabled || expired || group.locked);
  const computerAccess = !!(group?.enabled && group.online && !group.pending && !setup && group.routes);
  const computerCode = computerAccess && state?.groupPair && state.groupPair.expiresAt > now ? state.groupPair : undefined;
  const portalStatus = !cloudOrigin ? t("请配置自建服务器", "Configure your server") : setup ? t("请设置设备组", "Set up device group")
    : computerAccess ? t("设备组在线", "Group online")
    : group?.pending ? t("等待组主批准", "Awaiting approval")
    : t("正在连接云端", "Connecting to the cloud");
  const pair = !offline && state?.pair && state.pair.expiresAt > now ? state.pair : undefined;
  const guestPair = !offline && state?.guestPair && state.guestPair.expiresAt > now ? state.guestPair : undefined;
  const invalidGuestCode = guestPair && (guestPair.code === state?.pair?.code ||
    !/^[A-Z0-9]{12}$/.test(guestPair.code) ||
    guestPair.url !== new URL("/#pair=" + guestPair.code, portal ?? state?.url).href);
  const devices = state?.devices.filter(device => (device.guest === true) === guestTab).map(device => {
    if (!device.desktopOnly || !device.groupBinding) return device;
    const source = group?.devices?.find(d => device.groupBinding === group.id + "." + d.id);
    return { ...device, codex: device.groupCodex === true, name: source?.name || t("组内电脑", "Group computer") };
  }) ?? [];
  const split = standalone && !!state && !managing;
  const roster = officeRoster(devices, split ? group : undefined, now);
  const pairingVisible = (split && !roster.length) || (pairOpen ?? (!!pair?.anytime || !roster.length));
  const [selectedId, selectDevice] = useState<string>();
  const quick = desktopOnly ? undefined : status?.quick;
  const multiGrant = state?.desktopMultiGrant === true && quick?.multiGrant === true;
  const trustById = new Map((multiGrant ? quick?.grants ?? [] : quick?.id ? [quick] : [])
    .filter(g => g.trusted && g.id).map(g => [g.id, g.autoStart]));
  const anytimeIds = new Set(devices.filter(d => trustById.get(d.id) || (desktopOnly && d.desktopTrusted)).map(d => d.id));
  const visibleId = roster.find(d => d.id === selectedId)?.id ??
    roster.find(d => d.peer && selectedId === "peer:" + group?.id + ":" + d.peer.id)?.id ??
    devices.find(d => d.desktopConnected)?.id ??
    roster.find(d => computerAccess && d.peer?.online && group?.routes?.targets.includes(d.peer.id))?.id ??
    devices.find(d => quick?.trusted && quick.id === d.id)?.id ?? roster[0]?.id;
  const activePeer = !pairingVisible ? roster.find(d => d.id === visibleId)?.peer : undefined;
  useEffect(() => {
    if (split && !pairingVisible && visibleId !== selectedId) selectDevice(visibleId);
  }, [split, pairingVisible, visibleId, selectedId]);
  const trustedDevice = quick?.trusted ? state?.devices.find(d => d.id === quick.id) : undefined;
  const pendingMembers = group?.devices?.filter(d => d.pending && d.expiresAt > now).length ?? 0;
  const pendingRoutes = group ? routeRows(group, now).filter(({ incoming, session }) =>
    incoming ? !session.approved : session.approved && !session.redeemed).length : 0;
  const supportsTrust = state?.desktopPairingLifetime === true && state.background &&
    state.url.startsWith("https://") && quick?.canTrust;
  const controlling = state?.devices.find(device => device.desktopConnected) ?? state?.devices.find(device => device.desktop);
  const enabledCount = devices.filter(d => d.desktop || anytimeIds.has(d.id)).length;
  const qrSize = preview ? undefined : standalone ? 208 : 156;
  const selected = state?.projects.filter(p => scope.projects.includes(p.cwd)).map(p => p.cwd) ?? [];
  const generated = ca && ca.cert === options.cert && ca.key === options.key;
  const showBackground = !desktopOnly && background && (cloudOrigin || independent) && (!running || independent);
  // Never replace a custom certificate or a manually selected private key.
  const issuedIp = ca?.ip || ca?.name?.match(/^Codex LAN ([0-9.]+) /)?.[1];
  const needsRenewal = generated && (Boolean(issuedIp && issuedIp !== options.ip.trim()) ||
    (ca.expiresAt !== undefined && ca.expiresAt <= now));
  const createLanCertificate = native && options.mode === "lan" &&
    (needsRenewal || (!options.cert.trim() && !options.key.trim()));
  const missing = options.mode === "public" && !options.origin.trim() ? t("请填写公网 HTTPS 地址", "Enter a public HTTPS URL") :
    options.mode === "lan" && !options.ip.trim() ? t("请填写本机局域网 IPv4 地址", "Enter this computer’s LAN IPv4 address") :
    options.mode === "lan" && !native && needsRenewal ? t("请重新生成匹配当前 IP 的证书", "Generate a new certificate for this IP") :
    options.mode === "lan" && !createLanCertificate && !(options.cert.trim() && options.key.trim()) ? t("请生成或选取证书和私钥", "Generate or select a certificate and private key") : "";

  function change(patch: Partial<Options>) {
    setSettings(current => ({ ...current, options: { ...current.options, ...patch } }));
  }

  function selectTab(guest: boolean) {
    setError("");
    showPanel(undefined);
    setGuestTab(guest);
    if (guest) showPair(undefined);
    try { localStorage.setItem(guestTabKey, guest ? "1" : "0"); } catch { /* session only */ }
  }

  useEffect(() => {
    // Opening the standalone window from guest settings must keep the personal QR hidden.
    const hidePersonal = (event: StorageEvent) => {
      if (event.key === guestTabKey && event.newValue === "1") { setGuestTab(true); showPanel(undefined); }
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
            const next = current.options;
            return { ...current, options: { ...next, ip: next.ip || result.suggestedIp || "" } };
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
    for (const key of ["origin", "codex", "cert", "key", "ip"] as const) {
      trimmed[key] = options[key].trim();
    }
    let certificate = ca;
    if (createLanCertificate) {
      certificate = await control<Certificate>("certificate", { ip: trimmed.ip });
      trimmed.cert = certificate.cert;
      trimmed.key = certificate.key;
      // Keep a newly issued certificate even if binding the port fails.
      setSettings({ options: trimmed, ca: certificate });
      save({ options: trimmed, ca: certificate });
    }
    trimmed.login = !!trimmed.native && trimmed.mode === "public" && !!trimmed.login;
    const next = await control("start", { options: trimmed });
    setStatus(next);
    setSettings({ ca: certificate, options: trimmed });
    setRestricted(false);
    setScope({ readOnly: true, projects: [] });
    save({ ca: certificate, options: trimmed });
  }

  async function configureBackground(enable: boolean) {
    if (!enable && !(await confirm({
      title: t("停用并关闭远程访问？", "Disable remote access?"), confirmLabel: t("确认关闭", "Confirm shutdown"),
      message: desktopOnly
        ? t("连接会断开，临时远控授权会失效。已配对的电脑和配对期授权将保留。", "Connections and temporary grants will end. Pairings and pairing-lifetime grants will be kept.")
        : t("将关闭公网访问，停用登录自启，并注销所有已配对设备。再次使用时需要重新配对。", "This will stop public access, disable launch at login and revoke all paired devices. Pair again to reconnect."),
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

  async function createDesktopPair() {
    if (!multiGrant && controlling && (controlling.desktopConnected || controlling.id !== trustedDevice?.id)) {
      setError(t("请先结束当前远控，再生成远控码。", "End the current desktop session before generating a code."));
      return;
    }
    const replace = multiGrant ? t("其他设备的授权将保留，同一时间只允许一台设备操作桌面。", "Other grants stay enabled. Only one device can control the desktop at a time. ") : trustedDevice
      ? t(`扫码后将替换「${deviceLabel(trustedDevice)}」的随时连接，保留原配对。`,
        `Scanning replaces anytime access for “${deviceLabel(trustedDevice)}” and keeps its pairing. `)
      : quick?.configured ? t("扫码后将替换灵动岛远控快捷设置。", "Scanning replaces the Island desktop shortcut. ") : "";
    if (!await confirm({
      title: t("允许扫码设备随时远控这台 Mac？", "Allow the scanning device to control this Mac anytime?"),
      message: replace + t("首台使用此码的设备可查看屏幕、操作键鼠，可操作全部 Codex 项目和处理审批，默认可在 DevLauncher 收件夹上传和下载文件。设备会自动加入本机设备组，查看成员及在线状态，启用 P2P 直连。授权至配对到期，最长 7 天，重启后恢复。新码将替换原个人码，2 分钟内有效，仅限本人使用。",
        "The first device to redeem this code can view the screen, control input, use all Codex projects and handle approvals. File transfers default to the DevLauncher inbox only. It also joins this Mac’s device group, sees member presence and enables P2P. Access resumes after restart until pairing expires (up to 7 days). This private code replaces the personal code and expires in 2 minutes."),
      tone: "primary", confirmLabel: t("生成一次性远控码", "Generate single-use code"),
    })) return;
    setError("");
    setIssuingDesktop(true);
    showPair(undefined);
    try {
      // Status polling displays the code while the native command awaits redemption.
      const result = await invoke<{ groupLinked: boolean } | null>("desktop_quick_control", { action: "pairAnytime", id: quick?.id ?? null });
      if (result) selectDevice(undefined);
      if (result?.groupLinked === false) {
        setError(t("随时连接已开启，自动入组未完成。请检查组主 Mac 的连接后重新扫码。", "Anytime access is on. Check the group owner’s connection and scan a fresh code to retry enrollment."));
      }
    } catch (e) {
      setError(nativeMessage(e));
    } finally {
      setIssuingDesktop(false);
    }
  }

  async function computerPair() {
    if (!await confirm({
      title: t("为组内电脑生成配对码？", "Create a computer pairing code?"),
      message: t("请核对设备编号。配对后可分别授权远控、文件库和 Codex。", "Verify the computer ID. After pairing, grant remote control, files and Codex separately."),
      confirmLabel: t("生成配对码", "Generate code"), tone: "primary",
    })) return;
    await run(async () => {
      setStatus(await control("groupPair"));
      setNow(Date.now());
    });
  }

  async function createPair() {
    if (!native && !scope.readOnly && !(await confirm({
      title: t("允许设备操作 Codex？", "Allow device control of Codex?"), tone: "primary", confirmLabel: t("生成控制配对码", "Generate control code"),
      message: t("有效期内，任何拿到此码的设备都可以发消息、停止任务和处理审批。限定项目只过滤列表与会话，文件和命令权限仍由本机 Codex 沙箱决定。", "Anyone with this code can send messages, stop tasks and handle approvals while it is valid. Project restrictions only filter lists and conversations. The local Codex sandbox controls file and command access."),
    }))) return;
    await run(async () => {
      if (restricted && !selected.length) throw Error(t("请选择需要授权的项目", "Select projects to authorize"));
      setStatus(await control("pair", { readOnly: scope.readOnly, projects: restricted ? selected : [] }));
      if (pairOptions.current) pairOptions.current.open = false;
      setNow(Date.now());
    });
  }

  function resetDesktopChoice(id: string) {
    // Let the current gateway capabilities determine the next default.
    setDesktopChoice(({ [id]: _previous, ...rest }) => rest);
  }

  async function changeTrust(device: Service["devices"][number], action: "trust" | "clear") {
    if (action === "trust" && !trustById.has(device.id) && !await confirm({
      title: t(`允许「${deviceLabel(device)}」随时连接？`, `Allow “${deviceLabel(device)}” to connect anytime?`),
      message: t("配对到期前，这台设备可随时查看 Mac 屏幕并操作键鼠。启动 DevLauncher 后自动恢复。可随时从灵动岛停止远控。",
        "Until pairing expires, this device can view your Mac screen and control the mouse and keyboard. Access resumes when DevLauncher starts. Stop it anytime from the Island.") +
        (multiGrant ? t("同一时间只允许一台设备控制桌面。", " Only one device can control the desktop at a time.") :
          quick?.configured ? t("此操作会替换原来的灵动岛快捷设置。", " This will replace the existing Island shortcut.") : ""),
      confirmLabel: t("信任并开启", "Trust and enable"), tone: "primary",
    })) return;
    await invoke("desktop_quick_control", { action, id: device.id });
    setStatus(await control("status"));
    resetDesktopChoice(device.id);
  }

  function pathInput(key: "cert" | "key" | "codex", label: string, hint: string) {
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
      {native ? <p>{t("上传需选择可操作。扫码后在下方单独授予文件或会话权限。", "Select Control to allow uploads. Grant files or chats separately after pairing.")}</p> : <div className="cr-row">
        <label className="cr-check">
          <Input type="checkbox" checked={restricted} onChange={e => setRestricted(e.target.checked)} />
          {restricted ? t("仅限选中项目", "Selected projects only") : t("限制项目（默认全部）", "Restrict projects (default: all)")}
        </label>
        {restricted && <Button disabled={busy} onClick={() => void run(async () => setStatus(await control("refresh")))}>{t("刷新项目", "Refresh projects")}</Button>}
      </div>}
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

  const pairActions = state && <>
    {multiGrant && !guestTab && enabledCount > 1 &&
      <Button variant="danger" disabled={busy} onClick={() => void run(async () => {
        await invoke("desktop_quick_control", { action: "stop" });
        setStatus(await control("status"));
      })}>{t(`停止全部远控（${enabledCount}）`, `Stop all access (${enabledCount})`)}</Button>}
    {!desktopOnly && (split || (!offline && supportsTrust && state.anytimePairSupported && !pair?.anytime)) &&
      <Button variant="secondary" disabled={busy || offline || !supportsTrust || !state.anytimePairSupported || (issuingDesktop && !pair?.anytime)}
        title={offline || !supportsTrust || !state.anytimePairSupported
          ? t("请先开启支持随时连接的后台公网访问", "Enable background public access with anytime control first") : undefined}
        onClick={() => pair?.anytime ? showPair(true) : void createDesktopPair()}>
        <QrCode size={16} />{t("扫码即远控", "Pair & control")}
      </Button>}
    {split && <Button variant="primary" disabled={busy}
      aria-expanded={pairingVisible} aria-controls="cr-add-device"
      onClick={() => {
        if (!roster.length) document.getElementById("cr-add-device")?.scrollIntoView({ block: "start" });
        else showPair(!pairingVisible);
      }}>
      <Plus size={16} />{t("添加设备", "Add device")}
    </Button>}
    {!standalone && !offline && <Button variant={pairingVisible || (supportsTrust && state.anytimePairSupported) ? "secondary" : "primary"}
      disabled={busy} aria-expanded={pairingVisible} aria-controls="cr-pair-panel" onClick={() => showPair(!pairingVisible)}>
      <QrCode size={16} />{pairingVisible ? t("收起配对", "Hide pairing") : pair ? t("显示配对码", "Show pairing code") : t("添加设备", "Add device")}
    </Button>}
  </>;
  const pairPanel = state && !offline && !guestTab && !panel && pairingVisible && <section className="cr-pair-panel" id="cr-pair-panel">
    <div className={"cr-access" + (qrSize ? " cr-with-qr" : "")}>
      {qrSize && <QRCodeSVG title={t("远程办公", "Remote Office")} level="M" value={pair?.url ?? portal ?? state.url}
        size={qrSize} marginSize={4} role="img" />}
      <div className="cr-instructions">
        <span className="cr-pair-kind"><QrCode size={15} />{pair?.anytime ? t("一次性授权", "Single use") :
          pair ? t("个人设备", "Personal device") : t("已配对设备", "Paired devices")}</span>
        <strong>{preview ? t("本机预览", "Local preview") : pair?.anytime ? t("扫码即远控 · 随时连接", "Scan for anytime desktop access") : pair ? t("用手机扫码配对", "Scan with your phone") : t("远程办公", "Remote Office")}</strong>
        {pair && <>
          <div className="cr-code">
            <span>{preview ? t("输入配对码", "Enter pairing code") : t("手动配对码", "Manual pairing code")}</span>
            <code>{pair.code}</code>
          </div>
          <div className="cr-grant">
            <span>{pair.readOnly ? t("只读", "Read only") : t("可操作", "Control")} · {native ? t("单次配对", "One use") : pair.projects?.length ? pair.projects.length + t(" 个项目", " projects") : t("全部项目", "All projects")}</span>
            <time dateTime={new Date(pair.expiresAt).toISOString()} role="timer">
              {remainingTime(pair.expiresAt - now)} {t("后", " until ")}{pair.autoRenew ? t("自动换码", "automatic renewal") : t("到期", "expiry")}
            </time>
          </div>
          <p>{pair.expiresAt - now > 3600000 && t("个人链接和二维码最长有效 7 天。", "Personal links and QR codes last up to 7 days. ")}{pair.anytime ? t("仅首台扫码设备有效。扫码后自动入组、启用 P2P、收件夹互传和随时远控，至配对到期。请勿转发。", "One use only. Scanning joins the group and enables P2P, inbox transfers and anytime desktop access until pairing expires. Keep private.") : native ? t("有效期内仅可使用一次。请勿转发。","Valid for one pairing until expiry. Keep private.") : t("有效期内可多次配对。请勿转发二维码或配对码。", "Reuse while valid. Keep the QR and pairing codes private.")}</p>
        </>}
        {!pair && <p>{preview ? t("生成配对码后，在本机浏览器中输入。", "Generate a code and enter it in your local browser.") : t("已配对的手机可以直接访问。新设备请先在下方生成配对码。", "Paired phones can connect directly. Generate a code below for new devices.")}</p>}
      </div>
    </div>
    <div className="cr-endpoints">
      <div className="cr-section-title">{t("网页入口", "Web access")}</div>
      <PhoneAddress key={portal ?? state.url} url={portal ?? state.url} />
    </div>
    {pair ? <div className="cr-pair-actions">
      {!pair.anytime && <details ref={pairOptions}>
        <summary>{t("更换配对码与权限", "Replace code and permissions")}</summary>
        <p>{t("替换后旧码失效，已配对设备的权限保持不变。", "The old code expires. Existing device permissions stay the same.")}</p>
        {pairForm}
      </details>}
      <Button variant="danger" disabled={busy}
        onClick={() => void run(async () => setStatus(await control("cancelPair")))}>{t("停用配对码", "Disable code")}</Button>
    </div> : <div className="cr-pair-new">
      <strong>{t("配对新设备", "Pair new device")}</strong>
      {pairForm}
    </div>}
  </section>;

  const saveFiles = (id: string, { library, folders, upload }: FileAccess) => perform(async () => {
    setStatus(await control("files", { id, library, folders, upload }));
  });
  const managedDevices = devices.filter(d => !d.guest && (!filesPage || ((!d.desktopOnly || state?.groupOffice) && d.projects?.length === 0)));
  if (activityPage) managedDevices.sort((a,b) => (b.lastSeen ?? b.createdAt) - (a.lastSeen ?? a.createdAt));

  const groupPanel = state && group && (groupPage || (!guestTab && !panel && computerAccess)) && <ConnectGroup
        compact={!groupPage} selectedPeerId={split ? activePeer?.id ?? "" : undefined} desktopOnly={desktopOnly}
        key={JSON.stringify([state.url, group.id])} group={group} now={now} origin={portal ?? ""}
        send={async command => {
          const response = await control("connect", { command });
          const currentGroup = response.state?.connect;
          if (!currentGroup) throw Error(t("请更新后台服务", "Update the background service"));
          // Discard pre-command poll results without caching an invite or
          // replacing unrelated pairing and permission settings.
          sequence.current++;
          setStatus(prev => prev?.state?.url === state.url && prev?.state?.connect?.id === group.id
            ? { ...prev, state: { ...prev.state, connect: currentGroup } } : prev);
          setNow(Date.now());
          if (["invite", "joinSetup", "joinShow"].includes(command.operation)) return response.state?.connectInvite;
          if (command.operation === "routeRequest" && currentGroup.id === group.id) {
            const known = new Set(group.routes?.outgoing.map(item => item.id));
            const created = currentGroup.routes?.outgoing.filter(item =>
              !known.has(item.id) && item.source === group.id && item.target === command.id &&
              item.purpose === command.purpose && !item.redeemed && item.expiresAt > Date.now());
            if (created?.length === 1) return created[0].id;
          }
        }} />;
  const computerPanel = computerAccess && !guestTab && <section className="cr-computer-pair cr-row">
          <div>
            <strong>{t("允许其他电脑配对本机", "Pair another computer with this one")}</strong>
            {computerCode ? <div className="cr-code">
              <code>{computerCode.code}</code>
              <time role="timer">{remainingTime(computerCode.expiresAt - now)}</time>
            </div> : <p>{t("在另一台电脑点「配对电脑」，输入本机生成的配对码。", "Choose Pair computer on the other computer and enter the code generated here.")}</p>}
          </div>
          {computerCode ? <Button variant="danger" disabled={busy} onClick={() => void run(async () => setStatus(await control("cancelGroupPair")))}>
            {t("停用电脑配对码", "Disable computer code")}</Button>
            : <Button disabled={busy} onClick={() => void computerPair()}>{t("生成电脑配对码", "Create computer code")}</Button>}
        </section>;

  const body = <>
      {(!state || settingsPage) && <>
      {status && !cloudOrigin && (desktopOnly || background || isMacPlatform()) &&
        <section className="cr-background">
          <strong>{t("配置自建服务器", "Configure your server")}</strong>
          <p>{t("使用设备组或公网中继前，请把自建服务器的配置保存到 ", "To use device groups or public relay, save your server configuration to ")}
            <code>~/.devlauncher/server.json</code>
            {t("，然后重启 DevLauncher 和正在运行的后台服务。", ", then restart DevLauncher and any running background service.")}</p>
          {!desktopOnly && <p>{t("同一局域网内可直接启动本地服务。", "Local network access works without a server.")}</p>}
        </section>}
      {desktopOnly && status && (cloudOrigin || running) && <section className="cr-background">
        <div className="cr-top">
          <div>
            <strong>{t("电脑互控", "Computer access")}</strong>
            <p>{t("在 Mac 和 Windows 之间连接。启动后加入设备组，在「我的设备」选择电脑进行配对。退出应用后连接会断开。",
              "Connect Mac and Windows computers. Start the service, join a group and pair a computer under My devices. Quitting the app disconnects sessions.")}</p>
          </div>
          <Button variant={running ? "danger" : "primary"} disabled={busy || status.stopping}
            onClick={() => void configureBackground(!running)}>
            {running ? t("停止服务", "Stop service") : t("开启电脑互控", "Start computer access")}
          </Button>
        </div>
      </section>}
      {showBackground && <section className="cr-background" aria-label={t("后台公网访问", "Background public access")}>
        <div className="cr-top">
          <div>
            <strong role="status" className={portal ? "cr-ok" : ""}>
              {transition === "enable" ? t("正在开启后台服务…", "Starting background service…") : transition === "disable" ? t("正在停用后台服务…", "Disabling background service…") :
                !independent ? t("后台公网访问", "Background public access") : !state ? t("正在连接后台服务", "Connecting to background service") :
                state.background ? t("后台服务运行中", "Background service running") : t("独立服务运行中", "Standalone service running")}
            </strong>
            <p>{independent && !background.installed
              ? t("正在管理已启动的独立服务。尚未开启登录自启。", "Managing the running standalone service. Launch at login is off.")
              : t("登录 Mac 时自动启动，退出应用后仍可扫码远控。", "Starts at Mac login and supports remote access after quitting the app.")}</p>
            {cloudOrigin && <code>{cloudOrigin}</code>}
          </div>
          <div className="cr-service-actions">
            {cloudOrigin && (!background.installed || !running) && <Button variant="primary" disabled={busy || cannotSwitch}
              onClick={() => void configureBackground(true)}>{t("开启后台公网访问", "Enable background access")}</Button>}
            {cloudOrigin && background.installed && state?.background && (state.url !== cloudOrigin || !state.guestSupported || !state.trackpadSupported || !state.fileDropSupported || !state.dropReceipts || !state.desktopPairingLifetime || !state.desktopMultiGrant) &&
              <Button disabled={busy || tasks > 0 || !!controlling?.desktopConnected}
                title={controlling?.desktopConnected ? t("请先断开正在使用的桌面", "Disconnect the active desktop first") : undefined}
                onClick={() => void run(async () => {
                if (!(await confirm({
                  title: t("更新远程办公后台？", "Update Remote Office?"),
                  message: t("请先等待文件传输完成。更新会短暂断开连接并结束临时远控，保留配对和已保存的随时连接设置。", "Finish transfers first. The update briefly disconnects devices and ends temporary desktop access. Pairings and saved anytime settings are kept."),
                  confirmLabel: t("更新并重启", "Update and restart"), tone: "primary"
                }))) return;
                setStatus(await control("updateBackground"));
              })}>{t("更新后台", "Update service")}</Button>}
            {independent && <Button variant="danger" disabled={busy || tasks > 0}
              onClick={() => void configureBackground(false)}>{t("停用并关闭", "Disable and stop")}</Button>}
          </div>
        </div>
        {tasks > 0 && <p>{t("请先处理待审批请求并等待任务结束，再切换或关闭服务。", "Handle pending approvals and wait for tasks to finish before switching or stopping the service.")}</p>}
        {!background.installed && hasDevices && <p>{t("开启登录自启前，请先让手机退出或在「我的设备」撤销设备授权。", "Sign out on your phone or revoke its access in My devices before enabling launch at login.")}</p>}
        {independent && !state && !status.error && <p>{t("服务正在启动或恢复，连接成功后会自动显示配对设置。", "Starting or restoring the service. Pairing options will appear when connected.")}</p>}
      </section>}
      {!desktopOnly && !independent && (!status || running) && <div className="cr-top">
        <div>
          <strong role="status" className={state ? "cr-ok" : ""}>
            {!status ? t("正在读取服务状态", "Checking service status") :
              native && !state ? t("正在检查原生服务", "Checking native service") : native && state ? (effectiveOptions.login ? t("原生后台服务运行中", "Native background service running") : t("原生互传运行中", "Native transfer running")) : status.stopping ? t("正在关闭", "Stopping") : !state ? t("正在连接本机 Codex", "Connecting to local Codex") : t("本机服务已启动", "Local service running")}
          </strong>
          <p>{state
            ? modes[effectiveOptions.mode]
            : native && effectiveOptions.login ? t("后台服务暂时未响应。", "Background service is not responding.") : t("服务随 DevLauncher 退出而关闭，手机断开不会自动停止任务。", "The service stops when DevLauncher quits. Disconnecting the phone does not stop tasks.")}</p>
        </div>
        {native && effectiveOptions.login && status?.repairable &&
          <Button disabled={busy || status.stopping} onClick={() => void run(async () => {
            if (!(await confirm({
              title: t("使用当前版本重启后台？", "Restart the background service with this version?"),
              message: t("将保留原生配对和配置。正在传输的文件和会话任务可能中断，请先等待任务结束。", "Native pairings and settings will be kept. Wait for transfers and tasks to finish to avoid interruptions."),
              confirmLabel: t("重启后台", "Restart service"), tone: "primary",
            }))) return;
            setStatus(await control("repairBackground"));
          })}>{t("修复后台", "Repair service")}</Button>}
        {running && <Button variant="danger" disabled={busy || status.stopping}
          onClick={() => void run(async () => {
            if (native && effectiveOptions.login && !(await confirm({
              title:t("停用原生后台服务？","Disable native background service?"),
              message:t("将关闭登录启动并清除原生服务的设备配对。","This disables launch at login and clears native pairings."),
              confirmLabel:t("停用","Disable"),tone:"danger"
            }))) return;
            setStatus(await control("stop"));
          })}>{t("关闭服务", "Stop service")}</Button>}
      </div>}
      </>}
      {(error || statusError || status?.error) && <p className="cr-error" role="alert">{error || statusError || status?.error}</p>}

      {isMacPlatform() && status && !running && <>
        <div className="cr-tabs" role="group" aria-label={t("服务模式", "Service mode")}>
          <Button disabled={busy} aria-pressed={native} onClick={() => change({ native: true })}>{t("原生互传", "Native transfer")}</Button>
          <Button disabled={busy} aria-pressed={!native} onClick={() => change({ native: false, login: false })}>{t("兼容模式", "Compatibility")}</Button>
        </div>
      </>}
      {isMacPlatform() && !native && (!state || settingsPage) && <RemoteChecks />}
      {!desktopOnly && status && !running && <fieldset disabled={busy}>
        <div>
          <strong>{showBackground ? t("手动启动", "Manual start") : t("选择连接方式", "Choose connection method")}</strong>
          {native && <p>{t("在同一 Wi-Fi 下配对，按设备授予远控和文件权限。", "Pair over Wi-Fi and grant desktop and file access per device.")}</p>}
          {!native && <p>{t("开启后扫码配对，即可使用远程桌面和文件互传。使用 AI 会话时请先登录 Codex。", "Scan to pair for remote desktop and file transfers. Sign in to Codex for AI chats.")}</p>}
        </div>
        <div className="cr-tabs" aria-label={t("连接方式", "Connection method")} role="group">
          {Object.entries(modes).filter(([mode]) => mode !== "public" || !isMacPlatform()).map(([mode, label]) => <Button key={mode} aria-pressed={mode === options.mode}
            onClick={() => change({ mode: mode as Options["mode"] })}>{label}</Button>)}
        </div>
        {options.mode === "public" && <>
          <div className="cr-row">
            <label htmlFor="cr-origin">{t("公网入口", "Public URL")}</label>
            <Input id="cr-origin" value={options.origin} onChange={e => change({ origin: e.target.value })}
              placeholder="https://codex.example.com" spellCheck={false} />
          </div>
          <p>
            {t("将请求转发到", "Forward requests to")} <code>http://127.0.0.1:{options.port}</code>{t("，保留 Host 和 Origin。只使用可信的中转服务。", " and preserve Host and Origin. Use a trusted relay only.")}</p>
        </>}
        {options.mode === "lan" && <>
          <div className="cr-row">
            <label htmlFor="cr-ip">{t("本机 IPv4", "Local IPv4")}</label>
            <Input id="cr-ip" value={options.ip} placeholder="192.168.1.8" onChange={e => change({ ip: e.target.value })} />
            {native && status.suggestedIp && options.ip !== status.suggestedIp &&
              <Button onClick={() => change({ ip: status.suggestedIp })}>
                {t("使用当前地址 ", "Use current IP ")}{status.suggestedIp}
              </Button>}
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
        <div className="cr-start">
          <p id="cr-start-hint">{missing || (createLanCertificate && needsRenewal ? t("证书已过期或 IP 已变化，请在手机上重新信任新证书。", "Certificate expired or IP changed. Trust the new certificate on your phone.") : createLanCertificate ? t("首次开启会自动生成有效期 30 天的本机证书。", "First start creates a local certificate valid for 30 days.") : t("退出 DevLauncher 时，手动开启的服务会关闭。", "Manual services stop when DevLauncher quits."))}</p>
          <Button variant="primary" disabled={!!missing || busy} aria-describedby="cr-start-hint"
            onClick={() => void run(start)}>{createLanCertificate ? t("生成证书并开启", "Create certificate and start") : t("开启服务", "Start service")}</Button>
        </div>
      </fieldset>}

      {(!state || settingsPage) && <>
      {!independent && effectiveOptions.mode === "lan" && generated && !needsRenewal && <details open={!running || native}>
        <summary>{t("在手机上信任此局域网证书", "Trust this LAN certificate on your phone")}</summary>
        <p>{t("仅将", "Send only")} <code>{ca.name}</code> {t("通过可信渠道传到手机，核对下方 SHA-256 指纹。请勿传输服务器私钥。停止使用后请移除证书。", " to your phone via a trusted channel. Verify the SHA-256 fingerprint below. Never send the server private key. Remove the certificate after use.")}</p>
        <p>{t("Android 在系统设置中搜索“安装 CA 证书”。iPhone 安装描述文件后，在“设置 → 通用 → 关于本机 → 证书信任设置”中确认。", "On Android, search settings for “Install CA certificate”. On iPhone, install the profile and confirm under Settings → General → About → Certificate Trust Settings.")}</p>
        {ca.expiresAt && <p>{t("证书有效期至 ", "Certificate expires ")}{new Date(ca.expiresAt).toLocaleString()}</p>}
        <code>{ca.fingerprint}</code>
        <Button onClick={() => void run(() => control<void>("showCertificates"))}>{t("打开公钥证书目录", "Show public certificate folder")}</Button>
      </details>}
      </>}
      {!split && groupPanel}
      {panel === "group" && !group && <p role="status">{t("设备组暂不可用，请检查后台服务。", "Device group unavailable. Check the background service.")}</p>}
      {state && (accessPage || filesPage || activityPage) && <section className="cr-manage-list">
        <div className="cr-row">
          <strong>{filesPage ? t("文件共享", "File sharing") : activityPage ? t("最近活动", "Recent activity") : t("访问权限", "Access permissions")}</strong>
          {filesPage && <Button onClick={() => void run(() => hub.show())}><Folder size={15} />{t("打开本机文件库", "Open local library")}</Button>}
        </div>
        {filesPage && <p>{t("按设备授权本机文件库、共享文件夹和收件夹。", "Grant access to the local library, shared folders and inbox per device.")}</p>}
        {!managedDevices.length && <p>{t("暂无符合条件的已配对设备。", "No eligible paired devices yet.")}</p>}
        {managedDevices.map(device => <div key={device.id} className="cr-row">
          <div><b>{deviceLabel(device)}</b><DeviceActivity device={device} /></div>
          {filesPage ? <FilePermissions key={JSON.stringify([device.readOnly, device.files])} device={device} busy={busy}
            save={grant => saveFiles(device.id, grant)} /> :
            <Button onClick={() => { selectTab(false); selectDevice(device.id); showPair(false); }}>
              {t("管理权限", "Manage permissions")}
            </Button>}
        </div>)}
      </section>}
      {state && !panel && <>
        {!split && computerPanel}
        {!split && offline && (!computerAccess || guestTab) && <div className="cr-instructions" role="status">
          <strong>{portalStatus}</strong>
          <p>{group?.locked ? t("请解锁登录钥匙串并重启后台服务。", "Unlock your login keychain and restart the background service.")
            : expired ? t("设备组授权已过期，请使用新的初始化码重新授权。", "Device group authorization expired. Use a new bootstrap code.")
            : setup ? t("请在设备组中输入组主提供的邀请码。首台电脑或组主授权到期后请使用服务器初始化码。", "Enter an invitation in Device group. Use a server bootstrap code for the first computer or when owner access expires.")
            : group?.pending ? t("请组主在设备组中核对本机编号并批准加入。", "Ask the owner to verify this computer’s ID and approve it in Device group.")
            : group?.enabled && !group.owner && guestTab ? t("请在组主电脑上配对手机。", "Pair your phone on the group owner’s computer.")
            : t("云端连接恢复后会自动显示配对入口。", "Pairing will be available when the cloud reconnects.")}</p>
          {group && <Button onClick={() => showPanel("group")}>{t("管理设备组", "Manage device group")}</Button>}
        </div>}
        {guestTab ? (!offline && (
          state.guestSupported !== true ? <div className="cr-instructions" role="status">
            <strong>{t("当前服务不支持游客模式", "This service does not support guests")}</strong>
            <p>{t("请等待任务和传输结束，再到服务设置更新后台。", "Wait for tasks and transfers to finish, then update the background service in Service settings.")}</p>
          </div> : invalidGuestCode ? <p className="cr-error" role="alert">{t("游客码异常，已隐藏。请检查远程服务版本。", "Invalid guest code hidden. Check the service version.")}</p> :
          <GuestPairing url={portal ?? state.url} pair={guestPair} busy={busy} now={now} size={qrSize}
            change={action => void run(async () => {
              setStatus(await control(action));
              setNow(Date.now());
            })} />
        )) : <>
          {!split && pairPanel}
        </>}
        {(split || devices.length > 0 || guestTab || !standalone) && <div className={split ? "cr-devices cr-workspace" : "cr-devices"}>
          {!split && <strong>{guestTab ? t("已授权游客设备", "Authorized guests") : t("已授权设备", "Authorized devices")} · {devices.length}</strong>}
          {!split && !devices.length && <p>{guestTab ? t("还没有游客配对。", "No paired guests.") : t("还没有已配对的设备。", "No paired devices.")}</p>}
          <DeviceDirectory key={JSON.stringify([state.url, guestTab, native])} devices={devices}
            split={split ? {
              selected: visibleId, anytimeIds,
              roster, groupOnline: group?.online, actions: pairActions,
              pairing: pairingVisible && <section id="cr-add-device" className="cr-add-device">
                <div className="cr-row"><strong>{t("添加设备", "Add device")}</strong>
                  {!!roster.length && <Button variant="ghost" onClick={() => showPair(false)}>{t("收起配对", "Hide pairing")}</Button>}
                </div>
                {group && <Button className="cr-group-link" onClick={() => showPanel("group")}>
                  <Network size={16} />{group.owner ? t("邀请电脑", "Invite computer") : group.enabled
                    ? t("管理设备组", "Manage device group") : t("加入设备组", "Join device group")}
                </Button>}
                {offline && !computerAccess && <p role="status">{portalStatus}</p>}
                {pairPanel}
              </section>,
              detail: <>
                {groupPanel}
                {activePeer && !devices.some(d => d.id === visibleId) && (!computerAccess || !group?.routes?.targets.includes(activePeer.id)) &&
                  <section className="cr-instructions">
                    <strong>{activePeer.name}</strong>
                    <code>{activePeer.id}</code>
                    <p>{!group?.online ? t("设备组离线", "Group offline") : !activePeer.online ? t("设备离线", "Device offline") :
                       t("此设备当前未提供桌面连接。", "Desktop access is unavailable on this device.")}</p>
                  </section>}
                {(pairingVisible || activePeer || computerCode || pendingRoutes || group?.routes?.incoming.length) ? computerPanel : null}
              </>,
              onSelect: id => { selectDevice(id); showPair(false); },
            } : undefined}>{(device, star, clearSearch) => {
            const member = state.connect?.devices?.find(item => item.localId === device.id);
            const linkable = !desktopOnly && !device.desktopOnly && !native && state.background && state.connect?.canLink && !device.guest && !device.projects?.length;
            const canControl = state.desktopSupported && !device.guest && !device.readOnly && !device.projects?.length;
            const timedShortcut = standalone && !device.guest
              ? quick?.grants?.find(g => g.id === device.id && !g.trusted && g.minutes)
              : undefined;
            const trusted = supportsTrust && trustById.has(device.id);
            const anytime = trusted && anytimeIds.has(device.id);
            const anotherActive = !(multiGrant || (desktopOnly && state.desktopMultiGrant)) && ((!!controlling && controlling.id !== device.id) ||
              (!!supportsTrust && quick?.trusted && quick.autoStart && !trusted));
            const canTrust = supportsTrust && (multiGrant || !quick?.trusted || trusted);
            const choices = canTrust ? [{ value: "trust", label: t("至配对到期", "Until pairing expires") }, ...durationChoices] : desktopOnly
              ? [...durationChoices, { value: "10080", label: t("配对有效期内", "While paired") }] : durationChoices;
            const choice = choices.find(option => option.value === desktopChoice[device.id]) ?? choices[0];
            const trustAction = canTrust && !anytime && (device.desktop || choice.value === "trust");
            const open = split || expanded === device.id || (expanded === undefined && !guestTab && devices.length === 1);
            const recent = !!device.lastSeen && now - device.lastSeen < 45000;
            const blocker = multiGrant ? undefined : anotherActive ? controlling ?? trustedDevice : !canTrust ? trustedDevice : undefined;
            const DeviceIcon = device.guest ? Users : deviceIcon(device);
            return <div className="cr-top cr-device-card" key={device.id} data-open={open}>
            <div className="cr-device-head">
              <span className="cr-device-icon"><DeviceIcon size={21} /></span>
              <div className="cr-device-main">
                <div className="cr-device-name"><b>{device.name}{!split && !native && !device.guest && state.fileDropSupported && " · " + device.id.slice(0, 6)}</b>
                  {(split || native || device.guest || !state.fileDropSupported) && <span>{split ? "ID " : " · "}{device.id.slice(0, 6)}</span>}{star}</div>
                <div className="cr-summary">
                  <span className={recent || device.desktopConnected ? "cr-ok" : undefined}>
                    {device.desktopConnected ? t("桌面已连接", "Desktop connected") : recent ? t("刚刚活跃", "Just active") :
                      device.lastSeen ? t("上次活动 ", "Last active ") + new Date(device.lastSeen).toLocaleString(t("zh-CN","en-US"), {month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"}) : t("暂无活动", "No recent activity")}
                  </span>
                  {!split && <span>{device.guest ? t("游客", "Guest") : device.readOnly ? t("只读", "Read only") : t("可操作", "Control")}</span>}
                  {!split && linkable && !member && <span className="cr-join-hint">{t("可入组", "Eligible to join")}</span>}
                  {!split && member && <span>{member.pending ? t("待审批", "Pending") : t("已入组", "In group")}</span>}
                  {trusted || device.desktop ? <span className="cr-trust">{anytime ? t("随时连接", "Anytime") : device.desktop ? t("临时远控", "Temporary control") : t("已暂停", "Paused")}</span> : null}
                  {!split && device.files && <span>{t("文件", "Files")}</span>}
                </div>
              </div>
              {!split && <Button variant="ghost" aria-expanded={open} aria-controls={"cr-device-" + device.id}
                aria-label={t("管理", "Manage") + " · " + deviceLabel(device)}
                onClick={() => expand(open ? "" : device.id)}>
                {open ? t("收起", "Collapse") : t("管理", "Manage")}<ChevronDown size={15} />
              </Button>}
            </div>
            <div hidden={!open} className="cr-device-body" id={"cr-device-" + device.id}>
            {device.desktopOnly && device.groupBinding && <p>{t("来源电脑 ID", "Source computer ID")} · <code>{device.groupBinding.split(".")[1]}</code></p>}
            {split && <h2 className="cr-section-title">{t("访问权限", "Access permissions")}</h2>}
            {(!desktopOnly && !device.desktopOnly || state.groupOffice && device.desktopOnly) && <PermissionRow icon={MessagesSquare} label="Codex" detail={
              device.guest ? t("游客 · 仅自己的对话", "Guest · Own chats only") :
              (native || device.desktopOnly) && !device.codex ? t("未授权", "Off") : <>
                {device.readOnly ? t("只读", "Read only") : t("可操作", "Control")} · {device.projects?.length ? device.projects.length + t(" 个项目", " projects") : t("全部项目", "All projects")}
              </>}>
              {(native || device.desktopOnly) && <Button disabled={busy} onClick={() => void run(async () => {
                if (!device.codex && !(await confirm({
                  title:t("允许此设备访问全部 Codex 项目？","Allow this device access to all Codex projects?"),
                  message:deviceLabel(device) + " · " + (device.readOnly ? t("可读取本机项目和会话内容。","This device can read local conversations.") : t("可读取会话、新建对话、发送指令与附件、停止手机任务和确认命令执行。","This device can read and create chats, send instructions and attachments, stop phone tasks and approve commands.")),
                  confirmLabel:t("授权","Allow"),tone:"primary"
                }))) return;
                setStatus(await control("codex",{id:device.id,enabled:!device.codex}));
              })}>{device.codex ? t("关闭 Codex","Disable Codex") : t("授权 Codex","Allow Codex")}</Button>}
            </PermissionRow>}
            {canControl && blocker && blocker.id !== device.id && <p className="cr-blocker">
              {t("远控已绑定 ", "Desktop access is assigned to ")}<b>{deviceLabel(blocker)}</b>
              {blocker === trustedDevice ? t("，请先移除该记录的信任。", ". Remove trust there first.") : t("，请先停止该设备的远控。", ". Stop its session first.")}
              <Button variant="ghost" density="compact" onClick={() => {
                clearSearch();
                if (split) selectDevice(blocker.id);
                else expand(blocker.id);
                requestAnimationFrame(() => document.getElementById("cr-device-" + blocker.id)?.parentElement?.scrollIntoView({ block: "nearest" }));
              }}>{t("查看绑定设备", "View assigned device")}</Button>
            </p>}
            {state.desktopMultiGrant && canControl && controlling?.desktopConnected && controlling.id !== device.id &&
              <p className="cr-blocker" role="status">{t(`「${deviceLabel(controlling)}」正在控制桌面。断开后，其他已授权设备即可连接。`,
                `“${deviceLabel(controlling)}” is controlling the desktop. Other authorized devices can connect after it disconnects.`)}</p>}
            {canControl && <PermissionRow icon={Monitor} label={t("远程桌面", "Remote desktop")} detail={
              anytime ? t("随时连接已开启", "Anytime access enabled") : device.desktop ? device.desktopUntil
                ? t("远控授权至 ", "Remote access until ") + new Date(device.desktopUntil).toLocaleString(t("zh-CN", "en-US"), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
                : t("已允许远控", "Remote access allowed")
                : trusted ? t("随时连接已暂停", "Anytime access paused") : t("未授权", "Off")}>
              {state.desktopDurations && !device.desktop && !anytime &&
                <Select style={{ width: "auto" }} disabled={busy || anotherActive} aria-label={device.name + t(" 远控时长", " remote access duration")}
                  options={choices} value={choice.value}
                  onValueChange={value => setDesktopChoice(prev => ({ ...prev, [device.id]: value }))} />}
              {trustAction &&
                <Button variant="primary" disabled={busy || anotherActive}
                  title={anotherActive ? t("请先停止另一台设备的远控", "Stop control on the other device first") : undefined}
                  onClick={() => void run(() => changeTrust(device, "trust"))}>
                  {trusted ? t("恢复随时连接", "Resume anytime access") : t("随时连接", "Connect anytime")}
                </Button>}
              {(device.desktop || anytime || !trustAction) &&
                <Button disabled={busy || anotherActive} variant={device.desktop || anytime ? "danger" : "secondary"} onClick={() => void run(async () => {
                  const enable = !device.desktop && !anytime;
                  if (enable && !(await confirm({
                    title: choice.value === "10080"
                      ? t("允许此电脑在配对有效期内随时远控？", "Allow remote control while paired?")
                      : t(`允许此设备远程控制本机 ${choice.label}？`, `Allow remote control for ${choice.label}?`),
                    message: choice.value === "10080"
                      ? t(`「${deviceLabel(device)}」可查看屏幕并操作键鼠，最长 7 天。每次开启电脑互控时自动恢复授权，可随时停止远控。`,
                        `“${deviceLabel(device)}” can view your screen and control your mouse and keyboard for up to 7 days. Access resumes when you start the service. Stop control at any time.`)
                      : t(`「${deviceLabel(device)}」可以查看主屏幕并操作鼠标和键盘。关闭设置后仍可控制，点「停止远控」可提前结束。`,
                      `“${deviceLabel(device)}” can view the main display and control your mouse and keyboard. Access continues after closing settings. Choose Stop control to end it early.`),
                    confirmLabel: choice.value === "10080" ? t("允许随时远控", "Allow anytime access") : t(`允许 ${choice.label}`, `Allow ${choice.label}`), tone:"primary"
                  }))) return;
                  setStatus(await control("desktop", { id: device.id, enabled: enable,
                    ...(state.desktopDurations && enable ? { minutes: Number(choice.value) } : {}) }));
                  resetDesktopChoice(device.id);
                })}>{device.desktop || anytime ? t("停止远控", "Stop control") : t("允许远控", "Allow control")}</Button>}
              {trusted && <Button variant="ghost" disabled={busy} onClick={() => void run(() => changeTrust(device, "clear"))}>
                {t("移除信任", "Remove trust")}
              </Button>}
            </PermissionRow>}
            {timedShortcut && <PermissionRow icon={Monitor} label={t("灵动岛快捷远控", "Island shortcut")} detail={
              t(`每次 ${timedShortcut.minutes} 分钟`, `${timedShortcut.minutes} minutes per session`) +
              (timedShortcut.autoStart ? t(" · 启动时自动开启", " · Starts automatically") : "")}>
              <Button variant="ghost" disabled={busy} onClick={() => void run(async () => {
                await invoke("desktop_quick_control", { action: "clear" });
                setStatus(await control("status"));
              })}>{t("移除快捷设置", "Remove shortcut")}</Button>
            </PermissionRow>}
            {(!device.desktopOnly || state.groupOffice) && state.filesSupported && !device.guest && device.projects?.length === 0 &&
              <PermissionRow icon={Folder} label={t("文件互传", "Files")} detail={device.files ? [
                device.files.library && t("文件库", "Library"),
                device.files.folders.length > 0 && device.files.folders.length + t(" 个共享文件夹", " shared folders"),
                device.files.upload && !device.readOnly && t("收件夹可上传", "Inbox uploads allowed"),
              ].filter(Boolean).join(" · ") : t("未授权", "Off")}>
                <FilePermissions key={JSON.stringify([device.readOnly, device.files])} device={device} busy={busy}
                  save={grant => saveFiles(device.id, grant)} />
              </PermissionRow>}
            {(linkable || member) && <PermissionRow icon={Network} label={t("设备组与 P2P", "Group & P2P")} detail={
              member ? member.pending ? t("待审批", "Pending") : t("已入组 · 自动选路", "Joined · Automatic routing")
                : t("请核对手机「我的」中的编号。入组后可查看成员并自动选路。", "Match the ID in My devices. Joining enables member visibility and automatic routing.")}>
              {linkable && !member && <Button variant="primary" disabled={busy}
                aria-label={t("批准入组", "Approve membership") + " · " + deviceLabel(device)}
                onClick={() => void run(async () => setStatus(await control("connect", { command: { operation: "link", id: device.id } })))}>
                {t("批准入组", "Approve membership")}
              </Button>}
            </PermissionRow>}
            <div className="cr-actions cr-pair-record">
            <DeviceActivity device={device} />
            <Button variant="danger" disabled={busy} onClick={async () => {
              const consequence = device.guest
                ? t("该游客将无法再访问原有对话。", "This guest will lose access to existing conversations.") + (guestPair ? t("当前游客码也会停用。", "The current guest code will also be disabled.") : "")
                : t("需要重新配对才能访问。", "Pair again to regain access.") + ((device.desktopOnly ? computerCode : pair) ? t("当前配对码也会停用。", "The current pairing code will also be disabled.") : "");
              if (await confirm({ title: t("撤销设备授权？", "Revoke device access?"), message: deviceLabel(device) + " · " + consequence, confirmLabel: t("撤销授权", "Revoke access") })) {
                void run(async () => setStatus(await control("revoke", { id: device.id })));
              }
            }}>{t("撤销", "Revoke")}</Button>
            </div>
            </div>
          </div>;
          }}</DeviceDirectory>
        </div>}
      </>}
      {state && settingsPage && <>
        {native && <p>{t("仅向可信设备授权。Codex 需要本机已登录。", "Only grant trusted devices access. Sign in to Codex locally.")}</p>}
        {!desktopOnly && !native && <p className="cr-mode">{state.mode === "shared"
          ? t("已连接共享服务，可实时控制此实例托管的任务。", "Connected to the shared service. Control tasks hosted here in real time.")
          : state.workspaceSupported && state.background !== undefined
            ? t("在「共享会话」或手机发起任务，两端都能追加指令、停止和审批。原生 Codex 独占时仅支持排队。", "Start tasks from Shared chat or your phone. Both can add instructions, stop tasks and handle approvals. When native Codex has exclusive access, only queuing is available.")
            : t("独立服务可续聊历史会话。桌面任务可排队追加，手机发起的任务可实时控制。", "The standalone service can resume past chats. Queue instructions for desktop tasks and control phone tasks live.")}</p>}
      </>}
  </>;

  return <>
    <section className="codex-remote" data-page={!state ? "setup" : managing ? "manage" : settingsPage ? "settings" : groupPage ? "group" : guestTab ? "guest" : split ? "devices" : "pair"} aria-label={t("远程办公", "Remote Office")}>
      {!standalone && <Button className="cr-open-window" disabled={busy}
        onClick={() => void run(() => invoke<void>("show_remotedesk_window"))}>
        <SquareArrowOutUpRight size={14} /> {t("打开远程办公", "Open Remote Office")}
      </Button>}
      {(state || standalone) && <header className="cr-hub" data-groups={!!group} data-tauri-drag-region={standalone || undefined}>
        <div className="cr-hub-title" data-tauri-drag-region={standalone || undefined}>
          <span className="cr-hub-symbol"><Radio size={23} /></span>
          <div>
            <strong>{t("远程办公", "Remote Office")}</strong>
            {state && <small role="status">
              <i className={offline && !computerAccess ? "" : "cr-ok"} />
              {offline ? portalStatus : portal ? new URL(portal).host : modes[effectiveOptions.mode]}
              {!!tasks && " · " + t(tasks + " 个任务", tasks + " tasks")}
            </small>}
          </div>
        </div>
        <div className="cr-hub-tools">
          {!guestTab && state?.workspaceSupported && state.background !== undefined &&
            <Button disabled={busy} className="cr-shared-chat" aria-label={t("打开共享会话", "Open shared chat")}
              title={t("打开共享会话", "Open shared chat")} onClick={() => void run(() => invoke<void>("show_codexshared_window"))}>
              <MessagesSquare size={16} /><span>{t("打开共享会话", "Open shared chat")}</span>
            </Button>}
          {!guestTab && !settingsPage && !groupPage && !standalone && pairActions}
          {windowControls}
        </div>
        {state && <div className="cr-hub-nav" role="group" aria-label={t("远程管理", "Remote management")}>
          {standalone ? <>
            <Button variant="ghost" aria-pressed={!managing} disabled={busy} onClick={() => selectTab(false)}>
              {t("控制", "Control")}</Button>
            <Button variant="ghost" aria-pressed={managing} disabled={busy}
              onClick={() => { if (!managing) showPanel(group ? "group" : "settings"); }}>
              {t("管理", "Manage")}{pendingMembers + pendingRoutes > 0 && <b>{pendingMembers + pendingRoutes}</b>}</Button>
          </> : <>
          <Button variant="ghost" aria-pressed={!settingsPage && !groupPage && !guestTab} disabled={busy} onClick={() => selectTab(false)}>
            <Smartphone size={16} />{t("我的设备", "My devices")}</Button>
          {group && <Button variant="ghost" aria-pressed={groupPage} disabled={busy} onClick={() => showPanel("group")}>
            <Network size={16} />{t("设备组", "Device group")}{pendingMembers + pendingRoutes > 0 && <b>{pendingMembers + pendingRoutes}</b>}</Button>}
          {!desktopOnly && !native && <Button variant="ghost" aria-pressed={!settingsPage && !groupPage && guestTab} disabled={busy} onClick={() => selectTab(true)}>
            <Users size={16} />{t("游客模式", "Guest mode")}</Button>}
          <Button variant="ghost" aria-pressed={settingsPage} disabled={busy} onClick={() => showPanel("settings")}>
            <Settings2 size={16} />{t("服务设置", "Service settings")}</Button>
          </>}
        </div>}
      </header>}
      {managing ? <div className="cr-workspace cr-devices cr-management">
        <nav className="cr-rail" aria-label={t("管理选项", "Management options")}>
          {group && <Button variant="ghost" aria-pressed={groupPage} onClick={() => showPanel("group")}>
            <Network size={17} />{t("设备组", "Device group")}</Button>}
          <Button variant="ghost" aria-pressed={accessPage} onClick={() => showPanel("access")}>
            <Shield size={17} />{t("访问权限", "Access permissions")}</Button>
          {state?.filesSupported && <Button variant="ghost" aria-pressed={filesPage} onClick={() => showPanel("files")}>
            <Folder size={17} />{t("文件共享", "File sharing")}</Button>}
          {!desktopOnly && !native && <Button variant="ghost" aria-pressed={guestTab} onClick={() => selectTab(true)}>
            <Users size={17} />{t("游客模式", "Guest mode")}</Button>}
          <Button variant="ghost" aria-pressed={settingsPage} onClick={() => showPanel("settings")}>
            <Settings2 size={17} />{t("服务设置", "Service settings")}</Button>
          <Button variant="ghost" aria-pressed={activityPage} onClick={() => showPanel("activity")}>
            <Clock size={17} />{t("最近活动", "Recent activity")}</Button>
        </nav>
        <div className="cr-pane" key={panel ?? "guest"}>{body}</div>
      </div> : body}
    </section>
    {dialog}
  </>;
}
