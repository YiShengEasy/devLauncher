import { QuestionNav } from "./QuestionNav";
import { t as tr } from "./locale";
import { useControls } from "./controls";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, FileDiff, Paperclip, Square, Timer, X } from "lucide-react";
import { api as webApi, HistoryWatchLimit, inQueue, issue, queuePrefix, ThreadUnavailable, Unpaired, workBuddyLogin, type HistoryPage, type HistoryUpdate, type Item, type SendReceipt, type Snapshot } from "./api";
import { Empty, Notice, StatusLabel } from "./common";
import { MessageList, RequestCard } from "./Messages";
import { ReplyTiming, useReplyTiming, type ReceivedPage } from "./ReplyTiming";
import { ReplyProgress, type ReplyPhase } from "./ReplyProgress";
import { MobilePicker, type PickerProps } from "./MobilePicker";

type ChatProps = {
  drafts?: Map<string, { message: string; files: File[] }>;
  quota?: React.ReactNode;
  connection?: React.ReactNode;
  uploadButton?: React.ReactNode;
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
    reader.onerror = () => reject(Error(tr("无法读取 ", "Cannot read ") + file.name));
    reader.readAsDataURL(file);
  });
}

const imageTypes = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const isChatImage = (file: File) => imageTypes.includes(file.type.toLowerCase());

