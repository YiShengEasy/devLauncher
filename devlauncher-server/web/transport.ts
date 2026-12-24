import { t as tr } from "./locale";
import { useSyncExternalStore } from "react";
import { releaseTurn, turnConfig } from "./public/desktop/lan.js";
import { office, officeUrl } from "./office-route";
import { Direct } from "./direct";

export type Route = "lan" | "public" | "preview";
type Connection = { route: Route | "p2p" | "turn" | "direct" | "unknown" | "reconnecting"; ms?: number };
let status: Connection = { route: "unknown" };
let active: { identity: string; link: Direct } | undefined;
// The embedded desktop keeps its transport briefly across tab switches.
// Reserve until its actual unmount, even if chat's monitor is restarted.
const desktops = new Map<string, number>();
const desktopChanges = new Set<() => void>();
export function reserveDesktop(identity: string) {
  desktops.set(identity, (desktops.get(identity) ?? 0) + 1);
  desktopChanges.forEach(notify => notify());
  return () => {
    const remaining = (desktops.get(identity) ?? 1) - 1;
    if (remaining) desktops.set(identity, remaining);
    else desktops.delete(identity);
    desktopChanges.forEach(notify => notify());
  };
}
// A hint only. The HTTPS signaling endpoint authenticates each new peer.
const lanKey = "codex-remote.last-lan";
export function lastLan() {
  try { return sessionStorage.getItem(lanKey); } catch { return null; }
}
let restoring: { identity: string; ready: Promise<void> } | undefined;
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
export function uploadLink(identity: string) {
  if (active?.identity === identity && active.link.route !== "turn") return active.link;
}
export const onDirect = () => !!active;

