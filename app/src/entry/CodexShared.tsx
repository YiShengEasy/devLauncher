import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { Button, Input, Select } from "@/components/ui/controls";
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { confirm } from "@tauri-apps/plugin-dialog";
import { MessagesSquare, Plus, RefreshCw, Search } from "lucide-react";
import { Chat } from "../../codex-remote/Chat";
import { issue, ThreadUnavailable, type Snapshot, type Thread } from "../../codex-remote/api";
import { Notice, relativeTime, StatusLabel } from "../../codex-remote/common";
import "../../codex-remote/style.css";
import "./codexShared.css";

type Workspace = Snapshot & { revision: number };
type Target = { threadId?: string; cwd?: string };

async function request<T>(path: string, body?: object): Promise<T> {
  const reply = await invoke<{ status: number; data: T; error?: string }>(
    "codex_shared_request", { path, body: body ?? null },
  ).catch(e => { throw Error(nativeMessage(e)); });
  if (reply.status === 404 && reply.error === tr("会话不存在或未授权", "Session missing or unauthorized")) throw new ThreadUnavailable(reply.error);
  if (reply.status !== 200) throw Error(reply.error || tr("共享会话操作失败", "Shared session failed"));
  return reply.data;
}

function priority(t: Thread) {
  if (t.control === "direct" && t.status === "waiting") return 0;
  if (t.control === "direct" && t.status === "active") return 1;
  return 2;
}

function SharedWindow() {
  const [state, setState] = useState<Workspace>();
  const [target, setTarget] = useState<Target>({});
  const [project, setProject] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const sync = useRef<() => void>(() => {});
  const refresh = useCallback(() => sync.current(), []);
  const clear = useCallback(() => setTarget({}), []);
  useEffect(() => {
    let disposed = false, fetching = false, pending = false;
    let previous: Workspace | undefined;
    let timer: number;
    let lastRead = 0;
    async function update(force = false) {
      window.clearTimeout(timer);
      if (disposed || document.hidden) return;
      if (fetching) { pending = true; return; }
      fetching = true;
      let interval = 3000;
      try {
        const next = await request<Workspace>("state");
        if (disposed) return;
        const active = next.threads.some(t => priority(t) < 2);
        if (!previous && active) {
          const first = next.threads.find(t => priority(t) === 0) ?? next.threads.find(t => priority(t) === 1);
          setTarget({ threadId: first?.id });
        }
        // External writers don't emit bridge events. Periodically refresh their history too.
        if (force || previous?.revision !== next.revision || Date.now() - lastRead >= 3000) {
          setRevision(n => n + 1);
          lastRead = Date.now();
        }
        setState(next);
        setError("");
        previous = next;
        interval = active ? 750 : 2000;
      } catch (e) {
        if (!disposed) setError(issue(e));
      } finally {
        fetching = false;
        if (!disposed && !document.hidden) {
          const again = pending;
          pending = false;
          timer = window.setTimeout(() => void update(again), again ? 0 : interval);
        }
      }
    }
    sync.current = () => void update(true);
    document.addEventListener("visibilitychange", refresh);
    refresh();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [refresh]);

  const projects = state?.projects ?? [];
  const names = new Map(projects.map(p => [p.cwd, p.name]));
  const search = query.trim().toLowerCase();
  const threads = (state?.threads ?? []).filter(t =>
    (!project || project === t.projectCwd) &&
    [t.title, names.get(t.projectCwd), t.cwd].some(s => s?.toLowerCase().includes(search))
  ).sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt);
  const selected = state?.threads.find(t => t.id === target.threadId);
  const open = (threadId: string) => { setChoosing(false); setTarget({ threadId }); };
  const start = () => {
    const cwd = project || selected?.projectCwd || target.cwd || (projects.length === 1 ? projects[0].cwd : undefined);
    setChoosing(!cwd);
    setTarget({ cwd });
  };

  return <div className="shared-window">
    <aside>
      <div className="spread">
        <h1>{tr("共享会话", "Shared sessions")}</h1>
        <Button variant="plain" className="icon" aria-label={tr("刷新会话", "Refresh sessions")} onClick={refresh}><RefreshCw size={16} /></Button>
      </div>
      <Button density="large" variant="primary" onClick={start} disabled={!projects.length || !!error}><Plus size={17} />{tr("新会话", "New session")}</Button>
      <Select density="large" aria-label={tr("筛选项目", "Filter projects")} value={project} onValueChange={setProject}>
        <option value="">{tr("全部项目", "All projects")}</option>
        {projects.map(p => <option value={p.cwd} key={p.cwd} title={p.cwd}>{p.name}</option>)}
      </Select>
      <label><Search size={16} /><Input density="plain" type="search" aria-label={tr("搜索会话", "Search sessions")} placeholder={tr("搜索会话", "Search sessions")} value={query}
        onChange={e => setQuery(e.target.value)} /></label>
      <nav aria-label={tr("会话列表", "Sessions")}>
        {threads.map(t => <Button variant="plain" key={t.id} aria-current={target.threadId === t.id}
          title={t.title + " · " + t.cwd} onClick={() => open(t.id)}>
          <span className="truncate">{t.title || tr("新会话", "New session")}</span>
          <span className="meta">
            <span className="truncate">{names.get(t.projectCwd) ?? t.cwd}</span>
            {t.control === "queue" ? <span className="queued">{tr("仅排队", "Queued only")}</span> :
              priority(t) < 2 ? <StatusLabel status={t.status} /> : <span>{relativeTime(t.updatedAt)}</span>}
          </span>
        </Button>)}
        {state && !threads.length && <p>{tr("没有匹配的会话", "No matching sessions")}</p>}
      </nav>
      {state && <footer className="truncate">{error ? tr("正在重连", "Reconnecting") : tr("已连接", "Connected")} · {state.host}</footer>}
    </aside>
    {state && (target.threadId || target.cwd)
      ? <Chat Picker={Select} key={target.threadId ?? target.cwd} {...target} request={request} state={state}
          revision={revision} error={error} refresh={refresh} created={open} exit={clear} back={clear}
          confirmAction={message => confirm(message, { title: tr("Codex · 共享会话", "Codex · Shared sessions") })
            .catch(() => { setError(tr("无法打开确认窗口，操作已取消", "Confirmation unavailable. Action canceled.")); return false; })} />
      : <main className="center shared-start">
          <MessagesSquare size={32} />
          <h2>{choosing ? tr("选择新会话的项目", "Choose a project") : state ? tr("在电脑和手机上接着聊", "Continue on desktop or phone") : tr("连接本机 Codex", "Connect local Codex")}</h2>
          {error ? <><Notice text={error} /><Button density="large" onClick={refresh}>{tr("重试", "Retry")}</Button></>
            : state && <>
              <p>{tr("从左侧打开会话，或选择项目开始。回复时，两端都可以追加指令、停止和处理审批。", "Open a session or select a project. Send instructions, stop replies and handle approvals on either device.")}</p>
              {projects.length ? <Select density="large" aria-label={tr("选择项目新建会话", "Start a session")} value=""
                onValueChange={value => { setChoosing(false); setProject(value); setTarget({ cwd: value }); }}>
                <option value="" disabled>{tr("选择项目新建会话", "Start a session")}</option>
                {projects.map(p => <option key={p.cwd} value={p.cwd}>{p.name} · {p.cwd}</option>)}
              </Select> : <p>{tr("请先在本机 Codex 中添加项目。", "Add a project in Codex first.")}</p>}
            </>}
        </main>}
  </div>;
}

createRoot(document.getElementById("root")!).render(<SharedWindow />);
