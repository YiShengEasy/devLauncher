import { locale, t as tr, serviceMessage } from "./locale";
import { Component, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowLeft, Bell, Bot, CircleUserRound, FolderOpen, Folder, FolderClosed, GitBranch, Inbox, MessagesSquare, Monitor, ShieldCheck, SquareTerminal,
  LogOut, Plus, RefreshCw, Search, Star,
} from "lucide-react";
import { api, issue, Unpaired, threadBatch, workBuddyLogin, type Snapshot, type Thread } from "./api";
import { Empty, Notice, relativeTime, statuses } from "./common";
import { canNotify, changeGrant, notificationsOn, toggleNotifications, useSnapshot } from "./sync";
import { Chat } from "./Chat";
import { useFavorites } from "./favorites";
import { Badge, Button, Input, Spin, Switch, Tabs, Tag } from "antd";
import { MobileTheme } from "./MobileTheme";
import { Quota, useQuota } from "./Quota";
import { downloadFiles, size, type FileItem } from "./file-api";
import { Files } from "./Files";
import { QuickUpload, UploadButton } from "./QuickUpload";
import { reserveDesktop, useConnection } from "./transport";
import { ConnectionBadge } from "./ConnectionBadge";
import { DisplayChoices, Preferences, useAppearance } from "./Preferences";
import { ConnectDirectory } from "./ConnectDirectory";
import { DesktopDevices } from "./DesktopDevices";
import { invitation } from "./connect-directory";
import "./mobile.css";
import "./wide.css";

const connectArt = new URL("./connect.svg", import.meta.url).href;
document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";

function readFragment() {
  const fragment = new URLSearchParams(location.hash.slice(1));
  if (location.hash) history.replaceState(null, "", location.pathname);
  return fragment;
}
let initialThread: string | null = null;
if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js").catch(() => {});

function Pair({ initial, connected }: { initial: string; connected: (identity?: string) => void }) {
  const [code, setCode] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function pair() {
    if (busy || !code.trim()) return;
    setBusy(true);
    setError("");
    try {
      const name = /Android/.test(navigator.userAgent) ? "Android" : /iPhone|iPad/.test(navigator.userAgent) ? "iOS" : tr("浏览器", "Browser");
      const grant = await api<{ identity?: string }>("pair", { code: code.trim().toUpperCase(), name });
      if (grant.identity) changeGrant(grant.identity);
      connected(grant.identity);
    } catch (error) {
      setCode("");
      setError(issue(error));
      setBusy(false);
    }
  }
  useEffect(() => {
    if (initial) void pair();
  }, []);
  return <main className="pair">
    <div className="pair-bar"><div className="brand"><img src="/icon.svg" alt="" width="32" height="32" />Codex Remote</div>
      <DisplayChoices compact />
    </div>
    <form onSubmit={event => { event.preventDefault(); void pair(); }}>
      <img className="pair-art" src={connectArt} alt="" width="300" height="148" />
      <h1>{tr("连接你的电脑", "Connect your Mac")}</h1>
      <p>{tr("扫描 Mac 配对页的二维码，或输入页面上的 12 位配对码。", "Scan the QR code on your Mac or enter its 12-character pairing code.")}</p>
      <label htmlFor="code">{tr("配对码", "Pairing code")}</label>
      <Input size="large" id="code" spellCheck={false} className="code" value={code} autoComplete="one-time-code" autoCapitalize="characters"
        placeholder="XXXX XXXX XXXX" disabled={busy} maxLength={18}
        onChange={e => setCode(e.target.value.replace(/[^A-Za-z0-9]/g, "").slice(0, 12).toUpperCase())} />
      {error && <Notice text={error} />}
      <Button block size="large" type="primary" htmlType="submit" loading={busy} disabled={busy || code.length !== 12}>
        {busy ? tr("正在配对…", "Pairing…") : tr("连接电脑", "Connect")}
      </Button>
      <small><ShieldCheck size={15} />{tr("只在你信任的设备上配对。", "Pair only on devices you trust.")}</small>
    </form>
  </main>;
}

const sections = {
  tasks: { title: tr("对话", "Chats"), Icon: MessagesSquare },
  projects: { title: tr("项目", "Projects"), Icon: FolderClosed },
  inbox: { title: tr("消息", "Inbox"), Icon: Inbox },
  desktop: { title: tr("桌面", "Desktop"), Icon: Monitor },
  files: { title: tr("文件", "Files"), Icon: FolderOpen },
  settings: { title: tr("我的", "Me"), Icon: CircleUserRound },
};
const dock = ["tasks", "desktop", "files", "settings"] as const;
type Section = typeof dock[number];
type Tab = "tasks" | "projects" | "inbox";
type Page = { tab: Tab; workbuddy?: boolean; cwd?: string; threadId?: string; create?: boolean; chatKey?: string };
const filters = { all: tr("全部", "All"), active: tr("执行中", "Running"), waiting: tr("待确认", "Pending"), failed: tr("失败", "Failed") };
type Filter = keyof typeof filters;
const priority = (status: string) => status === "waiting" ? 0 : status === "active" ? 1 : 2;

