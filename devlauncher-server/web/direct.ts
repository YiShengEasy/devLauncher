/// <reference path="./desktop-ice.d.ts" />
import { iceConfig, phoneIce, relayOffer, releaseTurn, selectedRoute, turnLease } from "./public/desktop/lan.js";
import { t as tr } from "./locale";
// Wire format shared with the Rust office/channel.rs handler. The browser sends its
// fingerprint and ICE credentials via the original, paired HTTPS origin.
// Only the paired HTTPS origin receives the limited public mapping for P2P.
type Pending = {
  resolve: (response: Response) => void;
  reject: (error: unknown) => void;
  size?: number; status?: number; type?: string; parts: ArrayBuffer[];
};

export class Direct {
  private peer: RTCPeerConnection;
  private channel: RTCDataChannel;
  private check?: ReturnType<typeof phoneIce>;
  route: "lan" | "p2p" | "turn" | "direct";
  private retiring = false;
  private standbyEnabled = false;
  private paused = false;
  private bulkBytes = 0;
  private pending = new Map<number, Pending>();
  private sequence = 0;
  private disconnectTimer?: number;
  private writes = Promise.resolve();
  private stopped = new AbortController();
  get closed() { return this.stopped.signal.aborted; }

  constructor(private identity: string, private lost: () => void, private change: () => void, private p2p = false, private ice?: RTCIceServer, readonly expiresAt?: number, private fixedStun = false) {
    this.route = ice ? "turn" : p2p ? "direct" : "lan";
    this.peer = new RTCPeerConnection(iceConfig(p2p, ice, fixedStun));
    this.check = phoneIce(this.peer, identity, "chat", ice ? "turn" : p2p ? "p2p" : "lan");
    this.channel = this.peer.createDataChannel("devlauncher", { ordered: true });
    this.channel.binaryType = "arraybuffer";
    this.channel.onmessage = e => {
      try { this.receive(e.data); } catch { this.close(); }
    };
    this.channel.onerror = this.channel.onclose = () => this.close();
    this.peer.onconnectionstatechange = () => {
      window.clearTimeout(this.disconnectTimer);
      const state = this.peer.connectionState;
      if (state === "failed" || state === "closed") this.close();
      // ICE can briefly disconnect while mobile browsers resume a tab.
      if (state === "disconnected") this.disconnectTimer = window.setTimeout(() => {
        if (this.peer.connectionState === "disconnected") this.close();
      }, 2500);
    };
  }

  private report(reason: "connected" | "failed" | "timeout") {
    const check = this.check;
    this.check = undefined;
    check?.report(reason);
  }

  async connect(timeout = 6500) {
    const expire = () => {
      this.report("timeout");
      this.close();
    };
    const timer = window.setTimeout(expire, timeout);
    try {
      let offer = await this.peer.createOffer();
      await this.peer.setLocalDescription(offer);
      const mapping = this.p2p && !this.ice ? await this.check?.gather(this.stopped.signal) : undefined;
      this.stopped.signal.throwIfAborted();
      let ports: number[] | undefined;
      if (this.ice) ({offer, ports} = await relayOffer(this.peer, offer, this.stopped.signal, this.ice));
      const sdp = offer.sdp ?? "";
      const answer = await fetch("/api/direct", {
        method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
        signal: this.stopped.signal,
        headers: { "Content-Type": "application/json", "X-Codex-Remote": "1", "X-Codex-Identity": this.identity },
        body: JSON.stringify({
          p2p: this.p2p || undefined,
          ...mapping,
          fixedStun: (this.p2p && !this.ice && this.fixedStun) || undefined,
          ...(this.expiresAt && {
            turn: true, expiresAt: this.expiresAt,
            relayPorts: ports, leaseId: this.ice && turnLease(this.ice),
          }),
          ufrag: /^a=ice-ufrag:(\S+)/m.exec(sdp)?.[1],
          pwd: /^a=ice-pwd:(\S+)/m.exec(sdp)?.[1],
          fingerprint: /^a=fingerprint:sha-256 (\S+)/mi.exec(sdp)?.[1],
        }),
      });
      if (!answer.ok) throw Error();
      const negotiated = await answer.json();
      if (this.p2p && !this.ice) this.check?.trickle4(negotiated.trickle4, this.stopped.signal);
      this.standbyEnabled = !!this.ice && negotiated.chatStandby === true;
      await this.peer.setRemoteDescription({ type: "answer", sdp: negotiated.sdp });
      if (this.channel.readyState !== "open") await new Promise<void>((resolve, reject) => {
        if (this.closed) return reject();
        this.channel.onopen = () => resolve();
        this.stopped.signal.addEventListener("abort", () => reject(), { once: true });
      });
      const transport = this.peer.sctp?.transport?.iceTransport;
      if (transport) transport.onselectedcandidatepairchange = () => { void this.updateRoute(); };
      if (this.standbyEnabled && !this.setPaused(true)) throw Error();
      window.clearTimeout(timer);
      const ms = await this.measure();
      await Promise.race([this.updateRoute(), new Promise<void>(resolve => window.setTimeout(resolve, 120))]);
      this.stopped.signal.throwIfAborted();
      this.report("connected");
      return ms;
    } catch (error) {
      this.close();
      throw error;
    } finally { window.clearTimeout(timer); }
  }

