import { t as tr } from "./locale";
import { office, officeUrl } from "./office-route";
import { monitor, onDirect, lastLan } from "./transport";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, issue, threadBatch, Unpaired, type Snapshot } from "./api";

const preference = "codex-remote.notifications";
const grantKey = "codex-remote.identity";

// This marker identifies a grant, never its cookie or pairing code. A change
// reaches other tabs immediately, without waiting for their next SSE refresh.
export function changeGrant(identity?: string, previous?: string) {
  if (office) return;
  try {
    const current = localStorage.getItem(grantKey);
    if ((previous && previous !== current) || identity === current) return;
    localStorage.removeItem(preference);
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("codex-remote.star.")) localStorage.removeItem(key);
    }
    if (identity) localStorage.setItem(grantKey, identity);
    else localStorage.removeItem(grantKey);
  } catch { /* Restricted storage: rely on the server's identity check. */ }
  if (canNotify()) {
    void navigator.serviceWorker.getRegistration().then(async sw => {
      for (const notification of await sw?.getNotifications() ?? []) notification.close();
    }).catch(() => {});
  }
}

export function canNotify() {
  return window.isSecureContext && "Notification" in window && "serviceWorker" in navigator;
}

export function notificationsOn() {
  try {
    return canNotify() && Notification.permission === "granted" && localStorage.getItem(preference) === "1";
  } catch { return false; }
}

export async function toggleNotifications() {
  if (notificationsOn()) {
    localStorage.removeItem(preference);
    return;
  }
  if (await Notification.requestPermission() !== "granted") throw Error(tr("请在浏览器设置中允许通知", "Allow notifications in browser settings"));
  await navigator.serviceWorker.register("/sw.js");
  localStorage.setItem(preference, "1");
}

function allThreads(state: Snapshot) {
  const rows = [...state.threads, ...(state.threadPage?.busy ?? [])];
  return [...new Map(rows.map(row => [row.id, row])).values()];
}

function notifyChanges(before: Snapshot, after: Snapshot) {
  if (before.guest || after.guest || before.identity !== after.identity || !notificationsOn()) return;
  const last = new Map(allThreads(before).map(thread => [thread.id, thread.status]));
  const requests = new Set(before.requests.map(prompt => prompt.id));
  const show = (threadId: string, body: string) => {
    // Keep project names, message text and command output off the lock screen.
    void navigator.serviceWorker.ready.then(sw => {
      if (notificationsOn() && localStorage.getItem(grantKey) === after.identity) {
        return sw.showNotification(tr("远程办公", "Remote Office"), {
          tag: threadId, data: { threadId }, icon: "/icon.svg", body,
        });
      }
    }).catch(() => {});
  };
  for (const thread of allThreads(after)) {
    if (!last.has(thread.id) || last.get(thread.id) === thread.status) continue;
    if (thread.status === "failed") show(thread.id, tr("任务执行失败", "Task failed"));
    if (thread.status === "completed") show(thread.id, tr("任务已完成", "Task completed"));
    if (thread.status === "waiting") show(thread.id, tr("有任务等待确认", "Approval needed"));
  }
  for (const prompt of after.requests) {
    if (!requests.has(prompt.id)) show(prompt.threadId, tr("有任务等待确认", "Approval needed"));
  }
}

