import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowLeft, Bell, Bot, FolderOpen, Folder, FolderClosed, GitBranch, Inbox, ListTodo, Monitor, ShieldCheck, SquareTerminal,
  LogOut, Plus, RefreshCw, Search, Settings, Star,
} from "lucide-react";
import { api, issue, Unpaired, workBuddyLogin, type Snapshot, type Thread } from "./api";
import { Empty, Notice, relativeTime, statuses } from "./common";
import { canNotify, changeGrant, notificationsOn, toggleNotifications, useSnapshot } from "./sync";
import { Chat } from "./Chat";
import { useFavorites } from "./favorites";
import { Badge, Button, Input, Spin, Switch, Tabs, Tag } from "antd";
import { MobileTheme } from "./MobileTheme";
import { Quota, useQuota } from "./Quota";
import { Files } from "./Files";
import { QuickUpload, UploadButton } from "./QuickUpload";
import { ConnectionBadge } from "./ConnectionBadge";
import "./mobile.css";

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
      <div className="brand"><span className="logo"><SquareTerminal /></span>Codex Remote</div>
      <h1>连接你的电脑</h1>
      <p>扫描 Mac 配对页的二维码，或输入页面上的 12 位配对码。</p>
      <label htmlFor="code">配对码</label>
      <Input size="large" id="code" spellCheck={false} className="code" value={code} autoComplete="one-time-code" autoCapitalize="characters"
        placeholder="XXXX XXXX XXXX" disabled={busy} maxLength={18}
        onChange={e => setCode(e.target.value.replace(/[^A-Za-z0-9]/g, "").slice(0, 12).toUpperCase())} />
      {error && <Notice text={error} />}
      <Button block size="large" type="primary" htmlType="submit" loading={busy} disabled={busy || code.length !== 12}>
        {busy ? "正在配对…" : "连接电脑"}
      </Button>
      <small><ShieldCheck size={15} />只在你信任的设备上配对。</small>
    </form>
  </main>;
}

const sections = {
  tasks: { title: "任务", Icon: ListTodo },
  projects: { title: "项目", Icon: FolderClosed },
  inbox: { title: "消息", Icon: Inbox },
  files: { title: "文件", Icon: FolderOpen },
  settings: { title: "设置", Icon: Settings },
};
type Tab = keyof typeof sections;
type Page = { tab: Tab; workbuddy?: boolean; cwd?: string; threadId?: string; create?: boolean; chatKey?: string };
const filters = { all: "全部", active: "执行中", waiting: "待确认", failed: "失败" };
type Filter = keyof typeof filters;
const priority = (status: string) => status === "waiting" ? 0 : status === "active" ? 1 : 2;

