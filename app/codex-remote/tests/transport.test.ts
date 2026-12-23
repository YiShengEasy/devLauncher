import { afterEach, expect, it, vi } from "vitest";
import { monitor, remoteFetch, reserveDesktop } from "../transport";

let stop: (() => void) | undefined;
const stunServers = [{ urls: "stun:192.0.2.10:3478" }, { urls: "stun:162.159.207.0:3478" }];
afterEach(() => {
  stop?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function start(guest = false, directAvailable?: boolean, p2pAvailable?: boolean) {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setInterval, clearInterval, setTimeout, clearTimeout }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal("navigator", {});
  const create = vi.fn();
  vi.stubGlobal("RTCPeerConnection", class {
    constructor(config: RTCConfiguration) { create(config); throw new Error("simulate unsupported WebRTC"); }
  });
  const ping = vi.fn(async () => ({ ok: true, json: async () => ({ route: "public", directAvailable, p2pAvailable }) }));
  vi.stubGlobal("fetch", ping);
  stop = monitor("phone", "public", guest, vi.fn(), vi.fn());
  return { create, ping, install: () => { directAvailable = true; }, approve: () => { p2pAvailable = true; } };
}

it("uses only HTTPS until a heartbeat announces the optional component", async () => {
  const { create, ping, install } = start(false, false);
  await vi.advanceTimersByTimeAsync(40_000);
  expect(create).not.toHaveBeenCalled();
  expect(ping).toHaveBeenCalledTimes(6);
  install();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(create).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(8_000);
  expect(create).toHaveBeenCalledTimes(1);
  expect(ping).toHaveBeenCalledTimes(8);
});

it("preserves negotiation with servers that only return the route", async () => {
  const { create } = start();
  await vi.advanceTimersByTimeAsync(0);
  expect(create).toHaveBeenCalledWith({ iceServers: [] });
});

it("does not negotiate a direct channel for guest devices", async () => {
  const { create } = start(true, true, true);
  await vi.advanceTimersByTimeAsync(32_000);
  expect(create).not.toHaveBeenCalled();
});

it("limits STUN to approved personal devices", async () => {
  const { create } = start(false, true, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(create).toHaveBeenCalledWith({ iceServers: stunServers });
});

it("retries after approval without waiting for LAN backoff", async () => {
  const { create, approve } = start(false, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(create).toHaveBeenLastCalledWith({ iceServers: [] });
  approve();
  await vi.advanceTimersByTimeAsync(8000);
  expect(create).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenLastCalledWith({ iceServers: stunServers });
});

function simulate(denied = false, approved = true, type?: string, chatStandby = false) {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setInterval, clearInterval, setTimeout, clearTimeout }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal("navigator", {connection:Object.assign(new EventTarget(), { type })});
  // Simulate the decoded data-channel reply without relying on Node's
  // asynchronous Blob stream while the test advances the heartbeat clock.
  vi.stubGlobal("Response", class extends Response {
    override async json() { return {route:"lan", p2pAvailable: approved, turnAvailable: approved}; }
  });
  const switches = vi.fn();
  const changes = vi.fn();
  let directWorks = !approved;
  let directMs = 0;
  let relayMs = 0;
  let firstDirectMs = 0;
  const peers: Peer[] = [];
  const reports: {reason: string; path: string}[] = [];
  class Peer extends EventTarget {
    relay: boolean;
    closed = false;
    write?: number;
    controls: string[] = [];
    delays: number[] = [];
    pings = 0;
    localDescription = { sdp: "a=candidate:1 1 udp 42 192.0.2.10 49170 typ relay\r\na=candidate:2 1 udp 41 192.0.2.1 47000 typ srflx" };
    constructor(config: RTCConfiguration) {
      super();
      this.relay = config.iceTransportPolicy === "relay";
      peers.push(this);
    }
    channel = {
      readyState: "open",
      bufferedAmount: 0,
      onmessage: (_e: {data: string | ArrayBuffer}) => {},
      send: (data: string | ArrayBuffer) => {
        if (typeof data !== "string") return;
        const [id, path] = JSON.parse(data);
        if (id === 0) { this.controls.push(path); return; }
        if (path !== "ping") { this.write = id; return; }
        this.pings++;
        const delay = this.delays.shift() ?? (this.relay ? relayMs : id === 1 && firstDirectMs ? firstDirectMs : directMs);
        if (delay) setTimeout(() => this.reply(id), delay);
        else this.reply(id);
      },
    };
    reply(id: number) {
      const bytes = new TextEncoder().encode('{"route":"lan"}');
      this.channel.onmessage({data: JSON.stringify([id, 200, "application/json", bytes.length])});
      const response = new ArrayBuffer(bytes.length + 4);
      new DataView(response).setUint32(0, id);
      new Uint8Array(response, 4).set(bytes);
      this.channel.onmessage({data: response});
    }
    createDataChannel() { return this.channel; }
    createOffer() { return { sdp: "" }; }
    setLocalDescription() {}
    setRemoteDescription() {}
    getStats() {
      return new Map<string,unknown>([
        ["transport", {type: "transport", selectedCandidatePairId: "pair"}],
        ["pair", {remoteCandidateId: "peer"}],
        ["peer", {candidateType: this.relay ? "relay" : type === "cellular" ? "srflx" : "host"}],
      ]);
    }
    close() { this.closed = true; }
  }
  vi.stubGlobal("RTCPeerConnection", Peer);
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (path === "/api/ping") return Response.json({route:"public", directAvailable:true, p2pAvailable:approved, turnAvailable:approved});
    if (path === "/api/turn" && denied) return new Response(null, {status:403});
    if (path === "/api/turn") return Response.json({
      ice: {urls: ["turn:turn.example.invalid:3478?transport=udp"], username:"test", credential:"fixture"},
      expiresAt: Date.now()+240_000,
    });
    const input = JSON.parse(String(init.body));
    if (input.diagnostic) {
      reports.push(input);
      return Response.json({ok:true});
    }
    return Response.json({sdp:"answer", chatStandby:input.turn && chatStandby}, {status: input.turn || directWorks ? 200 : 503});
  });
  vi.stubGlobal("fetch", fetch);
  stop = monitor("phone", "public", false, changes, switches);
  return { switches, peers, fetch, reports, changes, recover() { directWorks = true; },
    latencies(direct: number, relay: number, first = 0) { directMs = direct; relayMs = relay; firstDirectMs = first; },
    approve() { approved = true; }, degrade(ms = 350) { directMs = ms; } };
}

