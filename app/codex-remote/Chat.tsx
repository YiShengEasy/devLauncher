import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, FileDiff, Paperclip, Square, Timer, X } from "lucide-react";
import { api as webApi, inQueue, issue, queuePrefix, ThreadUnavailable, Unpaired, type HistoryPage, type HistoryUpdate, type Item, type SendReceipt, type Snapshot } from "./api";
import { Empty, Notice, StatusLabel } from "./common";
import { MessageList, RequestCard } from "./Messages";
import { ReplyTiming, useReplyTiming, type ReceivedPage } from "./ReplyTiming";
import { ReplyProgress, type ReplyPhase } from "./ReplyProgress";

type PickerProps = Pick<React.ComponentProps<"select">, "aria-label" | "children" | "disabled" | "value"> & {
  value: string;
  onValueChange: (value: string) => void;
};

// Touch devices use the system picker. The desktop host supplies its shared dropdown.
function NativePicker({ onValueChange, ...props }: PickerProps) {
  return <select {...props} onChange={event => onValueChange(event.target.value)} />;
}

type ChatProps = {
  Picker?: React.ComponentType<PickerProps>;
  state: Snapshot; cwd?: string; threadId?: string; revision: number; error: string;
  refreshEpoch?: number;
  exit: () => void; refresh: () => void; created: (id: string) => void; back: () => void;
  request?: typeof webApi;
  confirmAction?: (message: string) => boolean | Promise<boolean>;
};

function encode(file: File): Promise<{name: string; data: string}> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, data: String(reader.result) });
    reader.onerror = () => reject(Error("无法读取 " + file.name));
    reader.readAsDataURL(file);
  });
}

const efforts: Record<string, string> = {
  none: "关闭", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高",
};

function merge(older: Item[], newer: Item[]) {
  const items = new Map(older.map(item => [item.id, item]));
  for (const item of newer) items.set(item.id, item);
  return [...items.values()];
}

type Outgoing = { id: number; text: string; files: string[]; queueId?: string; userMessageId?: string };

// Only newly observed rows can acknowledge a local echo. Consume each row
// once, including when two consecutive messages have the same text.
function reconcile(outgoing: Outgoing[], items: Item[]) {
  const rows = items.slice();
  return outgoing.filter(post => {
    const match = rows.findIndex(row => {
      if (inQueue(row)) return post.queueId ? row.id === post.queueId : row.text === queuePrefix + post.text;
      if (row.kind !== "user") return false;
      if (post.userMessageId && row.userMessageId) return row.userMessageId === post.userMessageId;
      if (row.text === post.text) return true;
      const prefix = post.text ? post.text + "\n" : "";
      return post.files.length > 0 && (row.text.startsWith(prefix + "手机附件（临时文件） ") || row.text.startsWith(prefix + "[图片]"));
    });
    if (match < 0) return true;
    rows.splice(match, 1);
    return false;
  });
}

