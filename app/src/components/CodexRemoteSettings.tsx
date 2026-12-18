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

const modes = { lan: "同一局域网", public: "公网 HTTPS", preview: "本机预览" };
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
      if (!next || (install && !next.installed)) throw Error("直连组件暂不可用");
      setComponent(next);
    } catch (error) {
      setFailure(String(error));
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
  const action = pending === "install" ? "正在安装…" : pending === "check" ? "检测中…" :
    failure ? (component ? "重试安装" : "重新检测") :
    component?.legacy ? "复用已有组件" : "安装直连组件";
  return <section className="cr-acceleration" aria-label="局域网直连加速">
    <div>
      <strong>局域网直连加速</strong>
      <p>{installed ? "个人设备在同一网络下会尝试直连，无法直连时继续使用 HTTPS。" :
        component?.legacy ? "可复用旧版组件。同一网络下，个人设备可通过直连传输文件。" :
        "可选。个人设备在同一网络下可直连，未安装时继续使用公网 HTTPS。"}</p>
    </div>
    <div role="status">
      {installed ? <span className="cr-ok">已安装</span> :
        <Button type="button" density="compact" disabled={!!pending || (!component && !failure)}
          onClick={() => void check(!!component)}>{action}</Button>}
    </div>
    {failure && <p role="alert" className="cr-error">{failure}。公网 HTTPS 仍可使用。</p>}
  </section>;
}

function RemoteChecks() {
  const [expanded, setExpanded] = useState(false);
  return <details className="cr-checks" onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>环境检查与软件下载</summary>
    {expanded && <EnvironmentPanel remoteOnly />}
  </details>;
}

function control<T = Status>(action: string, data: object = {}) {
  return invoke<T>("codex_remote_control", { request: { action, ...data } });
}

function remainingTime(ms: number) {
  const seconds = Math.ceil(ms / 1000);
  return Math.floor(seconds / 60) + " 分 " + String(seconds % 60).padStart(2, "0") + " 秒";
}