it("compares an active LAN against TURN after approval, even below 100 ms", async () => {
  const { approve, latencies, peers, fetch } = simulate(false, false);
  await vi.advanceTimersByTimeAsync(10);
  latencies(7, 32);
  approve();
  await vi.advanceTimersByTimeAsync(40000);
  expect(fetch.mock.calls.some(([path]) => path === "/api/turn")).toBe(true);
  expect(peers[0].closed).toBe(false);
  latencies(47, 32);
  await vi.advanceTimersByTimeAsync(35000);
  expect(peers[0].closed).toBe(true);
  expect(peers.filter(p => !p.closed).map(p => p.relay)).toEqual([true]);
});

it("on Wi-Fi tries only LAN before STUN and authenticated relay fallback", async () => {
  const {fetch, peers} = simulate(false, true, "wifi");
  await vi.advanceTimersByTimeAsync(1);
  const offers = fetch.mock.calls.filter(([path]) => path === "/api/direct").map(([,init]) => JSON.parse(String(init.body))).filter(o => !o.diagnostic);
  expect(offers.map(o => [!!o.p2p, !!o.turn])).toEqual([[false,false],[true,false],[true,true]]);
  expect(peers[2].closed).toBe(false);
});

it("on switching to Wi-Fi discards the old TURN immediately without waiting for the next heartbeat", async () => {
  const {switches, peers, recover} = simulate(false, true, "cellular", true);
  await vi.advanceTimersByTimeAsync(1);
  recover();
  const network = (navigator as Navigator & {connection: EventTarget & {type:string}}).connection;
  network.type = "wifi";
  network.dispatchEvent(new Event("change"));
  await vi.advanceTimersByTimeAsync(5);
  expect(peers[1].closed).toBe(true);
  expect(peers[2].relay).toBe(false);
  expect(switches).toHaveBeenCalledTimes(2);
});