// Only snapshot reads are retried. Keep the workspace mounted on transient
// failures so the composer retains its draft without persisting it to disk.
export function useSnapshot(onUnpaired: () => void, identity?: string) {
  const [state, setState] = useState<Snapshot>();
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [revision, setRevision] = useState(0);
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  const read = useRef<() => void>(() => {});
  const selection = useRef("");
  const [applied, setApplied] = useState("");
  const selectThreads = useCallback((next: string) => {
    if (selection.current === next) return;
    selection.current = next;
    read.current();
  }, []);
  const refresh = useCallback(() => read.current(), []);

  useEffect(() => {
    let closed = false;
    let loading: AbortController | undefined;
    let dirty = false;
    let previous: Snapshot | undefined;
    let pending: number | undefined;
    let poll: number | undefined;
    let source: EventSource | undefined;
    let stopMonitor: (() => void) | undefined;
    let warmIdentity: string | undefined;
    try {
      const hint = !office && lastLan();
      if (hint && hint === (identity ?? localStorage.getItem(grantKey))) warmIdentity = hint;
    } catch { /* HTTPS bootstrap */ }
    let failures = 0;
    let lastRead = 0;
    function schedule() {
      if (closed || pending != null || (document.hidden && !notificationsOn())) return;
      // Deliver the leading change immediately, coalescing subsequent token bursts.
      pending = window.setTimeout(update, Math.max(0, lastRead + 200 - Date.now()));
    }
    function disconnect() {
      loading?.abort();
      loading = undefined;
      dirty = false;
      source?.close();
      source = undefined;
      window.clearTimeout(pending);
      window.clearTimeout(poll);
      pending = undefined;
    }
    function lock() {
      closed = true;
      stopMonitor?.();
      stopMonitor = undefined;
      disconnect();
      previous = undefined;
      setState(undefined);
      onUnpaired();
    }
    function switchGrant(event: StorageEvent) {
      if (!office && event.key === grantKey && (previous?.identity ?? identity) !== event.newValue) lock();
    }
    function subscribe() {
      if (onDirect() || office?.purpose === "files") return;
      if (typeof EventSource === "undefined" || (source && source.readyState !== EventSource.CLOSED)) return;
      // A proxy error can permanently close EventSource. A successful GET
      // re-establishes it, also avoiding a reconnect loop on expired cookies.
      const stream = new EventSource(officeUrl("events"));
      source = stream;
      let connected = false, resuming = false;
      stream.onopen = () => {
        if (source !== stream) return;
        connected = true;
        // Cover changes between the snapshot and the first or resumed stream.
        if (resuming) void update(true);
        else schedule();
        resuming = false;
      };
      stream.onmessage = () => { if (source === stream) schedule(); };
      stream.onerror = () => {
        if (source !== stream || !connected) return;
        connected = false;
        resuming = true;
        schedule();
      };
    }
    function switchRoute() {
      source?.close();
      source = undefined;
      if (!closed && !document.hidden && navigator.onLine) void update(true);
    }
    function offline() {
      disconnect();
      setRefreshing(false);
      setError(tr("网络已断开，联网后将自动重连", "Offline. Reconnecting when online."));
      poll = window.setTimeout(update, 15000);
    }
    function resume() {
      if (!document.hidden) void update(true);
    }
    function visibility() {
      if (document.hidden) {
        if (!notificationsOn()) {
          window.clearTimeout(poll);
          window.clearTimeout(pending);
          pending = undefined;
        }
        return;
      }
      // Some mobile browsers keep a dead EventSource marked OPEN after sleep.
      source?.close();
      source = undefined;
      resume();
    }
    async function update(force = false) {
      window.clearTimeout(pending);
      window.clearTimeout(poll);
      pending = undefined;
      if (closed) return;
      if (loading && !force) {
        dirty = true;
        // A slow dashboard must not hold back replies from the active thread.
        lastRead = Date.now();
        if (previous) setRevision(n => n + 1);
        return;
      }
      loading?.abort();
      dirty = false;
      const attempt = loading = new AbortController();
      lastRead = Date.now();
      setRefreshing(true);
      // The active thread can refresh in parallel with the dashboard. Both
      // reads must still present the identity that owns the mounted view.
      if (previous) {
        if (force) setRefreshEpoch(n => n + 1);
        else setRevision(n => n + 1);
      }
      try {
        const selected = selection.current;
        const current = await api<Snapshot>("state?limit=" + threadBatch + selected, undefined, previous?.identity ?? identity ?? warmIdentity, attempt.signal);
        if (closed || attempt !== loading) return;
        if (!Array.isArray(current?.threads) || !Array.isArray(current.projects) || !Array.isArray(current.requests)) {
          throw Error(tr("服务响应异常", "Invalid response"));
        }
        failures = 0;
        if ((identity && identity !== current.identity) ||
            (previous && (previous.identity !== current.identity || !!previous.guest !== !!current.guest))) {
          lock();
          return;
        }
        if (!previous && current.identity) changeGrant(current.identity);
        if (!office && previous) notifyChanges(previous, current);
        if (warmIdentity && (current.identity !== warmIdentity || current.guest || current.transport !== "public")) {
          stopMonitor?.();
          stopMonitor = undefined;
          warmIdentity = undefined;
        }
        if (!office && !stopMonitor && current.transport && current.identity) {
          stopMonitor = monitor(current.identity, current.transport, !!current.guest, schedule, switchRoute);
        }
        previous = current;
        setApplied(selected);
        setState(current);
        setError("");
        subscribe();
      } catch (error) {
        if (closed || attempt !== loading) return;
        if (error instanceof Unpaired) {
          if (previous?.identity) changeGrant(undefined, previous.identity);
          lock();
          return;
        }
        source?.close();
        source = undefined;
        failures++;
        const reason = error instanceof TypeError || error instanceof DOMException ? tr("连接中断", "Disconnected") : issue(error);
        setError(reason + tr("，正在自动重连…", ". Reconnecting…"));
      } finally {
        if (!closed && attempt === loading) {
          loading = undefined;
          setRefreshing(false);
          const active = previous && allThreads(previous).some(t => t.status === "active" || t.status === "waiting");
          const fallback = onDirect() || (source && source.readyState === EventSource.OPEN) ? 15000 : active ? 1500 : 5000;
          const retry = failures ? Math.min(15000, 1000 * 2 ** Math.min(failures - 1, 4)) : fallback;
          poll = window.setTimeout(update, document.hidden ? 15000 : retry);
          if (dirty && !failures) schedule();
          dirty = false;
        }
      }
    }
    if (warmIdentity) stopMonitor = monitor(warmIdentity, "public", false, schedule, switchRoute);
    read.current = () => void update(true);
    void update();
    window.addEventListener("offline", offline);
    window.addEventListener("storage", switchGrant);
    window.addEventListener("online", resume);
    window.addEventListener("pageshow", resume);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      closed = true;
      stopMonitor?.();
      stopMonitor = undefined;
      disconnect();
      window.removeEventListener("offline", offline);
      window.removeEventListener("storage", switchGrant);
      window.removeEventListener("online", resume);
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [onUnpaired, identity]);
  return { state, error, refresh, refreshing, revision, refreshEpoch, selectThreads, applied };
}