function DeviceSettings({ state, exit, quota, offline, scanned }: {
  scanned: string;
  state: Snapshot; exit: () => void; quota: ReturnType<typeof useQuota>; offline: boolean;
}) {
  const [enabled, setEnabled] = useState(notificationsOn);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setProblem("");
    try { await fn(); } catch (error) { setProblem(issue(error)); } finally { setBusy(false); }
  }
  return <div className="settings">
    <div className="settings-devices"><ConnectDirectory identity={state.identity} scanned={scanned} /></div>
    <div className="settings-options">
    <h2>{tr("显示偏好", "Display")}</h2>
    <DisplayChoices />
    <h2>{tr("连接", "Connection")}</h2>
    <dl className="group">

      <div><dt><Monitor size={17} />{tr("电脑", "Computer")}</dt><dd>{state.host}</dd></div>
      <div><dt>{tr("连接方式", "Network")}</dt><dd><ConnectionBadge offline={offline} /></dd></div>
      <div><dt>{tr("会话服务", "Session mode")}</dt><dd>{state.mode === "shared" ? tr("共享服务", "Shared") : tr("本地服务", "Local")}</dd></div>
      {state.workbuddy && <div><dt>WorkBuddy</dt><dd>{state.workbuddy.error ? tr("暂不可用", "Unavailable") :
        state.readOnly ? tr("只读", "Read-only") : state.workbuddy.ready ? tr("可续聊", "Chat enabled") : tr("待登录", "Sign in")}</dd></div>}
      <div><dt>{tr("设备权限", "Access")}</dt><dd>{state.readOnly ? tr("只读", "Read-only") : tr("可操作", "Full access")}</dd></div>
    </dl>
    {state.canReadQuota && <>
      <h2>{tr("Codex 剩余额度", "Codex quota")}</h2>
      {quota?.length ? <Quota windows={quota} /> : <p>{quota ? tr("暂时无法获取额度，可稍后刷新。", "Quota unavailable. Refresh later.") : tr("正在查询…", "Checking…")}</p>}
    </>}
    {state.workbuddy && <p>{tr("WorkBuddy 积分可在", "Check WorkBuddy credits under Plans and Usage in ")}
      <a href="https://www.workbuddy.cn/" target="_blank" rel="noopener noreferrer">{tr("官网个人中心", "your account")}</a>
      {tr("的「套餐与用量」中查看。", ".")}</p>}
    <h2>{tr("通知", "Notifications")}</h2>
    <div className="setting group">
      <Bell size={18} />{tr("任务提醒", "Task alerts")}
      <Switch aria-label={tr("任务提醒", "Task alerts")} checked={enabled} loading={busy} disabled={!canNotify() || busy}
        onChange={() => run(async () => { await toggleNotifications(); setEnabled(notificationsOn()); })} />
    </div>
    <p>{canNotify() ? tr("页面运行时提醒你确认操作、查看完成或失败的任务。关闭页面或系统暂停浏览器后可能收不到提醒。", "Get approval requests and task results while this page is open. Background tabs may miss alerts.") : tr("需要支持通知的浏览器和安全连接。", "Requires notification support and a secure connection.")}</p>
    <h2>{tr("安装", "Install")}</h2>
    <p>{tr("在手机浏览器菜单选择「添加到主屏幕」或「安装应用」，下次可从桌面打开。", "Choose Add to Home Screen or Install App in your mobile browser.")}</p>
    {problem && <Notice text={problem} />}
    <Button danger block size="large" icon={<LogOut size={17} />} disabled={busy} onClick={() => {
      if (confirm(tr("退出后需要重新配对，电脑上的任务会继续执行。", "Sign out and pair again next time? Desktop tasks will continue."))) {
        void run(async () => { await api("logout", {}, state.identity); exit(); });
      }
    }}>{tr("退出此设备", "Sign out")}</Button>
    </div>
  </div>;
}

function Workspace({ exit, identity, scanned }: { scanned: string; exit: () => void; identity?: string }) {
  const snapshot = useSnapshot(exit, identity);
  const { state, error, refresh, refreshing } = snapshot;
  if (!state) return <div className="center">
    <Spin size="large" spinning={!error} />
    {error ? <><Notice text={error} /><Button disabled={refreshing} onClick={refresh}>{tr("重新连接", "Reconnect")}</Button></> : tr("正在连接…", "Connecting…")}
  </div>;
  return <QuickUpload key={state.identity} state={state} offline={!!error}>
    <Dashboard scanned={scanned} {...snapshot} state={state} exit={exit} />
  </QuickUpload>;
}