const efforts: Record<string, string> = {
  none: tr("关闭推理", "Off"), minimal: tr("极低", "Minimal"), low: tr("低", "Low"), medium: tr("中", "Medium"), high: tr("高", "High"), xhigh: tr("极高", "Extra high"),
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

export function Chat({ state, cwd, threadId, revision, refreshEpoch = 0, error, exit, refresh, created, back, quota, connection, uploadButton, drafts,
  Picker = MobilePicker, request: api = webApi, confirmAction = message => window.confirm(message) }: ChatProps) {
  const { Action, Draft, mobileChat } = useControls();
  const [page, setPage] = useState<ReceivedPage>();
  const [historyError, setHistoryError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [outgoing, setOutgoing] = useState<Outgoing[]>([]);
  const workBuddyPost = useRef<Outgoing | null>(null);
  const [readFailures, setReadFailures] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [diff, setDiff] = useState(false);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const draftId = threadId || "new:" + cwd;
  const [message, setMessage] = useState(() => drafts?.get(draftId)?.message ?? "");
  const [files, setFiles] = useState<File[]>(() => drafts?.get(draftId)?.files ?? []);
  useLayoutEffect(() => {
    if (!drafts) return;
    if (message || files.length) drafts.set(draftId, { message, files });
    else drafts.delete(draftId);
  }, [draftId, message, files, drafts]);
  const [away, setAway] = useState(false);
  const [resolved, setResolved] = useState<string[]>([]);
  const filePicker = useRef<HTMLInputElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const { timing, begin } = useReplyTiming(page, feed, diff);
  const [showTiming, setShowTiming] = useState(false);
  const scrollOffset = useRef<number | null>(null);
  const follow = useRef(true);
  const fetching = useRef<{ controller: AbortController; watching: boolean } | null>(null);
  const resumeWatchAt = useRef(0);
  const epoch = useRef(refreshEpoch);
  const pending = useRef(false);
  const submitting = useRef(false);
  const sequence = useRef(0);
  const seen = useRef(new Set<string>());
  const mounted = useRef(true);
  const moreLoaded = useRef(false);
  const url = "thread?id=" + encodeURIComponent(threadId || "");
  const guest = state.guest === true;
  const workbuddy = !guest && threadId?.startsWith("wb:") === true;
  const textOnly = guest || workbuddy;
  const summary = state.threads.find(t => t.id === threadId);
  // A focused read can get ahead of the dashboard, including when the desktop
  // takes a queued message without changing the index timestamp.
  const thread = api === webApi && page && (!summary || page.thread.updatedAt >= summary.updatedAt)
    ? page.thread : summary || page?.thread;
  const project = state.projects.find(p => p.cwd === (thread?.projectCwd ?? cwd));
  const prompts = guest ? [] : state.requests.filter(p => p.threadId === threadId && !resolved.includes(p.id));
  const running = thread?.status === "active" || thread?.status === "waiting" || !!thread?.turnId;
  const otherGuestReply = guest && (!!state.threadPage?.busy.some(t => t.id !== threadId) || state.threads.some(t =>
    t.id !== threadId && (t.status === "active" || t.status === "waiting" || !!t.turnId)));
  const queue = !textOnly && thread?.control === "queue";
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
  const workBuddyWarning = workbuddy && (state.workbuddy?.error || (!state.workbuddy?.ready && workBuddyLogin));
  const view = state.readOnly || thread?.control === "view" || (!!workBuddyWarning && !thread?.turnId);
  const fixed = running || queue;
  const customModel = !!(model || effort);
  const imagesOnly = files.every(isChatImage);
  const canQueue = imagesOnly && !customModel;
  const hasInput = (!queue || canQueue) && (!!message.trim() || files.length > 0);
  const loading = !!threadId && !page;
  const blocked = busy || !!error || loading || !!historyError;
  const direct = thread?.control === "direct";
  const inherited = state.models.find(m => m.id === page?.model);
  const chosen = model ? state.models.find(m => m.id === model) : inherited;
  // Before the gateway reports the default model, only offer compatible levels.
  const levels = chosen?.efforts ?? state.models[0]?.efforts.filter(level =>
    state.models.every(m => m.efforts.includes(level))) ?? [];
  const currentEffort = !model || model === page?.model ? page?.effort : undefined;
  const modelOptions = state.models.map(m => ({ value: m.id, label: m.name }));
  if (!inherited) modelOptions.unshift({ value: "", label: page?.model || tr("默认模型", "Default") });
  const effortOptions = levels.map(level => ({ value: level, label: efforts[level] || level }));
  const inheritedEffort = currentEffort && levels.includes(currentEffort) ? currentEffort : "";
  if (!inheritedEffort) effortOptions.unshift({
    value: "", label: currentEffort ? efforts[currentEffort] || currentEffort : tr("默认强度", "Default effort"),
  });
  const items = useMemo(() => guest ? page?.items.filter(item => ["user", "assistant", "error"].includes(item.kind))
    : diff ? page?.items.filter(item => item.kind === "file") : page?.items, [guest, diff, page]);
  // Tie a write to the exact history shown here, never a newer dashboard snapshot.
  const writeVersion = page?.thread.writeVersion;
  const waiting = thread?.status === "waiting" || prompts.length > 0;
  const canSend = !waiting && !view && !blocked && !otherGuestReply && hasInput && !(running && (textOnly || (direct && !thread?.turnId))) &&
    (!workbuddy || (direct && !!writeVersion && !outgoing.length));
  const activity = running && !prompts.length && thread?.status !== "waiting";
  const phase: ReplyPhase | undefined =
    diff || error || historyError || waiting ? undefined :
    sending ? "sending" :
    queued ? (thread?.status === "interrupted" ? "paused" : "queued") :
    workbuddy && activity && thread?.turnId ? "replying" :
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
    // A proxy can keep a cancelled wait alive until its 1.2s deadline.
    if (fetching.current?.watching) {
      resumeWatchAt.current = Math.max(resumeWatchAt.current, performance.now() + 1500);
    }
    fetching.current?.controller.abort();
    pending.current = false;
    const request = { controller: new AbortController(), watching: !!watch };
    const accepted = workBuddyPost.current;
    fetching.current = request;
    const { signal } = request.controller;
    const deadline = watch ? window.setTimeout(() => request.controller.abort(), 5000) : undefined;
    try {
      const after = performance.now() >= resumeWatchAt.current ? watch?.revision : undefined;
      const path = after ? url + "&after=" + encodeURIComponent(after) : url;
      const data = await api<HistoryUpdate>(path, undefined, state.identity, signal).catch(error => {
        // Other tabs can occupy all the wait slots. Keep reading snapshots
        // until a later probe succeeds, without replaying any writes.
        if (!after || !(error instanceof HistoryWatchLimit) || signal.aborted) throw error;
        resumeWatchAt.current = performance.now() + 15000;
        return api<HistoryPage>(url, undefined, state.identity, signal);
      });
      if (mounted.current && !signal.aborted && !("unchanged" in data)) {
        const receivedAt = performance.now();
        if (data.thread.id !== threadId) throw Error(tr("会话已变化，请刷新后重试", "Session changed. Refresh and try again."));
        const fresh = data.items.filter(item => !seen.current.has(item.id) &&
          (item.kind === "user" || inQueue(item)));
        for (const item of fresh) seen.current.add(item.id);
        if (fresh.length) setOutgoing(list => list.length ? reconcile(list, fresh) : list);
        // WorkBuddy saves a full turn at the end. Only reads begun after the
        // acknowledgement may settle it. Keep a newer draft if one exists.
        const replyFailed = workbuddy && data.items.some(item => item.kind === "error");
        if (accepted && accepted === workBuddyPost.current && !data.thread.turnId &&
            (replyFailed || (data.thread.status !== "active" && data.thread.status !== "waiting"))) {
          workBuddyPost.current = null;
          setOutgoing(list => list.filter(item => item.id !== accepted.id));
          if (replyFailed || data.thread.status === "failed" || data.thread.status === "interrupted") {
            setMessage(draft => draft || accepted.text);
          }
        }
        setHistoryError("");
        setReadFailures(0);
        setPage(prev => guest || !prev ? { ...data, receivedAt } : {
          ...data, receivedAt,
          nextCursor: moreLoaded.current ? prev.nextCursor : data.nextCursor,
          items: merge(prev.items.filter(item => !inQueue(item) && !(workbuddy && item.kind === "error")), data.items),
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
  }, [url, threadId, handleAccessError, guest, workbuddy, state.identity, api, refresh]);

  useEffect(() => () => { mounted.current = false; fetching.current?.controller.abort(); }, []);
  useEffect(() => {
    const force = epoch.current !== refreshEpoch;
    epoch.current = refreshEpoch;
    void latest(force);
  }, [revision, refreshEpoch, latest]);
  // EventSource.OPEN does not mean a proxy is delivering events. Watch only
  // this visible conversation while work is outstanding, independently of the
  // dashboard. Each fresh page replaces the previous wait and its revision.
  const watching = api === webApi && !error && !historyError && !unavailable &&
    (queued || running || handoff || (workbuddy && outgoing.length > 0));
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
      }, page.revision && performance.now() >= resumeWatchAt.current ? 240 : 1200);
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
      // A WorkBuddy receipt has no per-message ID or first-token timing.
      const record = api === webApi && !workbuddy ? begin() : undefined;
      const post = { id: ++sequence.current, text: message.trim(), files: files.map(file => file.name) };
      follow.current = true;
      setDiff(false);
      setSending(true);
      setOutgoing(list => [...list, post]);
      try {
        const result = await api<SendReceipt>("send", workbuddy ? {
          text: post.text, threadId, writeVersion,
        } : guest ? {
          text: post.text, threadId,
        } : {
          ...(threadId ? { threadId } : { cwd }),
          ...(queue ? { queue: true } : {}),
          ...(threadId && !fixed && canQueue ? { queueIfLocked: true } : {}),
          ...(!fixed ? { model: model || undefined, effort: effort || undefined } : {}),
          ...(direct && running ? { turnId: thread?.turnId } : {}),
          text: post.text,
          files: files.length ? await Promise.all(files.map(encode)) : undefined,
        }, state.identity);
        if (!mounted.current) return;
        if (!result.threadId || threadId && result.threadId !== threadId) throw Error(tr("请刷新确认发送结果", "Refresh to confirm delivery"));
        if (workbuddy) workBuddyPost.current = post;
        record?.(result);
        setOutgoing(list => list.map(item => item === post
          ? { ...post, userMessageId: result.userMessageId, queueId: result.queueId } : item));
        setMessage("");
        setFiles([]);
        drafts?.delete(draftId);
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

  function addFiles(list: FileList | File[] | null) {
    if (!list?.length) return;
    const next = [...files, ...list];
    if (queue && !Array.from(list).every(isChatImage)) {
      setProblem(tr("排队时仅支持 PNG、JPEG、WebP 和 GIF 图片。", "Only PNG, JPEG, WebP and GIF images can be queued."));
    } else if (next.length > 10) {
      setProblem(tr("最多添加 10 个附件", "Up to 10 attachments"));
    } else if (next.reduce((sum, file) => sum + file.size, 0) > 8 * 1024 * 1024) {
      setProblem(tr("单次附件总大小不能超过 8 MB", "Attachments must total 8 MB or less"));
    } else {
      setFiles(next);
      setProblem("");
    }
  }

  if (unavailable) return <div className="center">
    <Notice text={tr("会话不存在或未授权", "Session missing or unauthorized")} />
    <Action intent="default" className="secondary" onClick={back}>{tr("返回", "Back")}</Action>
  </div>;
  const title = <strong className="truncate">{threadId ? thread?.title || (guest ? tr("对话", "Chat") : tr("会话", "Session")) : guest ? tr("新对话", "New chat") : tr("新会话", "New session")}</strong>;
  return <div className="screen chat" data-provider={workbuddy ? "WorkBuddy" : "Codex"}>
    <header className="chat-head">
      <Action className="icon back" aria-label={tr("返回", "Back")} onClick={back}><ArrowLeft /></Action>
      <div className="rowbody">
        {connection ? <div className="spread">{title}{connection}</div> : title}
        <span className="meta">
          {thread && <StatusLabel status={thread.status} />}
          {!textOnly && running && thread?.progress && <span role="status" style={{ flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>
            {tr("步骤", "Steps")} {thread.progress.done}/{thread.progress.total}
          </span>}
          <span className="truncate">{workbuddy && "WorkBuddy · "}{guest ? tr("游客模式", "Guest mode") : project?.name || thread?.cwd || cwd}</span>
          {quota}
        </span>
      </div>
      {timing && <Action className="icon" aria-label={tr("查看发送耗时", "View delivery timing")} aria-expanded={showTiming}
        onClick={() => setShowTiming(open => !open)}><Timer size={20} /></Action>}
      {!textOnly && threadId && <Action className="icon" aria-label={tr("查看变更", "Changes")} aria-pressed={diff}
        onClick={() => { follow.current = true; setDiff(!diff); }}><FileDiff /></Action>}
      {uploadButton}
    </header>
    {timing && showTiming && <ReplyTiming timing={timing} />}
    {(error || historyError) && <div className="spread warning"><Notice text={error || historyError} />
      <Action intent="default" className="secondary" onClick={refresh}>{tr("重试", "Retry")}</Action></div>}
    {mobileChat && !diff && <QuestionNav feed={feed} items={items} outgoing={outgoing}
      older={!guest && page?.nextCursor ? more : undefined} loading={loadingMore} />}
    <div className="chat-main">
      <main className="scroll messages" ref={feed} onScroll={trackScroll} onClick={e => {
        // Opening a long command changes the distance to the bottom without
        // firing a scroll event. Keep the next sync from skipping past it.
        if ((e.target as Element).closest(".activity-toggle, summary")) requestAnimationFrame(trackScroll);
      }}>
        {!guest && page?.nextCursor && <Action className="more" disabled={loadingMore} onClick={more}>
          {loadingMore ? tr("正在加载…", "Loading…") : tr("加载更早的记录", "Load earlier messages")}</Action>}
        {loading && !outgoing.length && !historyError && <Empty>{tr("正在读取会话…", "Loading session…")}</Empty>}
        {!loading && !outgoing.length && !items?.length && <Empty>{guest ? tr("给 Codex 发一条文字消息", "Send a text message to Codex") :
          workbuddy ? tr("暂无文字记录", "No text yet") : diff ? tr("当前记录中没有文件变更", "No file changes") : tr("发送消息，开始会话", "Send a message to start")}</Empty>}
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
      {away && <Action className="icon jump" aria-label={tr("回到最新", "Latest")} onClick={() => {
        if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
      }}><ArrowDown size={19} /></Action>}
    </div>
    {problem && <Notice text={problem} dismiss={() => setProblem("")} />}
    {view ? <p className="readonly">{state.readOnly ? tr("此设备仅可查看", "Read-only device") :
      workBuddyWarning || (workbuddy && !running ? tr("此会话暂时只可查看", "Temporarily read-only") : tr("此会话由电脑端控制，请在电脑上操作", "This session is controlled from the computer."))}</p> :
      <form className="composer" onSubmit={e => { e.preventDefault(); send(); }} onPaste={e => {
        if (textOnly || busy) return;
        const images = Array.from(e.clipboardData.files).filter(file => file.type.startsWith("image/"));
        if (!images.length) return;
        e.preventDefault();
        addFiles(images);
      }}>
        {waiting && <small className="queue-note">{prompts.length
          ? tr("请先在上方卡片中回复。", "Respond in the card above first.")
          : tr("Codex 正在等待回复，请先在电脑端处理。", "Codex is waiting for your response on the computer.")}</small>}
        {queue && !waiting && !phase && <small className="queue-note">{running ? tr("电脑正在执行任务，新消息将在本轮结束后处理。", "New messages will be handled after the current task.") :
          tr("电脑已打开此会话，消息将排队发送。", "Session open on desktop. Messages will be queued.")}</small>}
        {queue && customModel && <Action type="button" className="more" onClick={() => {
          setModel(""); setEffort("");
        }}>{tr("改用电脑的模型设置", "Use desktop model settings")}</Action>}
        {!textOnly && direct && running && thread?.turnId &&
          <small>{tr("实时共享 · 手机和 DevLauncher「共享会话」都可追加指令或停止。", "Shared live. Add instructions or stop on mobile or desktop.")}</small>}
        {!textOnly && direct && running && !thread?.turnId && <small>{tr("等待电脑同步当前任务，暂时无法追加指令。", "Waiting for desktop sync before accepting instructions.")}</small>}
        {!imagesOnly && <small>{queue ? tr("移除非图片附件后即可排队发送。", "Remove non-image attachments to queue this message.") : tr("临时附件在电脑上保留约 1 小时。", "Temporary files stay on your computer for about an hour.")}</small>}
        {files.length > 0 && <div className="files">{files.map((file, i) =>
          <Action key={i} type="button" disabled={busy} onClick={() => setFiles(files.filter((_, j) => i !== j))}>
            <span className="truncate">{file.name}</span><X size={15} />
          </Action>)}</div>}
        <Draft aria-label={tr("消息", "Message")} rows={2} value={sending ? "" : message} disabled={busy} maxLength={textOnly ? 8000 : 64000}
          placeholder={queue ? tr("发送排队消息…", "Queue a message…") : running ? textOnly ? tr("可先写下一条消息…", "Draft the next message…") : tr("追加指令…", "Add instructions…") :
            workbuddy ? tr("给 WorkBuddy 发消息…", "Message WorkBuddy…") : tr("给 Codex 发消息…", "Message Codex…")}
          onChange={e => setMessage(e.target.value)}
          onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing) send(); }} />
        <div className="toolbar">
          {guest && <span className="guest-compose">{otherGuestReply ? tr("另一条对话正在回复", "Another chat is active") : tr("仅支持文字", "Text only")}</span>}
          {workbuddy && <small className="queue-note wb-hint">{tr("仅文字续聊，无法读写文件或运行命令", "Text only. Files and commands unavailable.")}<br />{tr("请勿在两端同时发送，重开桌面对话可查看回复", "Send from one device at a time. Reopen desktop chat to see replies.")}</small>}
          {!textOnly && <>
            <input ref={filePicker} type="file" multiple hidden accept={queue ? imageTypes.join(",") : undefined} onChange={e => {
              addFiles(e.target.files); e.target.value = "";
            }} />
            <Action type="button" className="icon" aria-label={tr("添加附件", "Attach")} disabled={busy}
              onClick={() => filePicker.current?.click()}><Paperclip size={20} /></Action>
          </>}
          {!textOnly && !fixed && <>
            <Picker aria-label={tr("模型", "Model")} options={modelOptions} disabled={busy || modelOptions.length < 2}
              value={model || inherited?.id || ""} onValueChange={value => {
                setModel(value === inherited?.id ? "" : value);
                setEffort("");
              }} />
            <Picker aria-label={tr("推理强度", "Reasoning effort")} options={effortOptions}
              disabled={busy || effortOptions.length < 2} value={effort || inheritedEffort}
              onValueChange={value => setEffort(value === currentEffort ? "" : value)} />
          </>}
          {direct && thread?.turnId && <Action type="button" intent="danger" disabled={blocked} className="icon danger stop"
            aria-label={textOnly ? tr("停止回复", "Stop reply") : tr("停止任务", "Stop task")} onClick={async () => {
              if (await confirmAction(textOnly ? tr("停止当前回复？", "Stop this reply?") : tr("停止当前任务？已执行的操作会保留。", "Stop this task? Completed actions will remain.")) && mounted.current) {
                void mutate(() => api("interrupt", { threadId, turnId: thread.turnId }, state.identity));
              }
            }}><Square size={16} fill="currentColor" /></Action>}
          {queue ? <Action type="submit" intent="primary" className="primary queue-send" disabled={!canSend}>
            {tr("排队发送", "Queue")}<ArrowUp size={18} aria-hidden="true" />
          </Action> : !(textOnly && running) && <Action type="submit" intent="primary" className="icon send" aria-label={running ? tr("追加指令", "Guide") : tr("发送", "Send")}
            disabled={!canSend}><ArrowUp /></Action>}
        </div>
      </form>}
  </div>;
}