export async function remoteFetch(path: string, identity: string | undefined, init: RequestInit & { signal: AbortSignal }) {
  if (office) return fetch(officeUrl(path), init);
  // Give a known LAN a short head start. Never queue writes behind discovery.
  if (!init.body && restoring && restoring.identity === identity) {
    await restoring.ready;
    init.signal.throwIfAborted();
  }
  const direct = active;
  // Reserve the limited TURN allocation for interactive traffic. Route file
  // bodies over the existing paired HTTPS endpoint before sending any bytes.
  const bulkRelay = direct?.link.route === "turn" && (path === "upload" || path.startsWith("file?"));
  if (!bulkRelay && direct && direct.identity === identity && path !== "logout" && path !== "pair" && path !== "desktop") {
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

// Compare the same ping in the same time window. Heartbeats from several
// seconds ago and samples queued behind a file transfer bias the result.
async function compareLinks(current: Direct, next: Direct, signal: AbortSignal) {
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = window.setTimeout(abort, 3000);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const baseline = [], candidate = [];
    const directTie = current.route === "turn" && next.route !== "turn";
    let wins = 0;
    for (let round = 0; round < 4 && baseline.length < 3; round++) {
      const [a, b] = await Promise.all([current.sample(controller.signal), next.sample(controller.signal)]);
      if (a.busy || b.busy) continue;
      baseline.push(a.ms);
      candidate.push(b.ms);
      if (b.ms < a.ms || (directTie && b.ms === a.ms)) wins++;
    }
    if (baseline.length < 3) return undefined;
    const activeMs = baseline.sort((a, b) => a - b)[1];
    const ms = candidate.sort((a, b) => a - b)[1];
    // Require consistent wins for small gains, not a permanent threshold
    // that would prevent a genuinely faster path from ever taking over.
    const close = activeMs - ms < Math.max(2, activeMs * 0.05);
    const faster = ms < activeMs || (directTie && ms === activeMs);
    return { ms, prefer: faster && wins >= (close ? 3 : 2) };
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    abort();
  }
}

// Keep the relay timeout independent of the concurrent direct handshake.
// AbortSignal.any is unavailable in older mobile WebKit.
async function relayLease(identity: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = window.setTimeout(abort, 6500);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await turnConfig(identity, controller.signal);
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

// An established WebRTC session keeps its own change feed and heartbeat.
// The public endpoint remains the bootstrap and fallback for the same page.
export function monitor(identity: string, route: Route, guest: boolean, change: () => void, switchRoute: () => void) {
  let disposed = false, nextAttempt = 0;
  let missed = 0, retryDelay = 15000;
  let unstableDrops = 0, allowP2p = false;
  let allowTurn = false;
  let standby: Direct | undefined;
  let networkEpoch = 0, activeEpoch = 0, activeSince = 0;
  let relayRetryAt = 0, relayDelay = 15000;
  let relayProbe: AbortController | undefined;
  let desktop = desktops.has(identity);
  let recheck: number | undefined;
  function desktopChanged() {
    if (desktop === desktops.has(identity)) return;
    desktop = desktops.has(identity);
    window.clearTimeout(recheck);
    if (desktop) {
      relayProbe?.abort();
      dropStandby();
    } else {
      // Let the iframe release its lease before requesting a fresh comparison.
      recheck = window.setTimeout(() => {
        nextAttempt = 0;
        check();
      }, 200);
    }
  }
  function dropStandby() {
    const link = standby;
    standby = undefined;
    link?.close();
  }
  function park(link: Direct) {
    if (desktop || !allowTurn || !link.expiresAt || link.expiresAt <= Date.now() + 45_000 ||
        disposed || document.hidden || !link.setPaused(true)) return false;
    if (standby !== link) dropStandby();
    standby = link;
    return true;
  }
  let discovery: AbortController | undefined;
  const retiring = new Set<Direct>();
  let probe: AbortController | undefined;
  let preferLan = route === "public" && !guest && lastLan() === identity;
  let wakingLink: Direct | undefined;
  let longSleep = false;
  let hiddenAt = 0;
  publish({ route: preferLan ? "unknown" : route });

  const network = (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection;
  const connectionType = () => network?.type;
  async function tryLan() {
    const old = active;
    if (disposed || guest || route !== "public" || typeof RTCPeerConnection === "undefined" ||
        discovery || Date.now() < nextAttempt || (old && old.identity !== identity)) return;
    if (standby && (!allowTurn || standby.closed || (standby.expiresAt ?? 0) <= Date.now() + 45_000)) dropStandby();
    const expires = old?.link.expiresAt;
    const renewing = expires != null && expires <= Date.now() + 45_000;
    const type = connectionType();
    const hostFirst = allowP2p && type !== "cellular" &&
      (type === "wifi" || type === "ethernet" || (!old && preferLan));
    const retry = old?.link.route === "turn" ? 16_000 : old ? 30_000 : retryDelay;
    nextAttempt = Date.now() + retry;
    if (expires && !renewing) nextAttempt = Math.min(nextAttempt, expires - 45_000);
    const negotiation = discovery = new AbortController();
    const { signal } = negotiation;
    // A winner is usable immediately, even while another candidate is still
    // negotiating. Late results compete with the winner, never a stale path.
    let incumbent = old;
    const current = () => !disposed && !document.hidden && !signal.aborted && active === incumbent;
    async function probeLink(p2p: boolean, turn: boolean) {
      if (!current()) return false;
      // A live TURN remains usable and may renew. Only speculative TURN
      // requests yield to desktop. Direct probes and receipts stay alive.
      const optional = turn && !(renewing && incumbent === old);
      if (optional && desktop) return false;
      const warm = turn ? standby : undefined;
      if (turn && !warm) {
        if (Date.now() < relayRetryAt) return false;
        // An abandoned request may still consume a server allocation. Apply
        // the floor before sending, even if a page wake aborts the response.
        relayRetryAt = Date.now() + 8000;
      }
      const speculative = optional ? new AbortController() : undefined;
      const abortRelay = () => speculative?.abort();
      if (speculative) {
        relayProbe = speculative;
        negotiation.signal.addEventListener("abort", abortRelay, { once: true });
      }
      const signal = speculative?.signal ?? negotiation.signal;
      if (warm) standby = undefined;
      let candidate = warm;
      let unclaimed: RTCIceServer | undefined;
      const cancel = () => candidate?.close();
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const relay = turn && !warm ? await relayLease(identity, signal) : undefined;
        unclaimed = relay?.ice;
        if (!current() || signal.aborted) return false;
        const link: Direct = warm ?? new Direct(identity, () => {
          retiring.delete(link);
          if (standby === link) standby = undefined;
          if (active?.link !== link) return;
          active = undefined;
          if (disposed || document.hidden) return;
          // Keep HTTPS active longer after each short-lived session.
          unstableDrops = performance.now() - activeSince < 60000 ? Math.min(5, unstableDrops + 1) : 0;
          nextAttempt = standby ? 0 : Date.now() + Math.min(120000, 7000 * 2 ** Math.max(0, unstableDrops - 1));
          missed = 0;
          publish({ route: "reconnecting" });
          if (wakingLink === link) restoreLan();
          switchRoute();
          if (standby) void tryLan();
          if (!restoring) void ping();
        }, () => { if (active?.link === link) change(); }, p2p, relay?.ice, relay?.expiresAt, true);
        candidate = link;
        unclaimed = undefined;
        let ms = warm ? (incumbent ? 0 : await link.measure()) :
          await link.connect(turn ? 9500 : !p2p && (hostFirst || preferLan) ? 3200 : 6500);
        if (!current() || signal.aborted || link.closed || (turn && !allowTurn)) return false;
        if (turn) {
          relayDelay = 15000;
          if (!warm) relayRetryAt = Date.now() + 8000;
        }
        while (incumbent && !(renewing && turn && incumbent === old)) {
          const against = incumbent.link;
          const result = await compareLinks(against, link, signal);
          if (!current() || signal.aborted || link.closed || (turn && !allowTurn)) return false;
          if (incumbent.link !== against) continue;
          if (!result?.prefer) {
            if (turn && park(link)) candidate = undefined;
            if (!result) nextAttempt = Math.min(nextAttempt, Date.now() + 8000);
            return false;
          }
          ms = result.ms;
          break;
        }
        const previous = incumbent?.link;
        if (!link.setPaused(false)) return false;
        candidate = undefined;
        nextAttempt = Date.now() + (link.route === "turn" ? 8000 : 30_000);
        missed = 0;
        retryDelay = 15000;
        preferLan = link.route === "lan";
        try {
          if (preferLan) sessionStorage.setItem(lanKey, identity);
          else sessionStorage.removeItem(lanKey);
        } catch { /* private mode */ }
        activeSince = performance.now();
        incumbent = active = { identity, link };
        if (previous && (activeEpoch !== networkEpoch || previous.route !== "turn" || !park(previous))) {
          retiring.add(previous);
          previous.retire();
        }
        activeEpoch = networkEpoch;
        publish({ route: link.route, ms });
        switchRoute();
        return true;
      } catch {
        if (turn && !signal.aborted && !disposed) {
          relayRetryAt = Date.now() + (renewing ? 8000 : relayDelay);
          relayDelay = Math.min(120000, relayDelay * 2);
        }
        return false;
      } finally {
        if (unclaimed) releaseTurn(unclaimed);
        if (speculative) {
          negotiation.signal.removeEventListener("abort", abortRelay);
          if (relayProbe === speculative) relayProbe = undefined;
        }
        signal.removeEventListener("abort", cancel);
        candidate?.close();
      }
    }

    try {
      if (old && old.link.route !== "turn") {
        // Check a relay even for a working direct channel. No fixed RTT
        // threshold should pin a mobile user to a slower connection.
        const attempts = [];
        if (allowP2p && old.link.route === "lan" && type === "cellular") attempts.push(probeLink(true, false));
        if (hostFirst && old.link.route !== "lan") attempts.push(probeLink(false, false));
        if (allowTurn) attempts.push(probeLink(true, true));
        await Promise.all(attempts);
        return;
      }
      if (hostFirst && !standby && await probeLink(false, false) && old && !renewing) return;
      if (!current()) return;
      const attempts = [];
      if (!hostFirst || incumbent === old) attempts.push(probeLink(allowP2p, false));
      if (allowTurn && (!old || renewing)) attempts.push(probeLink(true, true));
      await Promise.all(attempts);
      if (current() && incumbent === old) {
        if (renewing) nextAttempt = Date.now() + 8000;
        else if (!old) retryDelay = Math.min(120000, retryDelay * 2);
      }
    } finally {
      discovery = undefined;
      // A network wake may arrive while a previous handshake is expiring.
      if (!disposed && !nextAttempt && !document.hidden && (!active || allowP2p)) void tryLan();
    }
  }

  function restoreLan() {
    if (disposed || document.hidden || !preferLan || active || discovery || restoring) return false;
    nextAttempt = 0;
    retryDelay = 15000;
    const attempt = tryLan();
    // One HTTPS signaling round trip can take over a second. On a known
    // cellular handoff let the public read proceed without waiting.
    const grace = (navigator as Navigator & { connection?: { type?: string } }).connection?.type === "cellular" ? 0 : 1400;
    const pending = restoring = { identity, ready: Promise.race([
      attempt, new Promise<void>(resolve => window.setTimeout(resolve, grace)),
    ]) };
    void pending.ready.then(() => {
      if (restoring === pending) restoring = undefined;
      if (!disposed && !active && !document.hidden) void ping();
    });
    return true;
  }

  async function ping(waking = false) {
    if (disposed || probe || document.hidden) return;
    const attempt = probe = new AbortController();
    const current = active;
    if (waking) wakingLink = current?.link;
    // A frozen RTC channel can still report "open" after unlocking a phone.
    // Bound the resume check separately from ordinary heartbeat jitter.
    const timeout = current && waking ? (longSleep ? 450 : 1500) : !current && route === "public" ? 6500 : 3000;
    const timer = window.setTimeout(() => attempt.abort(), timeout);
    const start = performance.now();
    try {
      const response = current ? await current.link.request("ping", undefined, attempt.signal) :
        await fetch("/api/ping", { credentials: "same-origin", redirect: "error", cache: "no-store",
          headers: { "X-Codex-Identity": identity }, signal: attempt.signal });
      const expected = current ? "lan" : route;
      if (!response.ok) throw Error();
      const pong = await response.json();
      if (pong.route !== expected && !(current && (pong.route === "p2p" || pong.route === "turn"))) throw Error();
      if (!disposed && probe === attempt && current === active) {
        missed = 0;
        const ms = performance.now() - start;
        const measured = current?.link.route ?? route;
        publish({ route: measured, ms });
        // A paired phone can be approved while already on LAN. Refresh
        // capabilities without replacing a healthy link. Older direct
        // heartbeats omit both flags, so retain their HTTPS negotiation.
        if (!current || typeof pong.p2pAvailable === "boolean") {
          if (!allowP2p && pong.p2pAvailable === true) {
            nextAttempt = 0;
            retryDelay = 15000;
          }
          allowP2p = pong.p2pAvailable === true;
          allowTurn = allowP2p && pong.turnAvailable === true;
          if (!allowTurn) dropStandby();
        }
        if (current && allowP2p && !document.hidden) void tryLan();
        if (current) void current.link.updateRoute().then(() => {
          if (!disposed && current === active && current.link.route !== measured && status.route === measured) {
            publish({ route: current.link.route, ms });
          }
        });
        // Older servers only return the route and still support negotiation.
        if (!current && !document.hidden && pong.directAvailable !== false) void tryLan();
      }
    } catch {
      if (!disposed && probe === attempt && current === active) {
        // One delayed probe must not tear down a working data channel.
        if (!(waking && current) && ++missed < 2) return;
        publish({ route: "reconnecting" });
        if (current) current.link.close();
        else change();
      }
    } finally {
      window.clearTimeout(timer);
      if (probe === attempt) {
        wakingLink = undefined;
        probe = undefined;
        if (!disposed && current && !active && !restoring) void ping();
      }
    }
  }
  function check() {
    if (document.hidden || disposed || restoring) return;
    void ping();
  }
  function resume() {
    if (!document.hidden) {
      retryDelay = 15000;
      nextAttempt = 0;
      if (!restoreLan()) check();
    }
  }
  function visibility() {
    probe?.abort();
    wakingLink = undefined;
    probe = undefined;
    if (document.hidden) {
      hiddenAt = Date.now();
      discovery?.abort();
      dropStandby();
      return;
    }
    // The gateway expires idle peers after 65s. A suspended tab can still
    // report an open channel until its first write. Probe it before replacing it.
    const slept = hiddenAt && Date.now() - hiddenAt;
    hiddenAt = 0;
    longSleep = slept > 65000;
    if (active?.link.route === "turn") nextAttempt = 0;
    if (!restoreLan() && !restoring) void ping(true);
  }
  function offline() {
    networkEpoch++;
    publish({ route: "reconnecting" });
    discovery?.abort();
    dropStandby();
    for (const link of retiring) link.close();
    active?.link.close();
  }
  function pagehide(event: PageTransitionEvent) {
    discovery?.abort();
    dropStandby();
    if (event.persisted) return;
    disposed = true;
    probe?.abort();
    for (const link of retiring) link.close();
    active?.link.close();
  }
  desktopChanges.add(desktopChanged);
  if (!restoreLan()) check();
  const timer = window.setInterval(check, 8000);
  // Chromium also fires change for RTT/bandwidth estimates on the same network.
  let lastType = connectionType();
  function networkChanged() {
    const type = connectionType();
    if (type === lastType) return;
    lastType = type;
    networkEpoch++;
    discovery?.abort();
    dropStandby();
    unstableDrops = 0;
    resume();
  }
  network?.addEventListener("change", networkChanged);
  window.addEventListener("online", resume, true);
  window.addEventListener("offline", offline);
  window.addEventListener("pageshow", resume, true);
  window.addEventListener("pagehide", pagehide, true);
  document.addEventListener("visibilitychange", visibility, true);
  return () => {
    disposed = true;
    desktopChanges.delete(desktopChanged);
    window.clearTimeout(recheck);
    if (restoring?.identity === identity) restoring = undefined;
    window.clearInterval(timer);
    network?.removeEventListener("change", networkChanged);
    window.removeEventListener("online", resume, true);
    window.removeEventListener("offline", offline);
    window.removeEventListener("pageshow", resume, true);
    window.removeEventListener("pagehide", pagehide, true);
    document.removeEventListener("visibilitychange", visibility, true);
    probe?.abort();
    discovery?.abort();
    dropStandby();
    for (const link of retiring) link.close();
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