export function Chat({ state, cwd, threadId, revision, refreshEpoch = 0, error, exit, refresh, created, back,
  Picker = NativePicker, request: api = webApi, confirmAction = message => window.confirm(message) }: ChatProps) {
  const [page, setPage] = useState<ReceivedPage>();
  const [historyError, setHistoryError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [outgoing, setOutgoing] = useState<Outgoing[]>([]);
  const [readFailures, setReadFailures] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [diff, setDiff] = useState(false);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [message, setMessage] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [away, setAway] = useState(false);
  const [resolved, setResolved] = useState<string[]>([]);
  const filePicker = useRef<HTMLInputElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const { timing, begin } = useReplyTiming(page, feed, diff);
  const [showTiming, setShowTiming] = useState(false);
  const scrollOffset = useRef<number | null>(null);
  const follow = useRef(true);
  const fetching = useRef<{ controller: AbortController; watching: boolean } | null>(null);
  const epoch = useRef(refreshEpoch);
  const pending = useRef(false);
  const submitting = useRef(false);
  const sequence = useRef(0);
  const seen = useRef(new Set<string>());
  const mounted = useRef(true);
  const moreLoaded = useRef(false);
  const url = "thread?id=" + encodeURIComponent(threadId || "");
  const guest = state.guest === true;
  const summary = state.threads.find(t => t.id === threadId);
  // A focused read can get ahead of the dashboard, including when the desktop
  // takes a queued message without changing the index timestamp.
  const thread = api === webApi && page && (!summary || page.thread.updatedAt >= summary.updatedAt)
    ? page.thread : summary || page?.thread;
  const project = state.projects.find(p => p.cwd === (thread?.projectCwd ?? cwd));
  const prompts = guest ? [] : state.requests.filter(p => p.threadId === threadId && !resolved.includes(p.id));
  const running = thread?.status === "active" || thread?.status === "waiting" || !!thread?.turnId;
  const otherGuestReply = guest && state.threads.some(t =>
    t.id !== threadId && (t.status === "active" || t.status === "waiting" || !!t.turnId));
  const queue = !guest && thread?.control === "queue";
  const queued = outgoing.some(post => post.queueId) || !!page?.items.some(inQueue);
  // The native writer can dequeue before it publishes the new turn. Allow a
  // short gap without falling back to the idle dashboard refresh interval.
  const [handoff, setHandoff] = useState(false);
  useEffect(() => {
    if (!timing?.questionId || timing.question != null || queued || running) {
      setHandoff(false);
      return;
    }
    setHandoff(true);
    const timer = window.setTimeout(() => setHandoff(false), 4000);
    return () => window.clearTimeout(timer);
  }, [timing?.questionId, timing?.question, queued, running]);
  const view = state.readOnly || thread?.control === "view";
  const fixed = running || queue;
  const customModel = !!(model || effort);
  const hasInput = queue ? !files.length && !customModel && !!message.trim() : !!message.trim() || files.length > 0;
  const loading = !!threadId && !page;
  const blocked = busy || !!error || loading || !!historyError;
  const direct = thread?.control === "direct";
  const modelId = model || page?.model || "";
  const chosen = state.models.find(m => m.id === modelId);
  const items = useMemo(() => guest ? page?.items.filter(item => ["user", "assistant", "error"].includes(item.kind))
    : diff ? page?.items.filter(item => item.kind === "file") : page?.items, [guest, diff, page]);
  const canSend = !view && !blocked && !otherGuestReply && hasInput && !(running && (guest || (direct && !thread?.turnId)));
  const activity = running && !prompts.length && thread?.status !== "waiting";
  const phase: ReplyPhase | undefined =
    diff || error || historyError || prompts.length ? undefined :
    sending ? "sending" :
    queued ? (thread?.status === "interrupted" ? "paused" : "queued") :
    outgoing.length || handoff ? "sent" :
    activity && timing?.question != null && timing.received == null ? (guest ? "replying" : "working") : undefined;
  const handleAccessError = useCallback((error: unknown) => {
    if (!mounted.current) return true;
    if (error instanceof Unpaired) {
      exit();
      return true;
    }
    if (!(error instanceof ThreadUnavailable)) return false;
    // Ignore any older in-flight page that completes after access was lost.
    mounted.current = false;
    setUnavailable(true);
    setPage(undefined);
    setOutgoing([]);
    setMessage("");
    setFiles([]);
    refresh();
    return true;
  }, [exit, refresh]);
  const latest = useCallback(async function update(force = false, watch?: HistoryPage) {
    if (!threadId || !mounted.current) return;
    // Push, send acknowledgements and reconnects take priority over a held GET.
    if (fetching.current && watch) return;
    if (fetching.current && !force && !fetching.current.watching) {
      pending.current = true;
      return;
    }
    fetching.current?.controller.abort();
    pending.current = false;
    const request = { controller: new AbortController(), watching: !!watch };
    fetching.current = request;
    const { signal } = request.controller;
    const deadline = watch ? window.setTimeout(() => request.controller.abort(), 5000) : undefined;
    try {
      const path = watch?.revision ? url + "&after=" + encodeURIComponent(watch.revision) : url;
      const data = await api<HistoryUpdate>(path, undefined, state.identity, signal);
      if (mounted.current && !signal.aborted && !("unchanged" in data)) {
        const receivedAt = performance.now();
        if (data.thread.id !== threadId) throw Error("会话已变化，请刷新后重试");
        const fresh = data.items.filter(item => !seen.current.has(item.id) &&
          (item.kind === "user" || inQueue(item)));
        for (const item of fresh) seen.current.add(item.id);
        if (fresh.length) setOutgoing(list => list.length ? reconcile(list, fresh) : list);
        setHistoryError("");
        setReadFailures(0);
        setPage(prev => guest || !prev ? { ...data, receivedAt } : {
          ...data, receivedAt,
          nextCursor: moreLoaded.current ? prev.nextCursor : data.nextCursor,
          items: merge(prev.items.filter(item => !inQueue(item)), data.items),
        });
        // Fetch approvals and the task list on transitions, not on every delta.
        if (watch && (watch.thread.status !== data.thread.status || watch.thread.turnId !== data.thread.turnId ||
            watch.thread.control !== data.thread.control)) refresh();
      }
    } catch (error) {
      if (!signal.aborted && !handleAccessError(error)) {
        setHistoryError(issue(error));
        setReadFailures(n => n + 1);
      }
    } finally {
      window.clearTimeout(deadline);
      if (fetching.current === request) {
        fetching.current = null;
        if (pending.current && mounted.current) void update();
      }
    }
  }, [url, threadId, handleAccessError, guest, state.identity, api, refresh]);

  useEffect(() => () => { mounted.current = false; fetching.current?.controller.abort(); }, []);
  useEffect(() => {
    const force = epoch.current !== refreshEpoch;
    epoch.current = refreshEpoch;
    void latest(force);
  }, [revision, refreshEpoch, latest]);
  // EventSource.OPEN does not mean a proxy is delivering events. Watch only
  // this visible conversation while work is outstanding, independently of the
  // dashboard. Each fresh page replaces the previous wait and its revision.
  const watching = api === webApi && !error && !historyError && !unavailable && (queued || running || handoff);
  useEffect(() => {
    if (!watching || !page || !threadId) return;
    let closed = false;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (closed || document.hidden || !navigator.onLine) return;
      // During a healthy stream, regular reads keep replacing this timer.
      timer = window.setTimeout(async () => {
        if (closed || document.hidden) return;
        await latest(false, page);
        schedule();
      }, page.revision ? 240 : 1200);
    };
    const pause = () => {
      window.clearTimeout(timer);
      if (fetching.current?.watching) fetching.current.controller.abort();
    };
    const visibility = () => {
      pause();
      if (!document.hidden) schedule();
    };
    schedule();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("offline", pause);
    return () => {
      closed = true;
      pause();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("offline", pause);
    };
  }, [watching, page, threadId, latest]);
  useEffect(() => {
    if (!readFailures || error || unavailable) return;
    const timer = window.setTimeout(() => void latest(), Math.min(10000, 1000 * 2 ** (readFailures - 1)));
    return () => window.clearTimeout(timer);
  }, [readFailures, error, unavailable, latest]);
  useLayoutEffect(() => {
    const el = feed.current;
    if (!el) return;
    if (scrollOffset.current !== null) {
      el.scrollTop = el.scrollHeight - scrollOffset.current;
      scrollOffset.current = null;
    } else if (follow.current) el.scrollTop = el.scrollHeight;
  }, [page, diff, outgoing, state.requests, showTiming, phase]);

  function trackScroll() {
    const el = feed.current;
    if (!el) return;
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setAway(!follow.current);
  }

  async function more() {
    if (loadingMore || !page?.nextCursor) return;
    setLoadingMore(true);
    try {
      const older = await api<HistoryPage>(url + "&cursor=" + encodeURIComponent(page.nextCursor), undefined, state.identity);
      if (!mounted.current) return;
      if (feed.current) scrollOffset.current = feed.current.scrollHeight - feed.current.scrollTop;
      moreLoaded.current = true;
      setPage(prev => prev && ({ ...prev, items: merge(older.items, prev.items), nextCursor: older.nextCursor }));
    } catch (error) {
      if (!handleAccessError(error)) setProblem(issue(error));
    } finally { setLoadingMore(false); }
  }

  async function mutate(action: () => Promise<void>) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setProblem("");
    try {
      await action();
      refresh();
    } catch (error) {
      if (handleAccessError(error)) return;
      setProblem(issue(error));
      refresh();
    } finally { submitting.current = false; setBusy(false); }
  }

  function send() {
    if (!canSend) return;
    void mutate(async () => {
      const record = api === webApi ? begin() : undefined;
      const post = { id: ++sequence.current, text: message.trim(), files: files.map(file => file.name) };
      follow.current = true;
      setDiff(false);
      setSending(true);
      setOutgoing(list => [...list, post]);
      try {
        const result = await api<SendReceipt>("send", guest ? {
          text: post.text, threadId,
        } : {
          ...(threadId ? { threadId } : { cwd }),
          ...(queue ? { queue: true } : {}),
          ...(threadId && !fixed && !files.length && !customModel ? { queueIfLocked: true } : {}),
          ...(!fixed ? { model: model || undefined, effort: effort || undefined } : {}),
          ...(direct && running ? { turnId: thread?.turnId } : {}),
          text: post.text,
          files: !queue && files.length ? await Promise.all(files.map(encode)) : undefined,
        }, state.identity);
        if (!mounted.current) return;
        if (!result.threadId || threadId && result.threadId !== threadId) throw Error("请刷新确认发送结果");
        record?.(result);
        setOutgoing(list => list.map(item => item === post
          ? { ...post, userMessageId: result.userMessageId, queueId: result.queueId } : item));
        setMessage("");
        setFiles([]);
        if (!threadId) {
          setModel("");
          setEffort("");
          created(result.threadId);
        }
      } catch (error) {
        record?.();
        setOutgoing(list => list.filter(item => item !== post));
        throw error;
      } finally {
        setSending(false);
      }
    });
  }

  function addFiles(list: FileList | null) {
    if (!list) return;
    const next = [...files, ...list];
    if (next.length > 10) {
      setProblem("最多添加 10 个附件");
    } else if (next.reduce((sum, file) => sum + file.size, 0) > 8 * 1024 * 1024) {
      setProblem("单次附件总大小不能超过 8 MB");
    } else {
      setFiles(next);
      setProblem("");
    }
  }

  if (unavailable) return <div className="center">
    <Notice text="会话不存在或未授权" />
    <button className="secondary" onClick={back}>返回</button>
  </div>;
  return <div className="screen chat">
    <header className="chat-head">
      <button className="icon back" aria-label="返回" onClick={back}><ArrowLeft /></button>
      <div className="rowbody">
        <strong className="truncate">{threadId ? thread?.title || (guest ? "对话" : "会话") : guest ? "新对话" : "新会话"}</strong>
        <span className="meta">
          {thread && <StatusLabel status={thread.status} />}
          <span className="truncate">{guest ? "游客模式" : project?.name || thread?.cwd || cwd}</span>
        </span>
      </div>
      {timing && <button className="icon" aria-label="查看发送耗时" aria-expanded={showTiming}
        onClick={() => setShowTiming(open => !open)}><Timer size={20} /></button>}
      {!guest && threadId && <button className="icon" aria-label="查看变更" aria-pressed={diff}
        onClick={() => { follow.current = true; setDiff(!diff); }}><FileDiff /></button>}
    </header>
    {timing && showTiming && <ReplyTiming timing={timing} />}
    {(error || historyError) && <div className="spread warning"><Notice text={error || historyError} />
      <button className="secondary" onClick={refresh}>重试</button></div>}
    <div className="chat-main">
      <main className="scroll messages" ref={feed} onScroll={trackScroll} onClick={e => {
        // Opening a long command changes the distance to the bottom without
        // firing a scroll event. Keep the next sync from skipping past it.
        if ((e.target as Element).closest(".activity-toggle, summary")) requestAnimationFrame(trackScroll);
      }}>
        {!guest && page?.nextCursor && <button className="more" disabled={loadingMore} onClick={more}>
          {loadingMore ? "正在加载…" : "加载更早的记录"}</button>}
        {loading && !outgoing.length && !historyError && <Empty>正在读取会话…</Empty>}
        {!loading && !outgoing.length && !items?.length && <Empty>{guest ? "给 Codex 发一条文字消息" : diff ? "当前记录中没有文件变更" : "发送消息，开始会话"}</Empty>}
        {items && <MessageList items={items} />}
        {!diff && outgoing.map(post => <div className="outgoing" key={post.id}>
          <div className="question">{[post.text, ...post.files].filter(Boolean).join("\n")}</div>
        </div>)}
        {phase && <ReplyProgress phase={phase} />}
        {prompts.map(p => <RequestCard key={p.id} request={p} busy={blocked || view} confirmAction={confirmAction}
          submit={reply => mutate(async () => {
            await api("respond", { id: p.id, ...reply }, state.identity);
            setResolved(ids => [...ids, p.id]);
          })} />)}
      </main>
      {away && <button className="icon jump" aria-label="回到最新" onClick={() => {
        if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
      }}><ArrowDown size={19} /></button>}
    </div>
    {problem && <Notice text={problem} dismiss={() => setProblem("")} />}
    {view ? <p className="readonly">{state.readOnly ? "此设备仅可查看" : "此会话由电脑端控制，请在电脑上操作"}</p> :
      <form className="composer" onSubmit={e => { e.preventDefault(); send(); }}>
        {queue && !phase && <small className="queue-note">{running ? "电脑正在执行任务，新消息将在本轮结束后处理。" :
          "电脑已打开此会话，消息将排队发送。"}</small>}
        {queue && customModel && <button type="button" className="more" onClick={() => {
          setModel(""); setEffort("");
        }}>改用电脑的模型设置</button>}
        {!guest && direct && running && thread?.turnId &&
          <small>实时共享 · 手机和 DevLauncher「共享会话」都可追加指令或停止。</small>}
        {!guest && direct && running && !thread?.turnId && <small>等待电脑同步当前任务，暂时无法追加指令。</small>}
        {files.length > 0 && <small>{queue ? "排队仅支持文字。请移除附件或等电脑释放会话。" : "临时附件在电脑上保留约 1 小时。"}</small>}
        {files.length > 0 && <div className="files">{files.map((file, i) =>
          <button key={i} type="button" disabled={busy} onClick={() => setFiles(files.filter((_, j) => i !== j))}>
            <span className="truncate">{file.name}</span><X size={15} />
          </button>)}</div>}
        <textarea aria-label="消息" rows={2} value={sending ? "" : message} disabled={busy} maxLength={guest ? 8000 : 64000}
          placeholder={queue ? "发送排队消息…" : running ? guest ? "可先写下一条消息…" : "追加指令…" : "给 Codex 发消息…"}
          onChange={e => setMessage(e.target.value)}
          onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing) send(); }} />
        <div className="toolbar">
          {guest && <span className="guest-compose">{otherGuestReply ? "另一条对话正在回复" : "仅支持文字"}</span>}
          {!guest && !queue && <>
            <input ref={filePicker} type="file" multiple hidden onChange={e => {
              addFiles(e.target.files); e.target.value = "";
            }} />
            <button type="button" className="icon" aria-label="添加附件" disabled={busy}
              onClick={() => filePicker.current?.click()}><Paperclip size={20} /></button>
          </>}
          {!guest && !fixed && <>
            <Picker aria-label="模型" disabled={busy} value={model} onValueChange={value => { setModel(value); setEffort(""); }}>
              <option value="">{page?.model || "默认模型"}</option>
              {state.models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </Picker>
            <Picker aria-label="推理强度" disabled={busy || !chosen?.efforts.length} value={effort} onValueChange={setEffort}>
              <option value="">{!model && page?.effort ? efforts[page.effort] || page.effort : "强度"}</option>
              {chosen?.efforts.map(level => <option key={level} value={level}>{efforts[level] || level}</option>)}
            </Picker>
          </>}
          {direct && thread?.turnId && <button type="button" disabled={blocked} className="icon danger stop"
            aria-label={guest ? "停止回复" : "停止任务"} onClick={async () => {
              if (await confirmAction(guest ? "停止当前回复？" : "停止当前任务？已执行的操作会保留。") && mounted.current) {
                void mutate(() => api("interrupt", { threadId, turnId: thread.turnId }, state.identity));
              }
            }}><Square size={16} fill="currentColor" /></button>}
          {queue ? <button className="primary queue-send" disabled={!canSend}>
            排队发送<ArrowUp size={18} aria-hidden="true" />
          </button> : !(guest && running) && <button className="icon send" aria-label={running ? "追加指令" : "发送"}
            disabled={!canSend}><ArrowUp /></button>}
        </div>
      </form>}
  </div>;
}
