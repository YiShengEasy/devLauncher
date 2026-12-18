import { t as tr } from "./locale";
// Wire format shared with server/lan-channel.mjs. The browser sends its
// fingerprint and ICE credentials via the original, paired HTTPS origin.
// No pairing secret, SDP candidates from the phone, or media are exchanged.
type Pending = {
  resolve: (response: Response) => void;
  reject: (error: unknown) => void;
  size?: number; status?: number; type?: string; parts: ArrayBuffer[];
};

export class Direct {
  private peer = new RTCPeerConnection({ iceServers: [] });
  private channel = this.peer.createDataChannel("devlauncher", { ordered: true });
  private pending = new Map<number, Pending>();
  private sequence = 0;
  private writes = Promise.resolve();
  private stopped = new AbortController();
  get closed() { return this.stopped.signal.aborted; }

  constructor(private identity: string, private lost: () => void, private change: () => void) {
    this.channel.binaryType = "arraybuffer";
    this.channel.onmessage = e => {
      try { this.receive(e.data); } catch { this.close(); }
    };
    this.channel.onerror = this.channel.onclose = () => this.close();
    this.peer.onconnectionstatechange = () => {
      if (["disconnected", "failed", "closed"].includes(this.peer.connectionState)) this.close();
    };
  }

  async connect() {
    const timer = window.setTimeout(() => this.close(), 6500);
    try {
      const offer = await this.peer.createOffer();
      await this.peer.setLocalDescription(offer);
      const sdp = offer.sdp ?? "";
      const answer = await fetch("/api/direct", {
        method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
        signal: this.stopped.signal,
        headers: { "Content-Type": "application/json", "X-Codex-Remote": "1", "X-Codex-Identity": this.identity },
        body: JSON.stringify({
          ufrag: /^a=ice-ufrag:(\S+)/m.exec(sdp)?.[1],
          pwd: /^a=ice-pwd:(\S+)/m.exec(sdp)?.[1],
          fingerprint: /^a=fingerprint:sha-256 (\S+)/mi.exec(sdp)?.[1],
        }),
      });
      if (!answer.ok) throw Error();
      await this.peer.setRemoteDescription({ type: "answer", sdp: (await answer.json()).sdp });
      if (this.channel.readyState !== "open") await new Promise<void>((resolve, reject) => {
        if (this.closed) return reject();
        this.channel.onopen = () => resolve();
        this.stopped.signal.addEventListener("abort", () => reject(), { once: true });
      });
      const start = performance.now();
      const pong = await this.request("ping", undefined, this.stopped.signal);
      if ((await pong.json()).route !== "lan" || this.closed) throw Error();
      return performance.now() - start;
    } finally { window.clearTimeout(timer); }
  }

  close() {
    if (this.closed) return;
    this.stopped.abort();
    this.peer.close();
    for (const req of this.pending.values()) req.reject(new TypeError(tr("直连已断开", "Direct link lost")));
    this.pending.clear();
    this.lost();
  }

  private receive(data: string | ArrayBuffer) {
    if (data === "change") return this.change();
    const meta = typeof data === "string" ? JSON.parse(data) : undefined;
    const id = typeof data === "string" ? meta[0] : new DataView(data).getUint32(0);
    const req = this.pending.get(id);
    if (!req) return; // cancelled history poll
    if (typeof data === "string") {
      [, req.status, req.type, req.size] = meta;
    } else {
      req.parts.push(data.slice(4));
      req.size = (req.size ?? 0) - data.byteLength + 4;
    }
    if (req.size == null || req.size < 0 || req.size > 64 * 1024 * 1024) return this.close();
    if (!req.size) {
      const response = new Response(new Blob(req.parts, { type: req.type }), { status: req.status });
      this.pending.delete(id);
      req.resolve(response);
    }
  }

  request(path: string, body: string | undefined, signal: AbortSignal) {
    const id = ++this.sequence;
    return new Promise<Response>((resolve, reject) => {
      if (this.closed || signal.aborted) return reject(signal.reason || new TypeError());
      const abort = () => {
        if (!this.pending.delete(id)) return;
        reject(signal.reason);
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
        const bytes = body && new TextEncoder().encode(body);
        this.channel.send(JSON.stringify([id, path, bytes?.length ?? 0]));
        if (!bytes) return;
        for (let i = 0; i < bytes.length; i += 16384) {
          while (!this.closed && this.channel.bufferedAmount > 512 * 1024) {
            await new Promise(done => window.setTimeout(done, 10));
          }
          if (!this.pending.has(id)) return this.close();
          this.channel.send(bytes.subarray(i, i + 16384));
        }
      }).catch(() => this.close());
    });
  }
}