it("negotiates both routes, shares only the direct mapping, and drains in-flight writes on recovery", async () => {
  const { switches, peers, fetch, reports, recover } = simulate(false, true, "cellular", true);
  await vi.advanceTimersByTimeAsync(1);
  const offers = fetch.mock.calls.filter(([path]) => path === "/api/direct").map(([,init]) => JSON.parse(String(init.body))).filter(o => !o.diagnostic);
  expect(offers).toHaveLength(2);
  expect(offers.find(o => !o.turn)).toMatchObject({p2p:true, mappedIP:"192.0.2.1", mappedPort:47000});
  expect(offers.find(o => o.turn)).toMatchObject({p2p:true, turn:true, relayPorts:[49170]});
  expect(offers.find(o => o.turn)).not.toHaveProperty("mappedIP");
  expect(reports.map(r => [r.path, r.reason])).toEqual([["p2p", "failed"], ["turn", "connected"]]);
  expect(JSON.stringify(reports)).not.toContain("192.0.2.1");
  expect(switches).toHaveBeenCalledTimes(1);
  expect(peers[1].relay).toBe(true);
  const pending = remoteFetch("send", "phone", {body:"{}", signal:new AbortController().signal});
  recover();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(switches).toHaveBeenCalledTimes(2);
  expect(peers[1].closed).toBe(false);
  peers[1].reply(peers[1].write!);
  expect((await pending).ok).toBe(true);
  expect(peers[1].closed).toBe(true);
  expect(peers[2].closed).toBe(false);
  expect(fetch.mock.calls.some(([path]) => path === "/api/send")).toBe(false);
});

it("reuses one measured TURN without a second change feed, then resumes it when faster", async () => {
  const { fetch, switches, peers, changes, latencies, recover } = simulate(false, true, "cellular", true);
  recover();
  latencies(20, 35);
  await vi.advanceTimersByTimeAsync(100_000);
  const [direct, relay] = peers;
  expect(relay.controls).toEqual(["pause"]);
  expect(relay.pings).toBeGreaterThan(6);
  relay.channel.onmessage({data:"change"});
  direct.channel.onmessage({data:"change"});
  expect(changes).toHaveBeenCalledTimes(1);
  expect(switches).toHaveBeenCalledTimes(1);
  latencies(41, 35);
  await vi.advanceTimersByTimeAsync(33_000);
  expect(relay.controls).toEqual(["pause", "resume"]);
  expect(direct.closed).toBe(true);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(1);
  expect(switches).toHaveBeenCalledTimes(2);
  relay.channel.onmessage({data:"change"});
  expect(changes).toHaveBeenCalledTimes(2);
});

it("compares paired RTTs instead of handing a recovered direct path to an idle relay", async () => {
  const { fetch, switches, peers, latencies, recover } = simulate(false, true, "cellular", true);
  recover();
  latencies(18, 32);
  await vi.advanceTimersByTimeAsync(300);
  const [direct, relay] = peers;
  // Slow heartbeats at 8, 16 and 24 seconds no longer describe the path
  // when the next route comparison starts at 32 seconds.
  latencies(95, 32);
  await vi.advanceTimersByTimeAsync(24_000);
  latencies(18, 32);
  const before = [direct.pings, relay.pings];
  await vi.advanceTimersByTimeAsync(9000);
  expect([direct.pings - before[0], relay.pings - before[1]]).toEqual([4, 3]);
  expect(switches).toHaveBeenCalledTimes(1);
  expect(direct.closed).toBe(false);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(1);
});

it("rejects mixed tiny differences but accepts a consistent one millisecond win on the same lease", async () => {
  const { fetch, switches, peers, latencies, recover } = simulate(false, true, "cellular", true);
  recover();
  latencies(40, 54);
  await vi.advanceTimersByTimeAsync(1500);
  const [, relay] = peers;
  relay.delays = [39, 41, 39];
  await vi.advanceTimersByTimeAsync(32_000);
  expect(switches).toHaveBeenCalledTimes(1);
  expect(relay.controls).toEqual(["pause"]);
  latencies(40, 39);
  await vi.advanceTimersByTimeAsync(32_000);
  expect(switches).toHaveBeenCalledTimes(2);
  expect(relay.controls).toEqual(["pause", "resume"]);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(1);
});

it("defers noisy comparisons while uploads fill the active queue and retries without a new TURN", async () => {
  const { fetch, switches, peers, latencies, recover } = simulate(false, true, "cellular", true);
  recover();
  latencies(20, 30);
  await vi.advanceTimersByTimeAsync(500);
  peers[0].channel.bufferedAmount = 65536;
  latencies(85, 30);
  await vi.advanceTimersByTimeAsync(33_000);
  expect(switches).toHaveBeenCalledTimes(1);
  expect(peers[1].closed).toBe(false);
  peers[0].channel.bufferedAmount = 0;
  await vi.advanceTimersByTimeAsync(16_000);
  expect(switches).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(1);
});