  // A warm TURN path has no change feed or pending writes. Older gateways
  // keep their original subscription and are retired instead of being parked.
  setPaused(paused: boolean) {
    if (this.closed || this.retiring || (paused && (!this.standbyEnabled || this.pending.size))) return false;
    if (this.paused === paused) return true;
    try {
      this.channel.send(JSON.stringify([0, paused ? "pause" : "resume"]));
      this.paused = paused;
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  // Ignore samples that coincided with substantial upload/download traffic.
  // The standby has no file transfers or change feed to compete with.
  async sample(signal: AbortSignal) {
    const queued = this.channel.bufferedAmount >= 16384;
    const before = this.bulkBytes;
    const start = performance.now();
    const pong = await this.request("ping", undefined, signal);
    const info = await pong.json();
    if (!pong.ok || !["lan", "p2p", "turn"].includes(info.route) || this.closed) throw Error();
    return { ms: performance.now() - start, busy: queued || this.bulkBytes - before >= 16384 };
  }

  // Measure only application RTT. Bound even the first request on a relay
  // whose ICE state still says connected after a mobile network change.
  async measure() {
    const timer = window.setTimeout(() => {
      this.report("timeout");
      this.close();
    }, 3000);
    try {
      const samples = [];
      for (let i = 0; i < 3; i++) {
        samples.push((await this.sample(this.stopped.signal)).ms);
      }
      return samples.sort((a, b) => a - b)[1];
    } finally { window.clearTimeout(timer); }
  }

  async updateRoute() {
    // Relay-only ICE cannot select a local host or reflexive candidate,
    // even on WebKit versions that omit the selected pair from getStats.
    const selected = await selectedRoute(this.peer, this);
    if (this.p2p && !this.expiresAt) this.route = selected;
  }

  // Stop accepting work but keep prior receipts and file transfers alive.
  retire() {
    this.retiring = true;
    if (!this.pending.size) this.close();
  }

  close() {
    if (this.closed) return;
    window.clearTimeout(this.disconnectTimer);
    this.report("failed");
    this.stopped.abort();
    this.peer.close();
    if (this.ice) releaseTurn(this.ice);
    for (const req of this.pending.values()) req.reject(new TypeError(tr("直连已断开", "Direct link lost")));
    this.pending.clear();
    this.lost();
  }

  private receive(data: string | ArrayBuffer) {
    if (data === "change") return this.paused ? undefined : this.change();
    const meta = typeof data === "string" ? JSON.parse(data) : undefined;
    const id = typeof data === "string" ? meta[0] : new DataView(data).getUint32(0);
    const req = this.pending.get(id);
    if (!req) return; // cancelled history poll
    if (typeof data === "string") {
      [, req.status, req.type, req.size] = meta;
    } else {
      this.bulkBytes += data.byteLength - 4;
      req.parts.push(data.slice(4));
      req.size = (req.size ?? 0) - data.byteLength + 4;
    }
    if (req.size == null || req.size < 0 || req.size > 64 * 1024 * 1024) return this.close();
    if (!req.size) {
      const response = new Response(new Blob(req.parts, { type: req.type }), { status: req.status });
      this.pending.delete(id);
      req.resolve(response);
      if (this.retiring && !this.pending.size) this.close();
    }
  }

  request(path: string, body: string | { metadata: object; bytes: Uint8Array } | undefined, signal: AbortSignal) {
    const id = ++this.sequence;
    return new Promise<Response>((resolve, reject) => {
      if (this.closed || this.retiring || (this.paused && path !== "ping") || signal.aborted) {
        return reject(signal.reason || new TypeError());
      }
      const abort = () => {
        if (!this.pending.delete(id)) return;
        reject(signal.reason);
        if (this.retiring && !this.pending.size) this.close();
        if (!this.closed && !body) {
          try { this.channel.send(JSON.stringify([id, "cancel"])); } catch { this.close(); }
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      this.pending.set(id, {
        parts: [],
        resolve(response) { signal.removeEventListener("abort", abort); resolve(response); },
        reject(error) { signal.removeEventListener("abort", abort); reject(error); },
      });
      // Serialize only the upload bytes, never the wait for an answer.
      this.writes = this.writes.then(async () => {
        if (!this.pending.has(id)) return;
        const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body?.bytes;
        const header = [id, path, bytes?.length ?? 0];
        this.channel.send(JSON.stringify(typeof body === "object" ? [...header, body.metadata] : header));
        if (!bytes) return;
        for (let i = 0; i < bytes.length; i += 16384) {
          while (!this.closed && this.channel.bufferedAmount > 512 * 1024) {
            await new Promise(done => window.setTimeout(done, 10));
          }
          if (!this.pending.has(id)) return this.close();
          const chunk = bytes.subarray(i, i + 16384);
          this.channel.send(chunk);
          this.bulkBytes += chunk.length;
        }
      }).catch(() => this.close());
    });
  }
}