function ReceiveFile({ item, identity }: { item: FileItem; identity: string }) {
  const transfer = useRef<AbortController | null>(null);
  const [percent, progress] = useState<number>();
  const [error, setError] = useState("");
  useEffect(() => () => transfer.current?.abort(), []);
  async function receive() {
    if (transfer.current) return transfer.current.abort();
    const controller = transfer.current = new AbortController();
    progress(0);
    setError("");
    try {
      await downloadFiles(identity, [item], controller.signal, progress);
      if (item.receipt) {
        try { await api("drop/received", { ref: item.ref }, identity); }
        catch { setError(tr("已收到文件，回执未送达", "Received. Could not confirm with your Mac.")); }
      }
    } catch {
      if (!controller.signal.aborted) setError(tr("请刷新页面或从 Mac 重新发送", "Refresh or resend from your Mac"));
    } finally {
      transfer.current = null;
      progress(undefined);
    }
  }
  return <section className="group" style={{padding:12}}>
    <div style={{overflowWrap:"anywhere", marginBottom:8}}>{item.name} · {size(item.size)}</div>
    <Button block onClick={receive}>{percent === undefined ? tr("接收 Mac 文件", "Receive from Mac") :
      tr("取消", "Cancel") + " · " + Math.floor(percent) + "%"}</Button>
    {error && <Notice text={error} />}
  </section>;
}

