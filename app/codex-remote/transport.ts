import { t as tr } from "./locale";
import { useSyncExternalStore } from "react";
import { Direct } from "./direct";

export type Route = "lan" | "public" | "preview";
type Connection = { route: Route | "unknown" | "reconnecting"; ms?: number };
let status: Connection = { route: "unknown" };
let active: { identity: string; link: Direct } | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(next: Connection) {
  status = next;
  listeners.forEach(fn => fn());
}
export const useConnection = () => useSyncExternalStore(subscribe, () => status);
export const onDirect = () => !!active;

export async function remoteFetch(path: string, identity: string | undefined, init: RequestInit & { signal: AbortSignal }) {
  const direct = active;
  if (direct && direct.identity === identity && path !== "logout" && path !== "pair") {
    try {
      return await direct.link.request(path, init.body as string | undefined, init.signal);
    } catch (error) {
      if (init.signal.aborted && !init.body) throw error;
      direct.link.close();
      // A lost receipt is ambiguous. Even if HTTPS is already available,
      // replaying a send, an approval or an interrupt could act twice.
      if (init.body) throw Error(tr("连接切换，未收到操作确认。请先核对会话记录，避免重复提交。", "Network changed before confirmation. Check the session before resending."));
    }
  }
  return fetch("/api/" + path, init);
}

// An established LAN session keeps its own change feed and heartbeat.
// The public endpoint remains the bootstrap and fallback for the same page.
export function monitor(identity: string, route: Route, guest: boolean, change: () => void, switchRoute: () => void) {
  let disposed = false, checking = false, nextAttempt = 0;
  let candidate: Direct | undefined;
  let probe: AbortController | undefined;
  publish({ route });

  async function tryLan() {
    if (guest || route !== "public" || typeof RTCPeerConnection === "undefined" ||
        active || candidate || Date.now() < nextAttempt) return;
    nextAttempt = Date.now() + 30000;
    try {
      const link: Direct = new Direct(identity, () => {
        if (active?.link !== link) return;
        active = undefined;
        if (disposed) return;
        publish({ route: "reconnecting" });
        switchRoute();
        void ping();
      }, () => { if (active?.link === link) change(); });
      candidate = link;
      const ms = await link.connect();
      if (disposed || link.closed) return link.close();
      active = { identity, link };
      publish({ route: "lan", ms });
      switchRoute();
    } catch { candidate?.close(); }
    finally { candidate = undefined; }
  }

  async function ping() {
    if (disposed || checking || document.hidden) return;
    checking = true;
    probe = new AbortController();
    const timer = window.setTimeout(() => probe?.abort(), 3000);
    const current = active;
    const start = performance.now();
    try {
      const response = current ? await current.link.request("ping", undefined, probe.signal) :
        await fetch("/api/ping", { credentials: "same-origin", redirect: "error", cache: "no-store",
          headers: { "X-Codex-Identity": identity }, signal: probe.signal });
      const expected = current ? "lan" : route;
      if (!response.ok) throw Error();
      const pong = await response.json();
      if (pong.route !== expected) throw Error();
      if (!disposed && current === active) {
        publish({ route: expected, ms: performance.now() - start });
        // Older servers only return the route and still support negotiation.
        if (!current && !document.hidden && pong.directAvailable !== false) void tryLan();
      }
    } catch {
      if (!disposed && current === active) {
        publish({ route: "reconnecting" });
        if (current) current.link.close();
        else change();
      }
    } finally {
      checking = false;
      window.clearTimeout(timer);
      if (!disposed && current && !active) void ping();
    }
  }
  function check() {
    if (document.hidden || disposed) return;
    void ping();
  }
  function resume() {
    if (!document.hidden) {
      nextAttempt = 0;
      check();
    }
  }
  function offline() {
    publish({ route: "reconnecting" });
    candidate?.close();
    active?.link.close();
  }
  check();
  const timer = window.setInterval(check, 8000);
  const network = (navigator as Navigator & { connection?: EventTarget }).connection;
  network?.addEventListener("change", resume);
  window.addEventListener("online", resume);
  window.addEventListener("offline", offline);
  window.addEventListener("pageshow", resume);
  document.addEventListener("visibilitychange", resume);
  return () => {
    disposed = true;
    window.clearInterval(timer);
    network?.removeEventListener("change", resume);
    window.removeEventListener("online", resume);
    window.removeEventListener("offline", offline);
    window.removeEventListener("pageshow", resume);
    document.removeEventListener("visibilitychange", resume);
    probe?.abort();
    candidate?.close();
    active?.link.close();
    publish({ route: "unknown" });
  };
}

// Keep long screenshot histories from starving live messages and heartbeats.
const pictures = new Set<Promise<unknown>>();
export async function directImage(path: string, signal: AbortSignal) {
  const owner = active?.identity;
  if (!owner) return;
  while (pictures.size >= 3) await Promise.race(pictures);
  signal.throwIfAborted();
  const request = readImage(path, owner, signal);
  const slot = request.catch(() => {});
  pictures.add(slot);
  try { return await request; } finally { pictures.delete(slot); }
}

async function readImage(path: string, owner: string, signal: AbortSignal) {
  const response = await remoteFetch(path, owner, {
    signal, cache: "no-store", credentials: "same-origin", redirect: "error",
    headers: { "X-Codex-Identity": owner },
  });
  if (!response.ok) throw Error();
  return response.blob();
}
