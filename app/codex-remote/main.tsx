import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowLeft, Bell, ChevronRight, Folder, FolderClosed, GitBranch, Inbox, ListTodo,
  LogOut, Plus, RefreshCw, Search, Settings, Star,
} from "lucide-react";
import { api, issue, Unpaired, type Snapshot, type Thread } from "./api";
import { Empty, Notice, relativeTime, StatusLabel } from "./common";
import { canNotify, changeGrant, notificationsOn, toggleNotifications, useSnapshot } from "./sync";
import { Chat } from "./Chat";
import { useFavorites } from "./favorites";
import "./style.css";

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
      const name = /Android/.test(navigator.userAgent) ? "Android" : /iPhone|iPad/.test(navigator.userAgent) ? "iOS" : "浏览器";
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
    <form onSubmit={event => { event.preventDefault(); void pair(); }}>
      <div className="brand"><img src="/icon.svg" width="36" height="36" alt="" />Codex Remote</div>
      <h1>连接你的电脑</h1>
      <p>扫描 Mac 配对页的二维码，或输入页面上的 12 位配对码。</p>
      <label htmlFor="code">配对码</label>
      <input id="code" className="code" value={code} autoComplete="one-time-code" autoCapitalize="characters"
        placeholder="XXXX XXXX XXXX" disabled={busy} maxLength={18}
        onChange={e => setCode(e.target.value.replace(/[^A-Za-z0-9]/g, "").slice(0, 12).toUpperCase())} />
      {error && <Notice text={error} />}
      <button className="primary block" disabled={busy || code.length !== 12}>{busy ? "正在配对…" : "连接电脑"}</button>
      <small>只在你信任的设备上配对。</small>
    </form>
  </main>;
}

const sections = {
  tasks: { title: "任务", Icon: ListTodo },
  projects: { title: "项目", Icon: FolderClosed },
  inbox: { title: "消息", Icon: Inbox },
  settings: { title: "设置", Icon: Settings },
};
type Tab = keyof typeof sections;
type Page = { tab: Tab; cwd?: string; threadId?: string; create?: boolean; chatKey?: string };
const filters = { all: "全部", active: "执行中", waiting: "待确认", failed: "失败" };
type Filter = keyof typeof filters;
const priority = (status: string) => status === "waiting" ? 0 : status === "active" ? 1 : 2;

function DeviceSettings({ state, exit }: { state: Snapshot; exit: () => void }) {
  const [enabled, setEnabled] = useState(notificationsOn);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setProblem("");
    try { await fn(); } catch (error) { setProblem(issue(error)); } finally { setBusy(false); }
  }
  return <div className="settings">
    <h2>连接</h2>
    <dl>
      <div><dt>电脑</dt><dd>{state.host}</dd></div>
      <div><dt>会话服务</dt><dd>{state.mode === "shared" ? "共享服务" : "本地服务"}</dd></div>
      <div><dt>设备权限</dt><dd>{state.readOnly ? "只读" : "可操作"}</dd></div>
    </dl>
    <h2>通知</h2>
    <button className="line" role="switch" aria-checked={enabled} disabled={!canNotify() || busy}
      onClick={() => run(async () => { await toggleNotifications(); setEnabled(notificationsOn()); })}>
      <Bell size={19} />任务提醒<span className="switch" />
    </button>
    <p>{canNotify() ? "页面运行时提醒你确认操作、查看完成或失败的任务。关闭页面或系统暂停浏览器后可能收不到提醒。" : "需要支持通知的浏览器和安全连接。"}</p>
    <h2>安装</h2>
    <p>在手机浏览器菜单选择「添加到主屏幕」或「安装应用」，下次可从桌面打开。</p>
    {problem && <Notice text={problem} />}
    <button className="secondary danger block" disabled={busy} onClick={() => {
      if (confirm("退出后需要重新配对，电脑上的任务会继续执行。")) {
        void run(async () => { await api("logout", {}, state.identity); exit(); });
      }
    }}><LogOut />退出此设备</button>
  </div>;
}

function Workspace({ exit, identity }: { exit: () => void; identity?: string }) {
  const snapshot = useSnapshot(exit, identity);
  const { state, error, refresh, refreshing } = snapshot;
  if (!state) return <div className="center">
    <img src="/icon.svg" alt="" width="42" height="42" />
    {error ? <><Notice text={error} /><button className="secondary" disabled={refreshing} onClick={refresh}>重新连接</button></> : "正在连接…"}
  </div>;
  return <Dashboard key={state.identity} {...snapshot} state={state} exit={exit} />;
}