function DesktopPane({ identity, visible, close, openedAt }: {
  identity: string; visible: boolean; close: () => void; openedAt: number;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const start = useRef(openedAt);
  const [viewer, setViewer] = useState<"loading" | "ready" | "failed">("loading");
  const mounted = viewer !== "failed";
  useLayoutEffect(() => mounted ? reserveDesktop(identity) : undefined, [identity, mounted]);
  const [immersive, setImmersive] = useState(false);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const { dark } = useAppearance();
  // The same-origin viewer stays transparent until ready. Apply the skin before
  // revealing it, without replaying the handshake or triggering route probes.
  const applyAppearance = useCallback(() => {
    const root = frame.current?.contentDocument?.documentElement;
    if (root?.dataset.embedded) root.dataset.theme = dark ? "dark" : "silver";
  }, [dark]);
  useLayoutEffect(applyAppearance, [applyAppearance]);
  const route = useConnection().route;
  const p2p = route === "p2p" || route === "direct";
  const lan = route === "lan" || p2p;
  const turn = route === "turn";
  const sync = useCallback(() => {
    frame.current?.contentWindow?.postMessage({
      type: "desktop.visible", visible, lan, p2p, turn, devicesMenu: true,
    }, location.origin);
    // The viewer accepts the first open per document.
    if (visible) frame.current?.contentWindow?.postMessage({
      type: "desktop.open", identity, lan, p2p, turn, openedAt: start.current,
    }, location.origin);
  }, [visible, lan, p2p, turn, identity]);
  useEffect(sync, [sync]);
  useEffect(() => {
    // A hidden viewer must not race chat to reconnect after a handoff.
    if (!visible && route === "reconnecting") close();
  }, [visible, route, close]);
  useEffect(() => {
    if (!visible) setDevicesOpen(false);
    function receive(event: MessageEvent) {
      if (event.origin !== location.origin || !event.source || event.source !== frame.current?.contentWindow) return;
      if (event.data === "desktop.close") close();
      if (event.data?.type === "desktop.immersive") setImmersive(event.data.active === true);
      if (event.data?.type === "desktop.devices" && visible) setDevicesOpen(true);
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [close, visible]);
  return <div className="desktop-modal pane" aria-hidden={!visible} data-immersive={immersive}>
    {viewer !== "failed" && <iframe ref={frame} title={tr("远程桌面", "Remote Desktop")} allowFullScreen
      src={"/desktop/?embedded=1&lang=" + tr("zh", "en")}
      style={viewer === "ready" ? undefined : { opacity: 0 }}
      onLoad={() => {
        setImmersive(false);
        setDevicesOpen(false);
        applyAppearance();
        sync();
        setViewer(frame.current?.contentDocument?.documentElement.dataset.embedded ? "ready" : "failed");
      }} />}
    {viewer === "failed" && visible && <div className="grant-help" role="alert">
      {tr("桌面加载失败，请检查网络。", "Could not load desktop. Check your connection.")}
      <Button onClick={() => {
        start.current = performance.timeOrigin + performance.now();
        setViewer("loading");
      }}>{tr("重试", "Retry")}</Button>
    </div>}
    {viewer === "loading" && visible && <div className="desktop-connecting" role="status">
      <span aria-hidden="true"><Monitor size={28} /></span>
      {tr("正在连接桌面…", "Connecting to desktop…")}
    </div>}
    {visible && devicesOpen && <DesktopDevices identity={identity} close={() => setDevicesOpen(false)} />}
  </div>;
}

function Dashboard({ scanned, selectThreads, applied, state: snapshot, error, refresh, refreshing, revision, refreshEpoch, exit }: ReturnType<typeof useSnapshot> & {
  scanned: string; state: Snapshot; exit: () => void;
}) {
  const [section, setSection] = useState<Section>("tasks");
  useEffect(() => { if (scanned && !snapshot.guest) setSection("settings"); }, [scanned, snapshot.guest]);
  const [desktopWarm, setDesktopWarm] = useState(false);
  const [openedAt, setOpenedAt] = useState(0);
  const closeDesktop = useCallback(() => {
    setDesktopWarm(false);
    setSection(active => active === "desktop" ? "tasks" : active);
  }, []);
  const [current, setPage] = useState<Page>({ tab: "tasks" });
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const guest = snapshot.guest === true;
  const [desktopMedia] = useState(() => matchMedia("(min-width: 1000px) and (min-height: 600px)"));
  const [wide, setWide] = useState(desktopMedia.matches);
  const [projectQuery, setProjectQuery] = useState("");
  const projectSearch = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const update = () => setWide(desktopMedia.matches);
    desktopMedia.addEventListener("change", update);
    return () => desktopMedia.removeEventListener("change", update);
  }, [desktopMedia]);
  const drafts = useRef(new Map<string, { message: string; files: File[] }>());
  const workspace = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Some mobile browsers pan the visual viewport over the layout viewport
    // when a keyboard opens, including for inputs inside the desktop iframe.
    const viewport = window.visualViewport, root = workspace.current;
    if (!viewport || !root) return;
    const fit = () => {
      if (Math.abs(viewport.scale - 1) > 0.01) return;
      root.style.setProperty("--visible-height", viewport.height + "px");
      root.style.setProperty("--visible-top", viewport.offsetTop + "px");
    };
    fit();
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    return () => {
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
    };
  }, [guest]);
  const available = !guest && !!snapshot.workbuddy;
  const filesGrant = guest ? undefined : snapshot.files;
  const page: Page = current.workbuddy && !available ? { tab: current.tab } : current;
  const workbuddy = page.workbuddy && available ? snapshot.workbuddy : undefined;
  const quota = useQuota(snapshot.canReadQuota && !guest && !snapshot.readOnly && (!workbuddy || section === "settings")
    ? snapshot.identity : undefined, refreshEpoch);
  const state = useMemo(() => workbuddy ? {
    ...snapshot, projects: workbuddy.projects, threads: workbuddy.threads, threadPage: workbuddy.threadPage, models: [], requests: [],
  } : snapshot, [snapshot, workbuddy]);
  const { stars, toggle } = useFavorites(state);
  const project = state.projects.find(p => p.cwd === page.cwd);
  const { tab, cwd, threadId, create } = page;
  const leave = useCallback(() => {
    if (state.identity) changeGrant(undefined, state.identity);
    exit();
  }, [exit, state.identity]);
  // History entries must not retain a project path or chat id after a grant
  // changes. Only this mounted dashboard knows how to resolve the page key.
  const pages = useRef(new Map<string, Page>());
  const navigate = useCallback((next: Page, replace = false) => {
    const key = crypto.randomUUID();
    // Notification links carry only a namespaced thread id.
    if (next.threadId?.startsWith("wb:")) next = { ...next, workbuddy: true };
    // Keep the in-memory message mounted when a new chat receives its server ID.
    if (next.create) next = { ...next, chatKey: key };
    pages.current.set(key, next);
    if (replace) history.replaceState(key, "");
    else history.pushState(key, "");
    setPage(next);
    if (!next.threadId && !next.create) {
      setQuery("");
      setFilter("all");
    }
  }, []);
  // A device can lose just WorkBuddy while its Codex grant stays valid.
  // Discard those entries and unmount their chat without dropping a Codex draft.
  useEffect(() => {
    if (available) return;
    for (const id of drafts.current.keys()) if (id.startsWith("wb:")) drafts.current.delete(id);
    for (const [key, entry] of pages.current) if (entry.workbuddy) pages.current.delete(key);
    if (current.workbuddy) navigate({ tab: current.tab }, true);
  }, [available, current, navigate]);
  useEffect(() => {
    navigate({ tab: "tasks" }, true);
    const requested = initialThread;
    initialThread = null;
    if (requested && !guest) navigate({ tab: "tasks", threadId: requested });
    function pop(e: PopStateEvent) {
      setSection("tasks");
      setPage(pages.current.get(e.state) ?? { tab: "tasks" });
      setQuery("");
      setFilter("all");
    }
    function openNotification(e: MessageEvent) {
      if (typeof e.data?.threadId === "string" && e.data.threadId) {
        setSection("tasks");
        navigate({ tab: "tasks", threadId: e.data.threadId });
      }
      refresh();
    }
    window.addEventListener("popstate", pop);
    if (!guest) navigator.serviceWorker?.addEventListener("message", openNotification);
    return () => {
      window.removeEventListener("popstate", pop);
      navigator.serviceWorker?.removeEventListener("message", openNotification);
    };
  }, [navigate, refresh, guest]);

  const meta = state.threadPage;
  const params = new URLSearchParams();
  if (cwd) params.set("cwd", cwd);
  if (query.trim() && (tab !== "projects" || cwd)) params.set("q", query.trim());
  if (tab === "inbox") params.set("filter", "inbox");
  else if (tab === "tasks" && filter !== "all") params.set("filter", filter);
  const selection = meta && params.size ? "&" + params : "";
  const scope = JSON.stringify([!!workbuddy, tab, cwd, selection]);
  const [extra, setExtra] = useState<Thread[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState("");
  const moreRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    setExtra([]);
    setLoadingMore(false);
    setLoadError("");
    const timer = window.setTimeout(() => selectThreads(selection), selection.includes("q=") ? 250 : 0);
    return () => {
      window.clearTimeout(timer);
      moreRequest.current?.abort();
      moreRequest.current = null;
    };
  }, [scope, selection, selectThreads]);

  const prompts = useMemo(() => new Map(state.requests.map(p => [p.threadId, serviceMessage(p.title)])), [state]);
  const threads = useMemo(() => {
    // A thread can move to the live first page while older rows are open.
    const rows = new Map(state.threads.map(t => [t.id, t]));
    for (const row of extra) if (!rows.has(row.id)) rows.set(row.id, row);
    return [...rows.values()]
      .filter(t => !cwd || t.projectCwd === cwd || t.cwd === cwd)
      .map(t => prompts.has(t.id) ? { ...t, status: "waiting" as const } : t)
      .sort((a, b) => priority(a.status) - priority(b.status) || b.updatedAt - a.updatedAt);
  }, [state, extra, cwd, prompts]);
  async function loadNext() {
    if (!meta || moreRequest.current || selection !== applied) return;
    const request = moreRequest.current = new AbortController();
    setLoadingMore(true);
    setLoadError("");
    try {
      const data = await api<Snapshot>("state?limit=" + threadBatch + "&offset=" + threads.length + selection,
        undefined, state.identity, request.signal);
      if (request.signal.aborted || data.identity !== state.identity) return;
      const next = workbuddy ? data.workbuddy : data;
      if (next?.threads.length) setExtra(rows => rows.concat(next.threads));
      else refresh();
    } catch (e) {
      if (!request.signal.aborted) {
        if (e instanceof Unpaired) refresh();
        else setLoadError(issue(e));
      }
    } finally {
      if (moreRequest.current === request) {
        moreRequest.current = null;
        setLoadingMore(false);
      }
    }
  }
  const desktopAllowed = state.desktop && !guest && !state.readOnly;
  useEffect(() => {
    if (!desktopAllowed) setDesktopWarm(false);
    else if (section === "desktop") setDesktopWarm(true);
    if (guest) setSection("tasks");
  }, [desktopAllowed, guest, section]);
  // Tab changes stop capture and input in the viewer. Keep the authenticated
  // channel while using chat or files, with a single idle deadline per absence.
  const awayFromDesktop = desktopWarm && section !== "desktop";
  useEffect(() => {
    if (!awayFromDesktop) return;
    const release = () => setDesktopWarm(false);
    const hide = () => { if (document.hidden) release(); };
    const timer = window.setTimeout(release, 15 * 60_000);
    document.addEventListener("visibilitychange", hide);
    hide();
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [awayFromDesktop]);
  const chat = threadId || (create && (guest || cwd)) ? <Chat key={page.chatKey ?? threadId} threadId={threadId} cwd={cwd}
    drafts={drafts.current}
    quota={<Quota windows={quota} compact />}
    connection={!wide && <ConnectionBadge offline={!!error} chat />} uploadButton={!wide && <UploadButton />}
    state={state} revision={revision} refreshEpoch={refreshEpoch} refresh={refresh} error={error} exit={leave}
    back={() => history.back()} created={id => navigate({ tab, threadId: id, cwd, chatKey: page.chatKey }, true)} /> : null;

  const choosing = !!create && !chat;
  const projects = tab === "projects" && !cwd;
  const heading = guest ? tr("我的对话", "My chats") : choosing ? tr("选择项目", "Choose project") : project?.name || sections[tab].title;
  const find = (text: string) => text.toLowerCase().includes(query.toLowerCase().trim());
  const sortedProjects = [...state.projects].sort((a, b) =>
    Number(stars.includes(b.cwd)) - Number(stars.includes(a.cwd)));
  const matches = sortedProjects.filter(p => find(p.name + " " + p.cwd));
  const startProjects = wide && !chat ? sortedProjects.filter(p =>
    (p.name + " " + p.cwd).toLowerCase().includes(projectQuery.trim().toLowerCase())) : [];
  const names = new Map(state.projects.map(p => [p.cwd, p.name]));
  const filtered = threads.filter(t => find(guest ? t.title : [t.title, t.cwd, t.branch, names.get(t.projectCwd)].join(" ")) && (
    tab === "inbox" ? ["waiting", "completed", "interrupted", "failed"].includes(t.status)
      : filter === "all" || t.status === filter));
  const switchable = available && !cwd && !choosing;
  const searchHint = guest ? tr("搜索对话", "Search chats") : projects ? tr("搜索项目或路径", "Search projects or paths") :
    workbuddy ? tr("搜索会话或项目", "Search sessions or projects") : tr("搜索会话、项目或分支", "Search sessions, projects or branches");
  const showSearch = !guest || !!query || (meta?.counts.all ?? threads.length) > 0;
  const threadRow = (t: Thread) => {
    const name = names.get(t.projectCwd) || t.cwd.split("/").pop();
    const [Icon, label] = statuses[t.status] ?? statuses.unknown;
    return <button key={t.id} className={"thread line " + t.status} aria-current={threadId === t.id ? "true" : undefined}
      onClick={() => threadId !== t.id && navigate({ tab, cwd, workbuddy: page.workbuddy, threadId: t.id }, !!chat)}>
      <span className="symbol"><Icon size={20} /></span>
      <span className="rowbody">
        <span className="spread">
          <strong className="truncate">{t.title || (guest ? tr("新对话", "New chat") : tr("新会话", "New session"))}</strong>
          <time>{relativeTime(t.updatedAt)}</time>
        </span>
        <span className="meta">
          {!guest && (prompts.has(t.id) ? <span className="truncate">{name} · {prompts.get(t.id)}</span> :
            <><Folder size={14} /><span className="truncate">{name}</span>
              {t.branch && <><GitBranch size={14} /><span className="truncate">{t.branch}</span></>}</>)}
          <span className="state-name">{label}</span>
        </span>
      </span>
    </button>;
  };
  const list = <div className="screen dashboard session-list">
    <header>
      <div className="top">
        {switchable ? <div className="providers" role="group" aria-label={tr("会话来源", "Session source")}>
          <Button type="text" icon={<SquareTerminal size={17} />} aria-pressed={!workbuddy}
            onClick={() => workbuddy && navigate({ tab }, true)}>Codex</Button>
          <Button type="text" icon={<Bot size={18} />} aria-pressed={!!workbuddy}
            onClick={() => !workbuddy && navigate({ tab, workbuddy: true }, true)}>WorkBuddy</Button>
        </div> : <div className="brand">
          <span className="logo">{workbuddy ? <Bot size={19} /> : <SquareTerminal size={18} />}</span>
          <span className="truncate">{guest ? tr("游客模式", "Guest mode") : workbuddy ? "WorkBuddy" : state.host}</span>
        </div>}
        <ConnectionBadge offline={!!error} />
        <Button aria-label={tr("刷新", "Refresh")} type="text" className="icon" icon={<RefreshCw size={18} />}
          disabled={refreshing} onClick={refresh} />
        <UploadButton />
      </div>
      {error && <Notice text={error} />}
      <div className="title">
        {(cwd || choosing) && <Button type="text" className="icon back" aria-label={tr("返回", "Back")}
          icon={<ArrowLeft size={22} />} onClick={() => history.back()} />}
        <h1 className="truncate">{heading}</h1>
        {state.readOnly && <Tag>{tr("只读", "Read-only")}</Tag>}
        {!guest && !choosing && !cwd && <Button type="text" className="icon" data-section="projects"
          aria-label={sections.projects.title} title={sections.projects.title} aria-pressed={projects}
          onClick={() => navigate({ tab: projects ? "tasks" : "projects", workbuddy: page.workbuddy }, true)}>
          <FolderClosed size={19} /><span>{sections.projects.title}</span>
        </Button>}
        {!guest && !choosing && !cwd && <Button type="text" className="icon" data-section="inbox"
          aria-label={sections.inbox.title} title={sections.inbox.title} aria-pressed={tab === "inbox"}
          onClick={() => navigate({ tab: tab === "inbox" ? "tasks" : "inbox", workbuddy: page.workbuddy }, true)}>
          <Badge count={state.requests.length} size="small"><Inbox size={19} /></Badge>
        </Button>}
        {!workbuddy && !state.readOnly && !choosing && <Button type="primary" icon={<Plus size={18} />}
          onClick={() => {
            if (wide && !guest && !cwd) {
              setProjectQuery("");
              if (chat || tab !== "tasks") navigate({ tab: "tasks" }, !!chat);
              requestAnimationFrame(() => projectSearch.current?.focus());
            } else navigate(guest ? { tab: "tasks", create: true } : { tab: "projects", cwd, create: true });
          }}>
          {guest ? tr("新对话", "New chat") : tr("新会话", "New session")}</Button>}
      </div>
      {showSearch && <Input type="search" className="search" variant="filled" allowClear autoComplete="off"
        prefix={<Search size={17} />} placeholder={searchHint} aria-label={searchHint}
        value={query} onChange={e => setQuery(e.target.value)} />}
      {!guest && !projects && tab === "tasks" && <Tabs className="filters" activeKey={filter}
        animated={false} tabBarGutter={0} onChange={key => setFilter(key as Filter)}
        items={(Object.keys(filters) as Filter[]).map(key => ({
          key, label: <>{filters[key]}<span className={key} data-status={key === "all" ? undefined : key}>{meta?.counts[key] ?? (key === "all" ? threads.length : threads.filter(t => t.status === key).length)}</span></>,
        }))} />}
    </header>
    <main className="scroll" key={tab + cwd + choosing + !!workbuddy}>
      {!guest && state.drop && <ReceiveFile key={state.drop.ref} identity={state.identity} item={state.drop} />}
      {selection !== applied && !projects ? <div className="busy"><Spin /></div> : guest ? <>
        <p className="guest-note">{tr("这里只显示你用当前浏览器创建的文字对话。退出或清除浏览器数据后，无法找回这些对话。", "Only text chats created here are shown. Signing out or clearing browser data permanently removes access.")}</p>
        {filtered.length === 0 ? <Empty>{query ? tr("没有匹配的对话", "No matching chats") : tr("点击「新对话」开始聊天", "Tap New chat to start")}</Empty> :
          <div className="group">{filtered.map(threadRow)}</div>}
      </> :
        <>
          {tab === "tasks" && <Quota windows={quota} />}
          {workbuddy?.error ? <Notice text={serviceMessage(workbuddy.error)} /> :
            workbuddy && !workbuddy.ready && !state.readOnly && <p className="guest-note">{workBuddyLogin}</p>}
          {projects ? <>
            <h2>{tr("全部项目 ·", "All projects ·")} {matches.length}</h2>
            {matches.length === 0 && <Empty>{query ? tr("没有匹配的项目", "No matching projects") : tr("还没有可用的项目", "No projects available")}</Empty>}
            <div className="group">{matches.map(p => {
              const active = meta ? meta.projects[p.cwd] ?? 0 : threads.filter(t => t.projectCwd === p.cwd && priority(t.status) < 2).length;
              const starred = stars.includes(p.cwd);
              return <div className="line project" key={p.cwd}>
                <button className="project-main" onClick={() => navigate({ ...page, cwd: p.cwd })}>
                  <span className="symbol"><Folder size={20} /></span>
                  <span className="rowbody">
                    <strong className="truncate">{p.name}</strong>
                    <bdi className="truncate path" dir="rtl">{p.cwd}</bdi>
                  </span>
                  {active > 0 && <Tag color="blue" variant="filled">{active}</Tag>}
                </button>
                <Button type="text" className="icon" aria-pressed={starred} aria-label={tr("置顶 ", "Pin ") + p.name}
                  onClick={() => toggle(p.cwd)} icon={<Star size={18} fill={starred ? "currentColor" : "none"} />} />
              </div>;
            })}</div>
          </> : <>
            {tab === "inbox" && <h2>{tr("待确认与任务结果", "Approvals and results")}</h2>}
            {!workbuddy?.error && (filtered.length === 0 ? <Empty>{query ? tr("没有匹配的会话", "No matching sessions") : tab === "inbox" ? tr("暂无消息", "Inbox empty") :
              workbuddy && !threads.length ? tr("暂无可查看的 WorkBuddy 会话", "No WorkBuddy sessions") : tr("暂无任务", "No tasks")}</Empty> :
              <div className="group">{filtered.map(threadRow)}</div>)}
          </>}
        </>}
      {meta && !projects && selection === applied && threads.length < meta.total && <>
        {loadError && <Notice text={loadError} />}
        <Button block type="text" loading={loadingMore} onClick={loadNext}>
          {tr("加载更多", "Load more")} · {threads.length} / {meta.total}
        </Button>
      </>}
    </main>
    {guest && <GuestExit identity={state.identity} exit={leave} />}
  </div>;
  if (guest) return chat ?? list;

  const desktop = section === "desktop";
  const { Icon, title } = sections[section];
  const viewing = desktop && desktopAllowed;
  const canStart = !workbuddy && !state.readOnly;
  return <div className="screen workspace" ref={workspace} data-viewing={!!viewing} data-wide={wide}>
    <div className="workspace-body">
      <div className="pane conversations" aria-hidden={section !== "tasks"}>
        {(!chat || wide) && list}
        {chat}
        {wide && !chat && <section className="session-start">
          <div>
            <div className="host-name"><Monitor size={17} />{state.host}</div>
            <h1>{canStart ? tr("新建会话", "New session") : tr("选择会话", "Choose a session")}</h1>
            {canStart && !cwd && !projects ? <>
              <h2>{tr("选择项目开始对话", "Choose a project to start a chat")}</h2>
              <label className="project-lookup"><Search size={17}/>
                <input type="search" ref={projectSearch} value={projectQuery} onChange={e => setProjectQuery(e.target.value)}
                  aria-label={tr("查找新会话项目", "Find a project for a new session")}
                  placeholder={tr("搜索项目或路径", "Search projects or paths")} />
              </label>
              <div className="project-grid">
                {startProjects.map(p => <button key={p.cwd} onClick={() => navigate({tab:"projects", cwd:p.cwd, create:true})}>
                  {stars.includes(p.cwd) ? <Star size={19}/> : <Folder size={19}/>}
                  <strong className="truncate">{p.name}</strong>
                  <small className="truncate" dir="rtl">{p.cwd}</small>
                </button>)}
              </div>
              {!startProjects.length && <Empty>{tr("没有匹配的项目", "No matching projects")}</Empty>}
            </> : projects ? <p>{tr("在左侧选择项目", "Choose a project on the left")}</p>
              : canStart ? <Button type="primary" icon={<Plus size={18}/>} onClick={() => navigate({tab, cwd, create:true})}>
              {tr("在此项目中新建会话", "Start in this project")}</Button>
              : <p>{tr("从左侧列表打开会话", "Open a session from the list on the left")}</p>}
          </div>
        </section>}
      </div>
      {desktopAllowed && (desktop || desktopWarm) && <DesktopPane identity={snapshot.identity} visible={desktop}
        openedAt={openedAt} close={closeDesktop} />}
      {section !== "tasks" && !viewing &&
        <div className="screen dashboard pane" key={section}>
          <header>
            <div className="top">
              <div className="brand"><span className="logo"><Icon size={19} /></span>{title}</div>
              <ConnectionBadge offline={!!error} />
              <Button aria-label={tr("刷新", "Refresh")} type="text" className="icon" icon={<RefreshCw size={18} />}
                disabled={refreshing} onClick={refresh} />
              <UploadButton />
            </div>
            {error && <Notice text={error} />}
          </header>
          <main className="scroll">
            {section === "settings" ? <DeviceSettings scanned={scanned} state={snapshot} exit={leave} quota={quota} offline={!!error} /> :
              section === "files" && filesGrant ? <Files key={filesGrant.version} identity={snapshot.identity}
                grant={filesGrant} refreshEpoch={refreshEpoch} /> :
              <div className="grant-help">
                <Icon size={32} />
                <p>{desktop ? tr("请在 Mac 的「远程桌面 → 共享本机」中为此设备开启「随时连接」或临时远控。", "On your Mac, open Remote Desktop → Share desktop and allow anytime or temporary access for this device.") :
                    tr("请在电脑端为此设备共享文件夹。", "Share a folder with this device on your computer.")}</p>
              </div>}
          </main>
        </div>}
    </div>
    <nav aria-label={tr("主导航", "Navigation")}>
      {wide && <img src="/icon.svg" alt="Codex Remote" width="38" height="38" />}
      {dock.map(key => {
        const { Icon, title } = sections[key];
        return <Button key={key} data-section={key} type="text" aria-label={title}
          data-granted={key === "desktop" ? !!desktopAllowed : key === "files" ? !!filesGrant : undefined}
          aria-current={key === section ? "page" : undefined}
          onClick={() => {
            if (key === "desktop" && !desktop && desktopAllowed) setOpenedAt(performance.timeOrigin + performance.now());
            if (key === "tasks" && !chat && !choosing && tab !== "tasks") {
              navigate({ tab: "tasks", workbuddy: page.workbuddy }, true);
            }
            setSection(key);
          }}>
          <Badge count={key === "tasks" ? snapshot.requests.length : 0} size="small"><Icon size={22} /></Badge>{title}
        </Button>;
      })}
    </nav>
  </div>;
}