it("parks a previous winner, drops it on backgrounding and never uses a stale standby", async () => {
  const { peers, fetch, latencies, recover } = simulate(false, true, "cellular", true);
  recover();
  latencies(17, 30, 510);
  await vi.advanceTimersByTimeAsync(1100);
  expect(peers[1].controls).toEqual(["pause", "resume", "pause"]);
  expect(peers[1].closed).toBe(false);
  Object.assign(document, {hidden:true});
  document.dispatchEvent(new Event("visibilitychange"));
  expect(peers[1].closed).toBe(true);
  expect(peers[0].closed).toBe(false);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(1);
  stop?.();
  stop = undefined;
  expect(peers.every(p => p.closed)).toBe(true);
});

it("keeps the active direct connection when the standby stalls and backs off on page wakes", async () => {
  const { fetch, peers, switches, latencies, recover } = simulate(false, true, "cellular", true);
  recover();
  latencies(11, 31);
  await vi.advanceTimersByTimeAsync(1600);
  latencies(11, 5000);
  await vi.advanceTimersByTimeAsync(34_000);
  expect(peers[1].closed).toBe(true);
  expect(peers[0].closed).toBe(false);
  for (let i = 0; i < 5; i++) {
    window.dispatchEvent(new Event("pageshow"));
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(switches).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(1);
});

it("replaces a standby only near expiration when direct stays faster", async () => {
  const { fetch, peers, switches, latencies, recover } = simulate(false, true, "cellular", true);
  recover();
  latencies(11, 31);
  await vi.advanceTimersByTimeAsync(190_000);
  expect(peers[1].closed).toBe(false);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(36_000);
  expect(peers[1].closed).toBe(true);
  expect(peers[2].controls).toEqual(["pause"]);
  expect(switches).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(2);
});

it("uses a fast relay immediately, then promotes a lower median P2P despite a cold first ping", async () => {
  const { switches, peers, reports, latencies, recover } = simulate(false, true, "cellular");
  recover();
  latencies(37, 39, 850);
  await vi.advanceTimersByTimeAsync(170);
  expect(switches).toHaveBeenCalledTimes(1);
  expect(peers[1].relay).toBe(true);
  expect(peers[1].closed).toBe(false);
  await vi.advanceTimersByTimeAsync(900);
  expect(switches).toHaveBeenCalledTimes(2);
  expect(peers.filter(p => !p.closed).map(p => p.relay)).toEqual([false]);
  expect(reports.map(r => r.reason)).toEqual(["connected", "connected"]);
});

it("keeps the relay during a stalled direct handshake and reports timeout only once", async () => {
  const { switches, peers, reports, latencies, recover } = simulate(false, true, "cellular");
  recover();
  latencies(5000, 31);
  await vi.advanceTimersByTimeAsync(120);
  expect(switches).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(6000);
  expect(peers.filter(p => !p.closed).map(p => p.relay)).toEqual([true]);
  expect(reports.map(r => r.reason)).toEqual(["connected", "timeout"]);
});

it("survives an unanswered first TURN credential request without blocking direct or retrying on each wake", async () => {
  const { fetch, peers, switches, recover } = simulate(false, true, "cellular", true);
  recover();
  // The initial HTTPS ping is already in flight when simulate() returns.
  fetch.mockImplementationOnce(async (path, init) => {
    expect(path).toBe("/api/turn");
    return new Promise<Response>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once:true });
    });
  });
  await vi.advanceTimersByTimeAsync(7100);
  expect(peers).toHaveLength(1);
  expect(switches).toHaveBeenCalledTimes(1);
  for (let i=0; i<6; i++) {
    window.dispatchEvent(new Event("pageshow"));
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(36000);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(2);
  expect(peers[0].closed).toBe(false);
});

it("keeps a faster TURN path over a slower LAN, including during lease renewal", async () => {
  const { switches, peers, recover, degrade } = simulate();
  await vi.advanceTimersByTimeAsync(1);
  recover();
  degrade(120);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(switches).toHaveBeenCalledTimes(1);
  expect(peers[1].closed).toBe(false);
  expect(peers[2].closed).toBe(true);
  await vi.advanceTimersByTimeAsync(200_000);
  expect(switches).toHaveBeenCalledTimes(2);
  expect(peers[1].closed).toBe(true);
  expect(peers.filter(p => !p.closed).map(p => p.relay)).toEqual([true]);
});