function DeviceSettings({ state, exit, quota, offline }: {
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
    <h2>连接</h2>
    <dl className="group">
      <div><dt><Monitor size={17} />电脑</dt><dd>{state.host}</dd></div>
      <div><dt>连接方式</dt><dd><ConnectionBadge offline={offline} /></dd></div>
      <div><dt>会话服务</dt><dd>{state.mode === "shared" ? "共享服务" : "本地服务"}</dd></div>
      {state.workbuddy && <div><dt>WorkBuddy</dt><dd>{state.workbuddy.error ? "暂不可用" :
        state.readOnly ? "只读" : state.workbuddy.ready ? "可续聊" : "待登录"}</dd></div>}
      <div><dt>设备权限</dt><dd>{state.readOnly ? "只读" : "可操作"}</dd></div>
    </dl>
    {state.canReadQuota && <>
      <h2>Codex 剩余额度</h2>
      {quota?.length ? <Quota windows={quota} /> : <p>{quota ? "暂时无法获取额度，可稍后刷新。" : "正在查询…"}</p>}
    </>}
    {state.workbuddy && <p>WorkBuddy 积分可在
      <a href="https://www.workbuddy.cn/" target="_blank" rel="noopener noreferrer">官网个人中心</a>
      的「套餐与用量」中查看。</p>}
    <h2>通知</h2>
    <div className="setting group">
      <Bell size={18} />任务提醒
      <Switch aria-label="任务提醒" checked={enabled} loading={busy} disabled={!canNotify() || busy}
        onChange={() => run(async () => { await toggleNotifications(); setEnabled(notificationsOn()); })} />
    </div>
    <p>{canNotify() ? "页面运行时提醒你确认操作、查看完成或失败的任务。关闭页面或系统暂停浏览器后可能收不到提醒。" : "需要支持通知的浏览器和安全连接。"}</p>
    <h2>安装</h2>
    <p>在手机浏览器菜单选择「添加到主屏幕」或「安装应用」，下次可从桌面打开。</p>
    {problem && <Notice text={problem} />}
    <Button danger block size="large" icon={<LogOut size={17} />} disabled={busy} onClick={() => {
      if (confirm("退出后需要重新配对，电脑上的任务会继续执行。")) {
        void run(async () => { await api("logout", {}, state.identity); exit(); });
      }
    }}>退出此设备</Button>
  </div>;
}

function Workspace({ exit, identity }: { exit: () => void; identity?: string }) {
  const snapshot = useSnapshot(exit, identity);
  const { state, error, refresh, refreshing } = snapshot;
  if (!state) return <div className="center">
    <Spin size="large" spinning={!error} />
    {error ? <><Notice text={error} /><Button disabled={refreshing} onClick={refresh}>重新连接</Button></> : "正在连接…"}
  </div>;
  return <QuickUpload key={state.identity} state={state} offline={!!error}>
    <Dashboard {...snapshot} state={state} exit={exit} />
  </QuickUpload>;
}

function Dashboard({ state: snapshot, error, refresh, refreshing, revision, refreshEpoch, exit }: ReturnType<typeof useSnapshot> & {
  state: Snapshot; exit: () => void;
}) {
  const [current, setPage] = useState<Page>({ tab: "tasks" });
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const guest = snapshot.guest === true;
  const available = !guest && !!snapshot.workbuddy;
  const filesGrant = guest ? undefined : snapshot.files;
  const page: Page = current.tab === "files" && !filesGrant ? { tab: "tasks" } : current.workbuddy && !available ? { tab: current.tab } : current;
  const workbuddy = page.workbuddy && available ? snapshot.workbuddy : undefined;
  const quota = useQuota(snapshot.canReadQuota && !guest && !snapshot.readOnly && (!workbuddy || page.tab === "settings")
    ? snapshot.identity : undefined, refreshEpoch);
  const state = useMemo(() => workbuddy ? {
    ...snapshot, projects: workbuddy.projects, threads: workbuddy.threads, models: [], requests: [],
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
  useEffect(() => {
    if (!filesGrant && current.tab === "files") navigate({ tab: "tasks" }, true);
  }, [filesGrant, current.tab, navigate]);
  // A device can lose just WorkBuddy while its Codex grant stays valid.
  // Discard those entries and unmount their chat without dropping a Codex draft.
  useEffect(() => {
    if (available) return;
    for (const [key, entry] of pages.current) if (entry.workbuddy) pages.current.delete(key);
    if (current.workbuddy) navigate({ tab: current.tab }, true);
  }, [available, current, navigate]);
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
      if (typeof e.data?.threadId === "string" && e.data.threadId) navigate({ tab: "tasks", threadId: e.data.threadId });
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
    quota={<Quota windows={quota} compact />}
    connection={<ConnectionBadge offline={!!error} chat />} uploadButton={<UploadButton />}
    state={state} revision={revision} refreshEpoch={refreshEpoch} refresh={refresh} error={error} exit={leave}
    back={() => history.back()} created={id => navigate({ tab, threadId: id, cwd, chatKey: page.chatKey }, true)} />;

  const choosing = !!create;
  const projects = tab === "projects" && !cwd;
  const heading = guest ? "我的对话" : choosing ? "选择项目" : project?.name || sections[tab].title;
  const find = (text: string) => text.toLowerCase().includes(query.toLowerCase().trim());
  const matches = state.projects.filter(p => find(p.name + " " + p.cwd)).sort((a, b) =>
    Number(stars.includes(b.cwd)) - Number(stars.includes(a.cwd)));
  const names = new Map(state.projects.map(p => [p.cwd, p.name]));
  const filtered = threads.filter(t => find(guest ? t.title : [t.title, t.cwd, t.branch, names.get(t.projectCwd)].join(" ")) && (
    tab === "inbox" ? ["waiting", "completed", "interrupted", "failed"].includes(t.status)
      : filter === "all" || t.status === filter));
  const files = tab === "files";
  const settings = tab === "settings";
  const switchable = available && !cwd && !choosing && !settings && !files;
  const searchHint = guest ? "搜索对话" : projects ? "搜索项目或路径" :
    workbuddy ? "搜索会话或项目" : "搜索会话、项目或分支";
  const showSearch = !files && !settings && (!guest || threads.length > 0);
  const threadRow = (t: Thread) => {
    const name = names.get(t.projectCwd) || t.cwd.split("/").pop();
    const [Icon, label] = statuses[t.status] ?? statuses.unknown;
    return <button key={t.id} className={"thread line " + t.status} onClick={() => navigate({ ...page, threadId: t.id })}>
      <span className="symbol"><Icon size={20} /></span>
      <span className="rowbody">
        <span className="spread">
          <strong className="truncate">{t.title || (guest ? "新对话" : "新会话")}</strong>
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
  return <div className="screen dashboard">
    <header>
      <div className="top">
        {switchable ? <div className="providers" role="group" aria-label="会话来源">
          <Button type="text" icon={<SquareTerminal size={17} />} aria-pressed={!workbuddy}
            onClick={() => workbuddy && navigate({ tab }, true)}>Codex</Button>
          <Button type="text" icon={<Bot size={18} />} aria-pressed={!!workbuddy}
            onClick={() => !workbuddy && navigate({ tab, workbuddy: true }, true)}>WorkBuddy</Button>
        </div> : <div className="brand">
          <span className="logo">{files ? <FolderOpen size={18} /> : workbuddy ? <Bot size={19} /> : <SquareTerminal size={18} />}</span>
          <span className="truncate">{guest ? "游客模式" : files ? state.host : workbuddy ? "WorkBuddy" : state.host}</span>
        </div>}
        <ConnectionBadge offline={!!error} />
        <Button aria-label="刷新" type="text" className="icon" icon={<RefreshCw size={18} />}
          disabled={refreshing} onClick={refresh} />
        <UploadButton />
      </div>
      {error && <Notice text={error} />}
      <div className="title">
        {(cwd || choosing) && <Button type="text" className="icon back" aria-label="返回"
          icon={<ArrowLeft size={22} />} onClick={() => history.back()} />}
        <h1 className="truncate">{heading}</h1>
        {state.readOnly && <Tag>只读</Tag>}
        {!files && !workbuddy && !settings && !state.readOnly && !choosing && <Button type="primary" icon={<Plus size={18} />}
          onClick={() => navigate(guest ? { tab: "tasks", create: true } : { tab: "projects", cwd, create: true })}>
          {guest ? "新对话" : "新会话"}</Button>}
      </div>
      {showSearch && <Input type="search" className="search" variant="filled" allowClear autoComplete="off"
        prefix={<Search size={17} />} placeholder={searchHint} aria-label={searchHint}
        value={query} onChange={e => setQuery(e.target.value)} />}
      {!guest && !projects && tab === "tasks" && <Tabs className="filters" activeKey={filter}
        animated={false} tabBarGutter={0} onChange={key => setFilter(key as Filter)}
        items={(Object.keys(filters) as Filter[]).map(key => ({
          key, label: <>{filters[key]}<span>{key === "all" ? threads.length : threads.filter(t => t.status === key).length}</span></>,
        }))} />}
    </header>
    <main className="scroll" key={tab + cwd + choosing + !!workbuddy}>
      {guest ? <>
        <p className="guest-note">这里只显示你用当前浏览器创建的文字对话。退出或清除浏览器数据后，无法找回这些对话。</p>
        {filtered.length === 0 ? <Empty>{query ? "没有匹配的对话" : "点击「新对话」开始聊天"}</Empty> :
          <div className="group">{filtered.map(threadRow)}</div>}
      </> : files && filesGrant ? <Files key={filesGrant.version} identity={state.identity}
        grant={filesGrant} refreshEpoch={refreshEpoch} /> : settings ? <DeviceSettings state={state} exit={leave} quota={quota} offline={!!error} /> :
        <>
          {tab === "tasks" && <Quota windows={quota} />}
          {workbuddy?.error ? <Notice text={workbuddy.error} /> :
            workbuddy && !workbuddy.ready && !state.readOnly && <p className="guest-note">{workBuddyLogin}</p>}
          {projects ? <>
            <h2>全部项目 · {matches.length}</h2>
            {matches.length === 0 && <Empty>{query ? "没有匹配的项目" : "还没有可用的项目"}</Empty>}
            <div className="group">{matches.map(p => {
              const active = threads.filter(t => t.projectCwd === p.cwd && priority(t.status) < 2).length;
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
                <Button type="text" className="icon" aria-pressed={starred} aria-label={"置顶 " + p.name}
                  onClick={() => toggle(p.cwd)} icon={<Star size={18} fill={starred ? "currentColor" : "none"} />} />
              </div>;
            })}</div>
          </> : <>
            {tab === "inbox" && <h2>待确认与任务结果</h2>}
            {!workbuddy?.error && (filtered.length === 0 ? <Empty>{query ? "没有匹配的会话" : tab === "inbox" ? "暂无消息" :
              workbuddy && !threads.length ? "暂无可查看的 WorkBuddy 会话" : "暂无任务"}</Empty> :
              <div className="group">{filtered.map(threadRow)}</div>)}
          </>}
        </>}
    </main>
    {guest ? <GuestExit identity={state.identity} exit={leave} /> : !choosing && <nav aria-label="主导航">
      {(Object.keys(sections) as Tab[]).map(key => {
        if (key === "files" && !filesGrant) return null;
        const { Icon, title } = sections[key];
        const count = key === "inbox" ? state.requests.length : 0;
        return <Button key={key} type="text" aria-label={count ? title + " " + count : title} aria-current={key === tab ? "page" : undefined}
          onClick={() => navigate({ tab: key, workbuddy: page.workbuddy }, !cwd)}>
          <Badge count={count} size="small" offset={[3, 0]}><Icon size={22} /></Badge>{title}
        </Button>;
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
    <Button block danger type="text" disabled={busy} icon={<LogOut size={17} />} onClick={logout}>退出游客模式</Button>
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

createRoot(document.getElementById("root")!).render(<MobileTheme><App /></MobileTheme>);