function tunnelLabel(frp: Tunnel, now: number) {
  if (frp.state === "online") return "公网隧道已连接";
  if (frp.state === "starting") return "正在连接公网隧道";
  if (frp.state === "stopped") return "公网隧道已停止";
  const seconds = Math.ceil(((frp.nextRetryAt ?? now) - now) / 1000);
  return "公网隧道重连中" + (seconds > 0 ? " · " + seconds + " 秒后重试" : "");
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
  const copied = notice === "已复制网址";
  return <div className="cr-address">
    <code>{origin}</code>
    <div>
      <Button type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(origin); setNotice("已复制网址"); }
        catch { setNotice("请选中网址并手动复制"); }
      }}>
        {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? notice : "复制网址"}
      </Button>
      <Button type="button" onClick={() => void openUrl(origin).catch(() => setNotice("请复制网址后用浏览器打开"))}>
        <ExternalLink size={14} /> 打开网页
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
      {pair && size && <QRCodeSVG title="游客配对二维码" value={pair.url}
        size={size} marginSize={4} role="img" />}
      <div className="cr-instructions">
        <strong>{pair && size ? "请游客扫码配对" : "游客配对"}</strong>
        <p>游客只能新建和续聊自己在此浏览器中的文字对话，无法查看项目或他人的对话。</p>
        {pair && <>
          <PhoneAddress url={url} />
          <div className="cr-code"><span>游客配对码</span><code>{pair.code}</code></div>
          <div className="cr-grant">
            <time dateTime={new Date(pair.expiresAt).toISOString()} role="timer">
              {remainingTime(pair.expiresAt - now)} 后到期
            </time>
          </div>
        </>}
        <p>同一码可在 1 小时内配对多台设备。游客使用本机的 Codex 额度。</p>
      </div>
    </div>
    <div className="cr-guest-actions">
      <Button variant={pair ? "secondary" : "primary"} disabled={busy} onClick={() => change("guestPair")}>
        {pair ? "更换游客码" : "生成游客码"}
      </Button>
      {pair && <Button variant="danger" disabled={busy}
        onClick={() => change("cancelGuestPair")}>停用游客码</Button>}
      {pair && <p>更换或停用后，已配对的游客仍可访问。</p>}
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
      const paths = await open({ title: "选择要共享的文件夹", directory: true, multiple: true });
      if (!paths?.length) return;
      const folders = [...new Set([...grant.folders, ...paths])];
      if (folders.length > 8) return setError("每台设备最多共享 8 个文件夹，请重新选择。");
      setDraft({ ...grant, folders });
    } catch (e) { setError(String(e)); }
    finally { setPicking(false); }
  }
  async function apply(grant: FileAccess) {
    if (locked) return;
    setError("");
    try {
      await save({ ...grant, upload: grant.upload && !device.readOnly });
      setDraft(undefined);
    } catch (e) { setError(String(e)); }
  }
  return <>
    <Button disabled={busy} onClick={() => { setError(""); setDraft(current); }}>
      {enabled ? "管理文件访问" : "开启文件访问"}
    </Button>
    {draft && <Modal className="cr-files" aria-label="文件访问" dismiss={dismiss}>
      <header>
        <strong>文件访问 · {device.name}</strong>
        <p>{new Date(device.createdAt).toLocaleString("zh-CN")} 配对</p>
        <p>这台设备可从外网浏览和下载授权范围内的文件。请只共享可信内容。</p>
      </header>
      <div>
        <Switch label="文件库" checked={draft.library} disabled={locked}
          onCheckedChange={library => setDraft({ ...draft, library })} />
        <p>包含当前和今后收录的文件，排除标记为敏感的文件。</p>
      </div>
      <div>
        <div className="cr-row">
          <b>共享文件夹 · {draft.folders.length}/8</b>
          <Button density="compact" disabled={locked || draft.folders.length >= 8}
            onClick={() => void choose(draft)}><FolderPlus size={14} /> 添加文件夹</Button>
        </div>
        <p>包含所选文件夹及其子文件夹，也包括未收录到文件库的文件。</p>
        {draft.folders.map(path => <div key={path} className="cr-row cr-folder">
          <code>{path}</code>
          <Button variant="ghost" density="compact" disabled={locked} aria-label={"移除 " + path}
            onClick={() => setDraft({ ...draft, folders: draft.folders.filter(item => item !== path) })}>
            <X size={15} />
          </Button>
        </div>)}
      </div>
      <div>
        <Switch label="允许上传到收件夹" checked={!device.readOnly && draft.upload}
          disabled={locked || device.readOnly} onCheckedChange={upload => setDraft({ ...draft, upload })} />
        {device.readOnly ? <p>只读设备无法上传。</p> :
          <p>可浏览、下载并上传文件至 <code>~/Downloads/DevLauncher 收件夹</code>，不会覆盖已有文件。</p>}
      </div>
      {error && <p className="cr-error" role="alert">{error}</p>}
      <footer>
        {enabled && <Button variant="danger" disabled={locked} onClick={() => void apply(noFiles)}>关闭全部文件访问</Button>}
        <Button disabled={locked} onClick={dismiss}>取消</Button>
        <Button variant="primary" disabled={locked || (!draft.library && !draft.folders.length && !draft.upload)}
          onClick={() => void apply(draft)}>保存权限</Button>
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
  const missing = options.mode === "public" && !options.origin.trim() ? "请填写公网 HTTPS 地址" :
    options.mode === "lan" && !options.ip.trim() ? "请填写本机局域网 IPv4 地址" :
    options.mode === "lan" && !(options.cert.trim() && options.key.trim()) ? "请生成或选取证书和私钥" : "";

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
        if (!disposed && seq === sequence.current) setStatusError(String(e));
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
    return perform(task).catch(e => setError(String(e)));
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
      throw Error("请指定独立 frpc 配置，或清空程序路径以使用外部转发");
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
      title: "停用并关闭远程访问？", confirmLabel: "确认关闭",
      message: "将关闭公网隧道，停用登录自启，并注销所有已配对设备。再次使用时需要重新配对。",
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
      title: "允许手机操作 Codex？", tone: "primary", confirmLabel: "生成控制配对码",
      message: "有效期内，任何拿到此码的设备都可以发消息、停止任务和处理审批。限定项目只过滤列表与会话，文件和命令权限仍由本机 Codex 沙箱决定。",
    }))) return;
    await run(async () => {
      if (restricted && !selected.length) throw Error("请选择需要授权的项目");
      setStatus(await control("pair", { readOnly: scope.readOnly, projects: restricted ? selected : [] }));
      if (pairOptions.current) pairOptions.current.open = false;
      setNow(Date.now());
    });
  }

  async function setWorkBuddyAccess(device: Service["devices"][number]) {
    const enabled = !device.workbuddy;
    const paired = device.name + "（" + new Date(device.createdAt).toLocaleString("zh-CN") + " 配对）";
    const scope = device.readOnly
      ? "这台设备只有查看权限。"
      : "在 Mac 上登录 CodeBuddy 后，这台设备还能用文字续聊，消耗所登录账号的额度。";
    if (!(await confirm({
      title: enabled ? "允许访问 WorkBuddy？" : "关闭 WorkBuddy 访问？",
      message: enabled
        ? paired + " 能查看本机全部 WorkBuddy 会话，可能包含敏感信息。" + scope
        : paired + " 将无法再访问 WorkBuddy。Codex 配对和权限保持不变。",
      confirmLabel: enabled ? "允许访问" : "关闭访问",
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
      })}>选取</Button>
    </div>;
  }

  const pairForm = state && (
    <fieldset className="cr-permissions" disabled={busy}>
      <div className="cr-tabs" role="group" aria-label="设备权限">
        <Button aria-pressed={scope.readOnly} onClick={() => setScope({ ...scope, readOnly: true })}>只读</Button>
        <Button aria-pressed={!scope.readOnly} onClick={() => setScope({ ...scope, readOnly: false })}>可操作</Button>
      </div>
      <div className="cr-row">
        <label className="cr-check">
          <Input type="checkbox" checked={restricted} onChange={e => setRestricted(e.target.checked)} />
          {restricted ? "仅限选中项目" : "限制项目（默认全部）"}
        </label>
        {restricted && <Button disabled={busy} onClick={() => void run(async () => setStatus(await control("refresh")))}>刷新项目</Button>}
      </div>
      {restricted && <div className="cr-projects">
        {state.projects.length === 0 && <p>暂未读取到项目</p>}
        {state.projects.map(({ name, cwd }) => <label key={cwd} className="cr-check" title={cwd}>
          <Input type="checkbox" checked={scope.projects.includes(cwd)} onChange={e => setScope({
            ...scope, projects: e.target.checked ? [...scope.projects, cwd] : scope.projects.filter(path => path !== cwd),
          })} />
          <span>{name}<small>{cwd}</small></span>
        </label>)}
      </div>}
      <Button variant="primary" disabled={busy || (restricted && !selected.length)}
        onClick={() => void createPair()}>{pair ? "替换配对码" : "生成配对码"}</Button>
    </fieldset>
  );

  return <>
    <section className="codex-remote" aria-label="Codex 远程访问">
      {!standalone && <Button className="cr-open-window" disabled={busy}
        onClick={() => void run(() => invoke<void>("show_codexremote_window"))}>
        <SquareArrowOutUpRight size={14} /> 在独立窗口打开
      </Button>}
      {isMacPlatform() && <RemoteChecks />}
      {showBackground && <section className="cr-background" aria-label="后台公网访问">
        <div className="cr-top">
          <div>
            <strong role="status" className={state?.frp?.state === "online" ? "cr-ok" : ""}>
              {transition === "enable" ? "正在开启后台服务…" : transition === "disable" ? "正在停用后台服务…" :
                !independent ? "后台公网访问" : !state ? "正在连接后台服务" :
                state.background ? "后台服务运行中" : "独立服务运行中"}
            </strong>
            <p>{background.installed
              ? "登录 Mac 后自动启动，退出 DevLauncher 后继续运行。"
              : independent ? "正在管理已启动的独立服务。尚未开启登录自启。" :
              "登录 Mac 后自动启动，使用本机专用 FRP 配置。退出 DevLauncher 后继续运行。"}</p>
            {!independent && preset?.origin && <code>{preset.origin}</code>}
          </div>
          <div className="cr-service-actions">
            {!background.installed && <Button variant="primary" disabled={busy || cannotSwitch}
              onClick={() => void configureBackground(true)}>开启登录自启</Button>}
            {independent && <Button variant="danger" disabled={busy || tasks > 0}
              onClick={() => void configureBackground(false)}>停用并关闭</Button>}
          </div>
        </div>
        {state?.frp && <div className="cr-tunnel">
          <span className={state.frp.state === "online" ? "cr-ok" : ""}>FRP · {tunnelLabel(state.frp, now)}</span>
          <span>{tasks ? "有任务正在执行或等待确认" : "后台服务空闲"}</span>
          {state.frp.error && <p className="cr-error">{state.frp.error}</p>}
        </div>}
        {tasks > 0 && <p>请先处理待审批请求并等待任务结束，再切换或关闭服务。</p>}
        {!background.installed && hasDevices && <p>开启登录自启前，请先让手机退出或在下方撤销设备授权。</p>}
        {independent && !state && !status.error && <p>服务正在启动或恢复，连接成功后会自动显示配对设置。</p>}
      </section>}
      {!independent && (!status || running) && <div className="cr-top">
        <div>
          <strong role="status" className={state ? "cr-ok" : ""}>
            {!status ? "正在读取服务状态" :
              status.stopping ? "正在关闭" : !state ? "正在连接本机 Codex" : "本机服务已启动"}
          </strong>
          <p>{state
            ? modes[effectiveOptions.mode] + (effectiveOptions.mode === "public" && effectiveOptions.frpcConfig ? " · 已启动 frpc 进程" : "")
            : "服务随 DevLauncher 退出而关闭，手机断开不会自动停止任务。"}</p>
        </div>
        {running && <Button variant="danger" disabled={busy || status.stopping}
          onClick={() => void run(async () => setStatus(await control("stop")))}>关闭服务</Button>}
      </div>}
      {(error || statusError || status?.error) && <p className="cr-error" role="alert">{error || statusError || status?.error}</p>}

      {status && !running && <fieldset disabled={busy}>
        <div>
          <strong>{showBackground ? "手动启动" : "选择连接方式"}</strong>
          <p>开启服务时会检查运行环境。请先登录 Codex，再用手机扫码配对。</p>
        </div>
        <div className="cr-tabs" aria-label="连接方式" role="group">
          {Object.entries(modes).map(([mode, label]) => <Button key={mode} aria-pressed={mode === options.mode}
            onClick={() => change({ mode: mode as Options["mode"] })}>{label}</Button>)}
        </div>
        {options.mode === "public" && <>
          <div className="cr-row">
            <label htmlFor="cr-origin">公网入口</label>
            <Input id="cr-origin" value={options.origin} onChange={e => change({ origin: e.target.value })}
              placeholder="https://codex.example.com" spellCheck={false} />
          </div>
          <p>{hasFrpc ? "将使用下方的 frpc 配置。" : "已有外部转发时，只填 HTTPS 域名。"}
            将请求转发到 <code>http://127.0.0.1:{options.port}</code>，保留 Host 和 Origin。只使用可信的中转服务。</p>
          {preset && <div className="cr-top">
            <p>已找到本机 Codex 专用 FRP 配置</p>
            <Button disabled={presetSelected} onClick={() => change({ port: defaultOptions.port, ...preset, origin: preset.origin || options.origin })}>
              {presetSelected ? "已选用本机配置" : "使用本机配置"}
            </Button>
          </div>}
          <details open={!presetSelected && hasFrpc}>
            <summary>高级 · 托管独立 frpc 进程{hasFrpc ? "（已配置）" : "（可选）"}</summary>
            {pathInput("frpcConfig", "配置文件", "选择专用的 frpc.toml 或 frpc.ini")}
            {pathInput("frpc", "frpc 程序", "自动从 PATH 查找")}
            <p>已在外部运行转发时，两项均留空。选定配置后，程序和该配置中的所有隧道将随服务启停。</p>
          </details>
        </>}
        {options.mode === "lan" && <>
          <div className="cr-row">
            <label htmlFor="cr-ip">本机 IPv4</label>
            <Input id="cr-ip" value={options.ip} placeholder="192.168.1.8" onChange={e => change({ ip: e.target.value })} />
            <Button disabled={!options.ip} onClick={() => void run(async () => {
              const next = await control<Certificate>("certificate", { ip: options.ip.trim() });
              const updated = { ca: next, options: { ...options, cert: next.cert, key: next.key } };
              setSettings(updated);
              save(updated);
            })}>生成 30 天证书</Button>
          </div>
          {/(未找到 openssl|请安装 OpenSSL 3)/i.test(error) && <div><DependencyHelp id="openssl" /></div>}
          <p>手机和电脑连接同一局域网。用 OpenSSL 3 生成证书后，需在手机上信任公钥证书。也可选取与此 IP 匹配的可信证书。</p>
          <details open={!generated && !!(options.cert || options.key)}>
            <summary>{generated ? "已生成本机证书" : "已有 PEM 证书"}</summary>
            {pathInput("cert", "服务器证书", "含服务器证书及所需证书链")}
            {pathInput("key", "服务器私钥", "私钥只保留在本机")}
          </details>
        </>}
        {options.mode === "preview" && <p>仅本机浏览器可用，适合先检查会话和授权。手机访问请选择局域网或公网。</p>}
        <details open={!!options.codex || options.port !== defaultOptions.port}>
          <summary>高级 · 服务端口与 Codex 程序</summary>
          <div className="cr-row">
            <label htmlFor="cr-port">服务端口</label>
            <Input id="cr-port" type="number" min="1" max="65535" value={options.port || ""}
              onChange={e => change({ port: Number(e.target.value) })} />
          </div>
          {pathInput("codex", "Codex 程序", "自动查找桌面应用内置的 Codex")}
        </details>
        {requirements.length > 0 && <div className="cr-requirements" role="status">
          <strong>启动前需要完成以下安装或升级</strong>
          {requirements.map(item => <div key={item.id}>
            <span>{item.id === "node" ? "Node.js 22.13+" : "Codex"} · {item.detail}</span>
            <DependencyHelp id={item.id} />
          </div>)}
          {requirements.some(item => item.id === "codex") && <p>已有 Codex CLI？可在上方高级设置中选择程序路径。</p>}
        </div>}
        <div className="cr-start">
          <p id="cr-start-hint">{missing || (requirements.length ? "完成安装后，点击右侧按钮重新检查并启动。" : "退出 DevLauncher 时，手动开启的服务会关闭。")}</p>
          <Button variant="primary" disabled={!!missing || busy} aria-describedby="cr-start-hint"
            onClick={() => void run(start)}>{requirements.length ? "重新检查并启动" : "开启服务"}</Button>
        </div>
      </fieldset>}

      {isMacPlatform() && <LanAcceleration visible={!!status && (independent || effectiveOptions.mode === "public")} />}
      {!independent && effectiveOptions.mode === "lan" && generated && <details open={!running}>
        <summary>在手机上信任此局域网证书</summary>
        <p>仅将 <code>{ca.name}</code> 通过可信渠道传到手机，核对下方 SHA-256 指纹。请勿传输服务器私钥。停止使用后请移除证书。</p>
        <p>Android 在系统设置中搜索“安装 CA 证书”。iPhone 安装描述文件后，在“设置 → 通用 → 关于本机 → 证书信任设置”中确认。</p>
        <code>{ca.fingerprint}</code>
        <Button onClick={() => void run(() => control<void>("showCertificates"))}>打开公钥证书目录</Button>
      </details>}
      {state && <>
        <div className="cr-tabs cr-audience" role="group" aria-label="配对类型">
          <Button aria-pressed={!guestTab} disabled={busy} onClick={() => selectTab(false)}>我的设备</Button>
          <Button aria-pressed={guestTab} disabled={busy} onClick={() => selectTab(true)}>游客模式</Button>
        </div>
        {guestTab ? (
          state.guestSupported !== true ? <div className="cr-instructions" role="status">
            <strong>当前服务不支持游客模式</strong>
            <p>请更新远程服务。使用后台服务时，请在任务完成后停用，再从新版 DevLauncher 开启登录自启。停用会注销所有已配对设备。</p>
          </div> : invalidGuestCode ? <p className="cr-error" role="alert">游客码异常，已隐藏。请检查远程服务版本。</p> :
          <GuestPairing url={state.url} pair={guestPair} busy={busy} now={now} size={qrSize}
            change={action => void run(async () => {
              setStatus(await control(action));
              setNow(Date.now());
            })} />
        ) : <>
          <div className={"cr-access" + (pair && qrSize ? " cr-with-qr" : "")}>
            {pair && qrSize && <QRCodeSVG title="手机配对二维码" value={pair.url}
              size={qrSize} marginSize={4} role="img" />}
            <div className="cr-instructions">
              {state.workspaceSupported && state.background !== undefined &&
                <Button type="button" disabled={busy} onClick={() => void run(() => invoke<void>("show_codexshared_window"))}>
                  打开共享会话
                </Button>}
              <strong>{preview ? "本机预览" : pair ? "用手机扫码配对" : "手机访问网址"}</strong>
              <PhoneAddress key={state.url} url={state.url} />
              {pair && <>
                <div className="cr-code">
                  <span>{preview ? "输入配对码" : "手动配对码"}</span>
                  <code>{pair.code}</code>
                </div>
                <div className="cr-grant">
                  <span>{pair.readOnly ? "只读" : "可操作"} · {pair.projects?.length ? pair.projects.length + " 个项目" : "全部项目"}</span>
                  <time dateTime={new Date(pair.expiresAt).toISOString()} role="timer">
                    {remainingTime(pair.expiresAt - now)} 后{pair.autoRenew ? "自动换码" : "到期"}
                  </time>
                </div>
                <p>有效期内可多次配对。请勿转发二维码或配对码。</p>
              </>}
              {!pair && <p>{preview ? "生成配对码后，在本机浏览器中输入。" : "已配对的手机可以直接访问。新设备请先在下方生成配对码。"}</p>}
            </div>
          </div>
          {pair ? <div className="cr-pair-actions">
            <details ref={pairOptions}>
              <summary>更换配对码与权限</summary>
              <p>替换后旧码失效，已配对设备的权限保持不变。</p>
              {pairForm}
            </details>
            <Button variant="danger" disabled={busy}
              onClick={() => void run(async () => setStatus(await control("cancelPair")))}>停用配对码</Button>
          </div> : <div className="cr-pair-new">
            <strong>配对新设备</strong>
            {pairForm}
          </div>}
          {state.workbuddySupported ? <section className="cr-workbuddy" aria-label="WorkBuddy">
            <div className="cr-workbuddy-header">
              <strong>WorkBuddy</strong>
              <span className={state.workbuddyReady ? "cr-ok" : ""} role="status">
                {state.workbuddyReady ? "已配置文字续聊" : "仅可查看"}
              </span>
              <div className="cr-row">
                <Button disabled={busy} onClick={() => void run(() => control<void>("workbuddyLogin"))}>
                  {state.workbuddyReady ? "重新登录 CodeBuddy" : "登录 CodeBuddy"}
                </Button>
                <Button disabled={busy} onClick={() => void run(async () => setStatus(await control("refresh")))}>
                  刷新状态
                </Button>
              </div>
            </div>
            <p>在下方为拥有全部项目权限的个人设备单独开启。只读设备可查看本机全部会话，可操作设备还可文字续聊。</p>
            <p>{state.workbuddyReady
              ? "在电脑上重新打开会话即可看到手机消息。请避免两端同时发送。"
              : "首次登录会在 Mac 上安装独立的 CodeBuddy CLI。请按终端提示完成登录，再点击「刷新状态」。"}</p>
          </section> : independent && state.workbuddySupported === undefined &&
            <p>更新本机远程服务后可为个人设备开启 WorkBuddy。</p>}
        </>}
        <div className="cr-devices">
          <strong>{guestTab ? "已授权游客设备" : "已授权设备"} · {devices.length}</strong>
          {!guestTab && state.filesSupported && <p>文件互传需为「全部项目」的个人设备单独开启文件访问。上传到电脑还需选择「可操作」，并允许上传到收件夹。</p>}
          <p>{state.background ? "设备授权有效期为 7 天。后台服务自动恢复时保留授权，手动停用会注销所有设备。"
            : "设备授权有效期为 7 天，重启服务后需重新配对。"}</p>
          {!devices.length && <p>{guestTab ? "还没有游客配对。" : "还没有已配对的设备。"}</p>}
          {devices.map(device => <div className="cr-top" key={device.id}>
            <div>
              <b>{device.name}</b> · {device.guest ? "游客 · 仅自己的对话" : <>
                {device.readOnly ? "只读" : "可操作"} · {device.projects?.length ? device.projects.length + " 个项目" : "全部项目"}
              </>}
              <p>{new Date(device.createdAt).toLocaleString("zh-CN")} 配对</p>
              {state.filesSupported && !device.guest && !device.projects?.length && device.files &&
                <p className="cr-ok">{[
                  device.files.library && "文件库",
                  device.files.folders.length > 0 && device.files.folders.length + " 个共享文件夹",
                  device.files.upload && !device.readOnly && "收件夹可上传",
                ].filter(Boolean).join(" · ")}</p>}
            </div>
            {state.workbuddySupported && !device.guest && device.projects?.length === 0 &&
              <Button disabled={busy} onClick={() => void setWorkBuddyAccess(device)}>
                {device.workbuddy ? "关闭 WorkBuddy" : "开启 WorkBuddy"}
              </Button>}
            {state.filesSupported && !device.guest && device.projects?.length === 0 &&
              <FilePermissions key={JSON.stringify([device.readOnly, device.files])} device={device} busy={busy}
                save={({ library, folders, upload }) => perform(async () => {
                  setStatus(await control("files", { id: device.id, library, folders, upload }));
                })} />}
            <Button variant="danger" disabled={busy} onClick={async () => {
              const consequence = device.guest
                ? "该游客将无法再访问原有对话。" + (guestPair ? "当前游客码也会停用。" : "")
                : "需要重新配对才能访问。" + (pair ? "当前配对码也会停用。" : "");
              if (await confirm({ title: "撤销设备授权？", message: device.name + " · " + consequence, confirmLabel: "撤销授权" })) {
                void run(async () => setStatus(await control("revoke", { id: device.id })));
              }
            }}>撤销</Button>
          </div>)}
        </div>
        {!guestTab && <p className="cr-mode">{state.mode === "shared"
          ? "已连接共享服务，可实时控制此实例托管的任务。"
          : state.workspaceSupported && state.background !== undefined
            ? "在「共享会话」或手机发起任务，两端都能追加指令、停止和审批。原生 Codex 独占时仅支持排队。"
            : "独立服务可续聊历史会话。桌面任务可排队追加，手机发起的任务可实时控制。"}</p>}
      </>}
    </section>
    {dialog}
  </>;
}