function Dashboard({ state, error, refresh, refreshing, revision, refreshEpoch, exit }: ReturnType<typeof useSnapshot> & {
  state: Snapshot; exit: () => void;
}) {
  const [page, setPage] = useState<Page>({ tab: "tasks" });
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const { stars, toggle } = useFavorites(state);
  const project = state.projects.find(p => p.cwd === page.cwd);
  const { tab, cwd, threadId, create } = page;
  const guest = state.guest === true;
  const leave = useCallback(() => {
    if (state.identity) changeGrant(undefined, state.identity);
    exit();
  }, [exit, state.identity]);
  // History entries must not retain a project path or chat id after a grant
  // changes. Only this mounted dashboard knows how to resolve the page key.
  const pages = useRef(new Map<string, Page>());
  const navigate = useCallback((next: Page, replace = false) => {
    const key = crypto.randomUUID();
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
  useEffect(() => {
    navigate({ tab: "tasks" }, true);
    const requested = initialThread;
    initialThread = null;
    if (requested && !guest) navigate({ tab: "tasks", threadId: requested });
    function pop(e: PopStateEvent) {
      setPage(pages.current.get(e.state) ?? { tab: "tasks" });
      setQuery("");
      setFilter("all");
    }
    function openNotification(e: MessageEvent) {
      if (e.data?.threadId) navigate({ tab: "tasks", threadId: e.data.threadId });
      refresh();
    }
    window.addEventListener("popstate", pop);
    if (!guest) navigator.serviceWorker?.addEventListener("message", openNotification);
    return () => {
      window.removeEventListener("popstate", pop);
      navigator.serviceWorker?.removeEventListener("message", openNotification);
    };
  }, [navigate, refresh, guest]);

  const prompts = useMemo(() => new Map(state.requests.map(p => [p.threadId, p.title])), [state]);
  const threads = useMemo(() => state.threads
    .filter(t => !cwd || t.projectCwd === cwd || t.cwd === cwd)
    .map(t => prompts.has(t.id) ? { ...t, status: "waiting" as const } : t)
    .sort((a, b) => priority(a.status) - priority(b.status) || b.updatedAt - a.updatedAt), [state, cwd, prompts]);
  if (threadId || (create && (guest || cwd))) return <Chat key={page.chatKey ?? threadId} threadId={threadId} cwd={cwd}
    state={state} revision={revision} refreshEpoch={refreshEpoch} refresh={refresh} error={error} exit={leave}
    back={() => history.back()} created={id => navigate({ tab, threadId: id, cwd, chatKey: page.chatKey }, true)} />;

  const choosing = !!create;
  const projects = tab === "projects" && !cwd;
  const heading = guest ? "我的对话" : choosing ? "选择项目" : project?.name || sections[tab].title;
  const find = (text: string) => text.toLowerCase().includes(query.toLowerCase().trim());
  const matches = state.projects.filter(p => find(p.name + " " + p.cwd)).sort((a, b) =>
    Number(stars.includes(b.cwd)) - Number(stars.includes(a.cwd)));
  const filtered = threads.filter(t => find(guest ? t.title : [t.title, t.cwd, t.branch].join(" ")) && (
    tab === "inbox" ? ["waiting", "completed", "interrupted", "failed"].includes(t.status)
      : filter === "all" || t.status === filter));
  const settings = tab === "settings";
  const threadRow = (t: Thread) => {
    const name = state.projects.find(p => p.cwd === t.projectCwd)?.name || t.cwd.split("/").pop();
    return <button key={t.id} className="thread line" onClick={() => navigate({ ...page, threadId: t.id })}>
      <span className="rowbody">
        <span className="spread">
          <StatusLabel status={t.status} />
          <time>{relativeTime(t.updatedAt)}</time>
        </span>
        <strong className="truncate">{t.title || (guest ? "新对话" : "新会话")}</strong>
        {!guest && <span className="meta">
          {prompts.has(t.id) ? <span className="truncate">{name} · {prompts.get(t.id)}</span> :
            <><Folder size={14} /><span className="truncate">{name}</span>
              {t.branch && <><GitBranch size={14} /><span className="truncate">{t.branch}</span></>}</>}
        </span>}
      </span>
      <ChevronRight size={18} />
    </button>;
  };
  return <div className="screen">
    <header>
      <div className="top">
        <img src="/icon.svg" width="26" height="26" alt="" />
        <span className="truncate">{guest ? "游客模式" : state.host}</span>
        <span className={"connection" + (error ? " offline" : "")}>{error ? "连接中断" : state.readOnly ? "只读" : "在线"}</span>
        <button aria-label="刷新" className="icon" disabled={refreshing} onClick={refresh}><RefreshCw size={18} /></button>
      </div>
      {error && <Notice text={error} />}
      <div className="title">
        {(cwd || choosing) && <button className="icon back" aria-label="返回" onClick={() => history.back()}><ArrowLeft /></button>}
        <h1 className="truncate">{heading}</h1>
        {!settings && !state.readOnly && !choosing && <button className="primary"
          onClick={() => navigate(guest ? { tab: "tasks", create: true } : { tab: "projects", cwd, create: true })}>
          <Plus size={17} />{guest ? "新对话" : "新会话"}</button>}
      </div>
    </header>
    <main className="scroll" key={tab + cwd + choosing}>
      {guest ? <>
        <p className="guest-note">这里只显示你用当前浏览器创建的文字对话。退出或清除浏览器数据后，无法找回这些对话。</p>
        {threads.length > 0 && <label className="search"><Search size={19} />
          <input type="search" autoComplete="off" placeholder="搜索对话" value={query} onChange={e => setQuery(e.target.value)} />
        </label>}
        {filtered.length === 0 && <Empty>{query ? "没有匹配的对话" : "点击「新对话」开始聊天"}</Empty>}
        {filtered.map(threadRow)}
      </> : settings ? <DeviceSettings state={state} exit={leave} /> :
        <>
          <label className="search"><Search size={19} />
            <input type="search" autoComplete="off" placeholder={projects ? "搜索项目或路径" : "搜索会话、项目或分支"}
              value={query} onChange={e => setQuery(e.target.value)} />
          </label>
          {projects ? <>
            <h2>全部项目 · {matches.length}</h2>
            {matches.length === 0 && <Empty>{query ? "没有匹配的项目" : "还没有可用的项目"}</Empty>}
            {matches.map(p => {
              const active = threads.filter(t => t.projectCwd === p.cwd && priority(t.status) < 2).length;
              const starred = stars.includes(p.cwd);
              return <div className="line project" key={p.cwd}>
                <button className="project-main" onClick={() => navigate({ tab, cwd: p.cwd, create })}>
                  <Folder size={21} />
                  <span className="rowbody">
                    <strong className="truncate">{p.name}</strong>
                    <span className="truncate meta" dir="rtl">{p.cwd}</span>
                  </span>
                  {active > 0 && <span className="count">{active}</span>}
                </button>
                <button className="icon" aria-pressed={starred} aria-label={"置顶 " + p.name}
                  onClick={() => toggle(p.cwd)}>
                  <Star size={18} fill={starred ? "currentColor" : "none"} />
                </button>
              </div>;
            })}
          </> : <>
            {tab === "inbox" ? <h2>待确认与任务结果</h2> :
              <div className="filters">{(Object.keys(filters) as Filter[]).map(key =>
                <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
                  {filters[key]} <span>{key === "all" ? threads.length : threads.filter(t => t.status === key).length}</span>
                </button>)}</div>}
            {filtered.length === 0 && <Empty>{query ? "没有匹配的会话" : tab === "inbox" ? "暂无消息" : "暂无任务"}</Empty>}
            {filtered.map(threadRow)}
          </>}
        </>}
    </main>
    {guest ? <GuestExit identity={state.identity} exit={leave} /> : !choosing && <nav>
      {(Object.keys(sections) as Tab[]).map(key => {
        const { Icon, title } = sections[key];
        return <button key={key} aria-current={key === tab ? "page" : undefined}
          onClick={() => navigate({ tab: key }, !cwd)}>
          <Icon size={22} />{title}
          {key === "inbox" && state.requests.length > 0 && <b>{state.requests.length}</b>}
        </button>;
      })}
    </nav>}
  </div>;
}

function GuestExit({ identity, exit }: { identity: string; exit: () => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  async function logout() {
    if (busy || !confirm("退出后无法找回本次授权的对话。确定退出游客模式？")) return;
    setBusy(true);
    try { await api("logout", {}, identity); exit(); }
    catch (error) {
      if (error instanceof Unpaired) exit();
      else { setProblem(issue(error)); setBusy(false); }
    }
  }
  return <footer className="guest-footer">
    {problem && <Notice text={problem} />}
    <button className="block danger" disabled={busy} onClick={logout}><LogOut size={17} />退出游客模式</button>
  </footer>;
}

function App() {
  const [code, setCode] = useState(() => {
    const fragment = readFragment();
    const pairing = fragment.get("pair");
    initialThread = pairing ? null : fragment.get("thread");
    return pairing || null;
  });
  const [identity, setIdentity] = useState<string>();
  const exit = useCallback(() => { setIdentity(undefined); setCode(""); }, []);
  useEffect(() => {
    function scan() {
      const next = readFragment().get("pair");
      if (next) { initialThread = null; setCode(next); }
    }
    window.addEventListener("hashchange", scan);
    return () => window.removeEventListener("hashchange", scan);
  }, []);
  return code === null ? <Workspace exit={exit} identity={identity} /> :
    <Pair key={code} initial={code} connected={id => { setIdentity(id); setCode(null); }} />;
}

createRoot(document.getElementById("root")!).render(<App />);