it("keeps a healthy relay during failed probes and renews before expiry", async () => {
  const { switches, peers } = simulate();
  await vi.advanceTimersByTimeAsync(170_000);
  expect(switches).toHaveBeenCalledTimes(1);
  expect(peers[1].closed).toBe(false);
  await vi.advanceTimersByTimeAsync(40_000);
  expect(switches).toHaveBeenCalledTimes(2);
  expect(peers.filter(p => p.relay)).toHaveLength(2);
  expect(peers[1].closed).toBe(true);
});

it("keeps HTTPS usable if credential issuance is denied without retrying in a loop", async () => {
  const {switches, peers, fetch} = simulate(true);
  await vi.advanceTimersByTimeAsync(8000);
  expect(switches).not.toHaveBeenCalled();
  expect(peers).toHaveLength(1);
  expect(peers[0].closed).toBe(true);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(1);
  fetch.mockResolvedValueOnce(Response.json({ok:true}));
  await remoteFetch("state", "phone", {signal:new AbortController().signal});
  expect(fetch.mock.calls.at(-1)?.[0]).toBe("/api/state");
});

it("never replays a write when a relay fails before confirming it", async () => {
  const { peers, fetch } = simulate();
  await vi.advanceTimersByTimeAsync(1);
  const pending = remoteFetch("send", "phone", {body:"{}", signal:new AbortController().signal});
  await vi.advanceTimersByTimeAsync(1);
  expect(peers[1].write).toBeDefined();
  window.dispatchEvent(new Event("offline"));
  await expect(pending).rejects.toThrow();
  expect(fetch.mock.calls.some(([path]) => path === "/api/send")).toBe(false);
});

it("keeps bulk file bodies off the interactive TURN budget", async () => {
  const { peers, fetch } = simulate();
  await vi.advanceTimersByTimeAsync(1);
  for (const path of ["file?ref=test", "upload"]) {
    fetch.mockResolvedValueOnce(Response.json({ok:true}));
    const init = {signal:new AbortController().signal, ...(path === "upload" && {method:"POST", body:"{}"})};
    await remoteFetch(path, "phone", init);
    expect(fetch).toHaveBeenLastCalledWith("/api/" + path, init);
  }
  expect(peers[1].closed).toBe(false);
});

it("yields a parked relay to desktop and remeasures chat once the viewer is released", async () => {
  const { peers, fetch, latencies, recover } = simulate(false, true, "cellular", true);
  recover();
  latencies(20, 45);
  await vi.advanceTimersByTimeAsync(500);
  expect(peers[1].controls).toEqual(["pause"]);
  const release = reserveDesktop("phone");
  try {
    expect(peers[1].closed).toBe(true);
    expect(peers[0].closed).toBe(false);
    await vi.advanceTimersByTimeAsync(91000);
    expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(1);
    latencies(50, 20);
  } finally { release(); }
  await vi.advanceTimersByTimeAsync(500);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(2);
  expect(peers[2].controls).toEqual(["pause", "resume"]);
});

it("aborts only speculative TURN when desktop opens during parallel handshakes", async () => {
  const { peers, switches, latencies, recover } = simulate(false, true, "cellular", true);
  recover();
  latencies(50, 40);
  await vi.advanceTimersByTimeAsync(10);
  const release = reserveDesktop("phone");
  try {
    expect(peers[1].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(peers[0].closed).toBe(false);
    expect(switches).toHaveBeenCalledTimes(1);
  } finally { release(); }
});

it("keeps a required relay with outstanding writes, then releases it on normal exit", async () => {
  const { peers, fetch } = simulate(false, true, "cellular", true);
  await vi.advanceTimersByTimeAsync(1);
  const pending = remoteFetch("send", "phone", {body:"{}", signal:new AbortController().signal});
  await vi.advanceTimersByTimeAsync(1);
  const release = reserveDesktop("phone");
  try {
    expect(peers[1].closed).toBe(false);
    peers[1].reply(peers[1].write!);
    expect((await pending).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(210000);
    expect(fetch.mock.calls.filter(([path]) => path === "/api/turn")).toHaveLength(2);
    window.dispatchEvent(Object.assign(new Event("pagehide"), {persisted:false}));
    expect(peers.every(p => p.closed)).toBe(true);
  } finally { release(); }
});

it("does not race an existing viewer for a TURN lease on chat startup", async () => {
  const release = reserveDesktop("phone");
  try {
    const { fetch } = simulate(false, true, "cellular", true);
    await vi.advanceTimersByTimeAsync(45000);
    expect(fetch.mock.calls.some(([path]) => path === "/api/turn")).toBe(false);
    expect(fetch.mock.calls.some(([path]) => path === "/api/direct")).toBe(true);
  } finally { release(); }
});