function GuestExit({ identity, exit }: { identity: string; exit: () => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  async function logout() {
    if (busy || !confirm(tr("退出后无法找回本次授权的对话。确定退出游客模式？", "Leave guest mode? You will lose access to these chats."))) return;
    setBusy(true);
    try { await api("logout", {}, identity); exit(); }
    catch (error) {
      if (error instanceof Unpaired) exit();
      else { setProblem(issue(error)); setBusy(false); }
    }
  }
  return <footer className="guest-footer">
    <DisplayChoices compact />
    {problem && <Notice text={problem} />}
    <Button block danger type="text" disabled={busy} icon={<LogOut size={17} />} onClick={logout}>{tr("退出游客模式", "Exit guest mode")}</Button>
  </footer>;
}

function App() {
  const [fragment] = useState(readFragment);
  const [scanned, scanInvite] = useState(() => invitation(fragment.get("connect")));
  const [code, setCode] = useState(() => {
    const pairing = fragment.get("pair");
    initialThread = pairing || scanned ? null : fragment.get("thread");
    fragment.delete("connect");
    return pairing || null;
  });
  const [identity, setIdentity] = useState<string>();
  const exit = useCallback(() => { setIdentity(undefined); scanInvite(""); setCode(""); }, []);
  useEffect(() => {
    function scan() {
      const parts = readFragment();
      const next = parts.get("pair");
      scanInvite(invitation(parts.get("connect")));
      if (next) { initialThread = null; setCode(next); }
    }
    window.addEventListener("hashchange", scan);
    return () => window.removeEventListener("hashchange", scan);
  }, []);
  return code === null ? <Workspace scanned={scanned} exit={exit} identity={identity} /> :
    <Pair key={code} initial={code} connected={id => { setIdentity(id); setCode(null); }} />;
}

class AppBoundary extends Component<{ children: React.ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="center" role="alert">
      {tr("页面显示异常，请重新加载", "The page could not be displayed.")}
      <button onClick={() => location.reload()}>{tr("重新加载", "Reload")}</button>
    </main>;
  }
}

createRoot(document.getElementById("root")!).render(
  <AppBoundary><Preferences><MobileTheme><App /></MobileTheme></Preferences></AppBoundary>
);
