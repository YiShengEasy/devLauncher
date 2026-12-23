import { expect, it } from "vitest";
import { selectedRoute } from "../public/desktop/lan.js";

it.each([["host", "lan"], ["srflx", "p2p"], ["prflx", "p2p"], [undefined, "direct"]])(
  "reports the selected Mac candidate %s", async (candidateType, route) => {
    const stats = new Map<string, unknown>([
      ["transport", { type: "transport", selectedCandidatePairId: "chosen" }],
      ["stale", { type: "candidate-pair", state: "succeeded", selected: true, remoteCandidateId: "other" }],
      ["other", { candidateType: "srflx" }],
      ["chosen", { type: "candidate-pair", remoteCandidateId: "remote" }],
      ["remote", { candidateType }],
    ]);
    expect(await selectedRoute({ getStats: async () => stats } as RTCPeerConnection)).toBe(route);
  });

it("does not assume LAN on browsers without candidate stats", async () => {
  expect(await selectedRoute({} as RTCPeerConnection)).toBe("direct");
});

import { phoneIce, iceConfig, relayPorts, relayOffer, turnConfig, releaseTurn, turnLease } from "../public/desktop/lan.js";
import { afterEach, describe, vi } from "vitest";

it.each([["relay", "host"], ["host", "relay"], ["relay", "srflx"]])(
  "reports TURN when either selected candidate is a relay (%s/%s)", async (local, remote) => {
    const stats = new Map<string, unknown>([
      ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
      ["pair", { localCandidateId: "l", remoteCandidateId: "r" }],
      ["l", { candidateType: local }], ["r", { candidateType: remote }],
    ]);
    expect(await selectedRoute({ getStats: async () => stats } as RTCPeerConnection)).toBe("turn");
  });

it("only forwards the fixed TURN host's UDP relay ports and never private addresses", async () => {
  const line = "a=candidate:1 1 udp 123 192.0.2.10 49160 typ relay raddr 0.0.0.0 rport 0";
  const invalid = [line.replace("49160","49159"), line.replace("49160","49260"), line.replace("udp","tcp"),
    line.replace("relay","host"), line.replace("192.0.2.10","127.0.0.1")];
  const peer = (lines: string[]) => Object.assign(new EventTarget(), {
    localDescription: {sdp: lines.join("\r\n")}, iceGatheringState: "complete",
  }) as unknown as RTCPeerConnection;
  const signal = new AbortController().signal;
  await expect(relayPorts(peer(invalid), signal)).rejects.toThrow();
  expect(await relayPorts(peer([...invalid, line, line, line.replace("49160","49259")]), signal)).toEqual([49160,49259]);
});

it("aborts a pending relay negotiation before the first candidate", async () => {
  const c = new AbortController();
  const result = relayPorts(new EventTarget() as unknown as RTCPeerConnection, c.signal);
  c.abort();
  await expect(result).rejects.toThrow();
});

it("requests scoped fresh credentials and keeps TURN out of the direct configuration", async () => {
  const ice = { urls: ["turn:192.0.2.10:3478?transport=udp"], username: "fixture", credential: "fixture" };
  const c = new AbortController();
  const response = (urls: string[], ttl: number) => Response.json({ice:{...ice,urls},expiresAt:Date.now()+ttl});
  const request = vi.fn().mockResolvedValueOnce(response(ice.urls,60000))
    .mockResolvedValueOnce(response(ice.urls,-1000)).mockResolvedValueOnce(response(["turn:other.invalid"],60000));
  vi.stubGlobal("fetch",request);
  try {
    const result = await turnConfig("device",c.signal,"desktop");
    expect(request).toHaveBeenCalledWith("/api/turn",expect.objectContaining({
      credentials:"same-origin",redirect:"error",cache:"no-store",body:JSON.stringify({purpose:"desktop",managed:true}),
    }));
    expect(iceConfig(true,result.ice)).toEqual({iceServers:[ice],iceTransportPolicy:"relay"});
    expect(iceConfig(true).iceServers).toEqual([{urls:"stun:192.0.2.10:3478"},{urls:"stun:162.159.207.0:3478"}]);
    expect(iceConfig(true,undefined,true).iceServers).toEqual([{urls:"stun:192.0.2.10:3478"},{urls:"stun:162.159.207.0:3478"}]);
    await expect(turnConfig("device",c.signal)).rejects.toThrow();
    await expect(turnConfig("device",c.signal)).rejects.toThrow();
  } finally { vi.unstubAllGlobals(); }
});

it("identifies a busy negotiation without retrying the request immediately", async () => {
  const request = vi.fn().mockResolvedValue(new Response(null,{status:429}));
  vi.stubGlobal("fetch",request);
  try {
    const open = () => turnConfig("busy-device",new AbortController().signal,"desktop");
    await expect(open()).rejects.toMatchObject({turnBusy:true});
    await expect(open()).rejects.toThrow("cooling down");
    expect(request).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllGlobals(); }
});

it("releases only the exact TURN lease once without retaining its credentials", async () => {
  const leaseId = "a".repeat(32);
  const ice = { urls:["turn:192.0.2.10:3478?transport=udp"], username:"fixture", credential:"fixture" };
  const request = vi.fn().mockResolvedValueOnce(Response.json({ice,expiresAt:Date.now()+60000,leaseId}))
    .mockResolvedValueOnce(Response.json({released:true}));
  vi.stubGlobal("fetch",request);
  try {
    const result = await turnConfig("device",new AbortController().signal,"desktop");
    expect(turnLease(result.ice)).toBe(leaseId);
    releaseTurn({...result.ice});
    releaseTurn(result.ice);
    releaseTurn(result.ice);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith("/api/turn",expect.objectContaining({
      keepalive:true,body:JSON.stringify({purpose:"desktop",releaseTurn:leaseId}),
    }));
  } finally {vi.unstubAllGlobals();}
});

it("tries one relay transport at a time and returns the restarted ICE description", async () => {
  const urls = ["turn:192.0.2.10:3478?transport=udp", "turn:192.0.2.10:3478?transport=tcp"];
  const ice = { urls, username:"test", credential:"test" };
  expect(iceConfig(true,ice).iceServers?.[0].urls).toEqual([urls[0]]);
  const replacement = { type:"offer", sdp:"a=candidate:9 1 udp 90 192.0.2.10 49170 typ relay" };
  const peer = Object.assign(new EventTarget(), {
    localDescription:{sdp:""}, iceGatheringState:"complete", setConfiguration:vi.fn(),
    createOffer: vi.fn(async () => replacement), setLocalDescription: () => { peer.localDescription = replacement; },
  });
  const result = await relayOffer(peer as unknown as RTCPeerConnection,{type:"offer"},new AbortController().signal,ice);
  expect(result).toEqual({offer:replacement,ports:[49170]});
  expect(peer.setConfiguration).toHaveBeenCalledWith({iceTransportPolicy:"relay", iceServers:[{...ice,urls:[urls[1]]}]});
  expect(peer.createOffer).toHaveBeenCalledWith({iceRestart:true});
});

it("drops VPN and synthetic addresses and keeps distinct near-simultaneous STUN mappings", async () => {
  const peer = Object.assign(new EventTarget(), {iceGatheringState:"gathering"});
  const diag = phoneIce(peer as RTCPeerConnection,"test","desktop","p2p");
  const result = diag.gather(new AbortController().signal);
  for (const [ip,networkType] of [["9.9.9.9","vpn"],["198.18.0.1","wifi"],["8.8.4.4","cellular"],["8.8.4.4","cellular"],["8.8.8.8","cellular"]]) {
    peer.dispatchEvent(Object.assign(new Event("icecandidate"),{
      candidate:{candidate:"candidate:1 1 udp 41 "+ip+" 47000 typ srflx",networkType},
    }));
  }
  peer.dispatchEvent(new Event("icecandidate"));
  expect(await result).toEqual({mappedIP:"8.8.4.4",mappedPort:47000,mappings:[{mappedIP:"8.8.8.8",mappedPort:47000}]});
  vi.stubGlobal("fetch",vi.fn());
  try {diag.report("failed"); await Promise.resolve();} finally {vi.unstubAllGlobals();}
});

it.each([486,508])("does not try another transport after TURN capacity error %i", async errorCode => {
  const peer = Object.assign(new EventTarget(), {iceGatheringState:"gathering", setConfiguration:vi.fn()});
  const result = relayOffer(peer as unknown as RTCPeerConnection,{type:"offer"},new AbortController().signal,
    {urls:["turn:a","turn:b"],username:"test",credential:"test"});
  peer.dispatchEvent(Object.assign(new Event("icecandidateerror"),{errorCode}));
  peer.dispatchEvent(new Event("icecandidate"));
  await expect(result).rejects.toThrow();
  expect(peer.setConfiguration).not.toHaveBeenCalled();
});

it("classifies a global native IPv6 host as public direct, never as a LAN hint", async () => {
  const stats = new Map<string, unknown>([
    ["transport", {type:"transport",selectedCandidatePairId:"chosen"}],
    ["chosen", {remoteCandidateId:"r",localCandidateId:"l"}],
    ["r", {candidateType:"host",address:"2400:abcd:abcd::1"}],
    ["l", {candidateType:"host"}],
  ]);
  const pc = {getStats:async()=>stats} as RTCPeerConnection;
  expect(await selectedRoute(pc)).toBe("p2p");
  stats.set("l",{candidateType:"relay"});
  expect(await selectedRoute(pc)).toBe("turn");
});

it("reports only mapping behavior for different STUN destinations on the same socket", async () => {
  const peer = Object.assign(new EventTarget(), {iceGatheringState:"complete",getStats:async()=>new Map()});
  const diag = phoneIce(peer as unknown as RTCPeerConnection,"test","desktop","p2p");
  const request = vi.fn();
  vi.stubGlobal("fetch",request);
  try {
    for (const [url,port] of [["stun:a",42001],["stun:b",42002]]) {
      peer.dispatchEvent(Object.assign(new Event("icecandidate"),{url,
        candidate:{candidate:"candidate:1 1 udp 41 8.8.4.4 "+port+" typ srflx raddr 10.0.0.1 rport 42001"},
      }));
    }
    diag.report("timeout");
    await vi.waitFor(()=>expect(request).toHaveBeenCalled());
    const body=request.mock.calls[0][1].body;
    expect(JSON.parse(body)).toMatchObject({mapping:"different-port",preserved:true});
    expect(body).not.toMatch(/8\.8\.4\.4|10\.0\.0\.1|42001|stun:/);
  } finally {vi.unstubAllGlobals();}
});

it("rejects a browser-reported VPN pair even after a route change", async () => {
  const stats = new Map<string, unknown>([
    ["transport", {type:"transport",selectedCandidatePairId:"chosen"}],
    ["chosen", {remoteCandidateId:"r",localCandidateId:"l"}],
    ["r", {candidateType:"srflx"}],
    ["l", {candidateType:"host",networkType:"vpn"}],
  ]);
  const socket = {close:vi.fn()};
  await selectedRoute({getStats:async()=>stats} as RTCPeerConnection, socket);
  expect(socket.close).toHaveBeenCalledOnce();
});

describe("one authorized supplemental IPv4 update", () => {
  const token = "a_-1".repeat(8);
  const stun = "stun:192.0.2.10:3478";
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function fixture(purpose: "desktop" | "chat" = "desktop") {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValue({ok:true});
    vi.stubGlobal("fetch", request);
    const controller = new AbortController();
    const peer = Object.assign(new EventTarget(), {
      iceGatheringState:"gathering", getStats:async()=>new Map(), getConfiguration:()=>iceConfig(true),
    });
    const diag = phoneIce(peer as unknown as RTCPeerConnection,"phone",purpose,"p2p");
    const first = diag.gather(controller.signal);
    function emit(port: number, ip = "8.8.4.4", url = stun, kind = "srflx", networkType = "cellular") {
      peer.dispatchEvent(Object.assign(new Event("icecandidate"), {
        url, candidate: {candidate:`candidate:1 1 udp 41 ${ip} ${port} typ ${kind} raddr 10.0.0.2 rport 50200`, networkType},
      }));
    }
    return { request, controller, diag, first, emit };
  }

  it("batches candidates arriving during HTTPS and after the answer, excluding the original offer", async () => {
    const { request, controller, diag, first, emit } = fixture();
    emit(47001);
    emit(47002);
    await vi.advanceTimersByTimeAsync(110);
    expect(await first).toEqual({mappedIP:"8.8.4.4", mappedPort:47001, mappings:[{mappedIP:"8.8.4.4", mappedPort:47002}]});
    emit(47002);
    emit(47003);
    expect(request).not.toHaveBeenCalled();
    diag.trickle4(token,controller.signal);
    emit(47003);
    emit(47004,"8.8.4.4","stun:162.159.207.0:3478");
    emit(47005);
    diag.trickle4(token,controller.signal);
    await vi.advanceTimersByTimeAsync(500);
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith("/api/direct",expect.objectContaining({
      method:"POST", credentials:"same-origin", cache:"no-store", redirect:"error",
      headers:{"Content-Type":"application/json","X-Codex-Identity":"phone","X-Codex-Remote":"1"},
    }));
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({trickle4:token, purpose:"desktop", mappings:[
      {mappedIP:"8.8.4.4",mappedPort:47003}, {mappedIP:"8.8.4.4",mappedPort:47004},
    ]});
  });

  it("does not delay initial IPv6 or leak host, VPN, invalid or untrusted addresses", async () => {
    const { request, controller, diag, first, emit } = fixture("chat");
    emit(41000,"2400:abcd:abcd::1",stun,"host");
    await vi.advanceTimersByTimeAsync(110);
    expect(await first).toEqual({});
    diag.trickle4(token, controller.signal);
    emit(42000,"2400:abcd:abcd::1");
    emit(42001,"8.8.4.4",stun,"host");
    emit(42002,"8.8.4.4",stun,"srflx","vpn");
    emit(42002);
    emit(42003,"8.8.4.4","stun:other.invalid:3478");
    emit(42004,"198.18.0.3");
    emit(42005,"10.0.0.1");
    emit(42006,"999.0.0.1");
    emit(42007,"224.0.0.1");
    emit(42008,"8.8.4.4",stun,"relay");
    emit(70000);
    await vi.advanceTimersByTimeAsync(120);
    expect(request).not.toHaveBeenCalled();
    request.mockRejectedValueOnce(new TypeError("offline"));
    emit(42009,"8.8.4.4","");
    await vi.advanceTimersByTimeAsync(100);
    emit(42010);
    await vi.advanceTimersByTimeAsync(120);
    expect(request).toHaveBeenCalledOnce();
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({trickle4:token, mappings:[{mappedIP:"8.8.4.4",mappedPort:42009}]});
  });

  it.each(["invalid","expired","aborted","closed"])("does not post a late mapping when %s", async reason => {
    const { request, controller, diag, first, emit } = fixture();
    await vi.advanceTimersByTimeAsync(1200);
    expect(await first).toEqual({});
    diag.trickle4(reason === "invalid" ? "bad" : token, controller.signal);
    if (reason === "expired") await vi.advanceTimersByTimeAsync(4001);
    emit(43001);
    if (reason === "aborted") controller.abort();
    if (reason === "closed") diag.report("failed");
    await vi.advanceTimersByTimeAsync(500);
    expect(request.mock.calls.filter(([,init]) => JSON.parse(init.body).trickle4)).toHaveLength(0);
  });

  it("aborts an in-flight update together with its connection", async () => {
    const { request, controller, diag, first, emit } = fixture();
    await vi.advanceTimersByTimeAsync(1200);
    await first;
    request.mockImplementationOnce((_, init) => new Promise((_, reject) =>
      init.signal.addEventListener("abort", () => reject(init.signal.reason))));
    diag.trickle4(token,controller.signal);
    emit(43001);
    await vi.advanceTimersByTimeAsync(100);
    const signal = request.mock.calls[0][1].signal;
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(signal.aborted).toBe(true);
  });
});

it.each([["8.8.4.4","p2p"],["10.15.2.3","lan"],["172.18.1.3","lan"]])("classifies bound IPv4 host %s", async (address,route)=>{
  const stats = new Map<string,unknown>([
    ["transport",{type:"transport",selectedCandidatePairId:"selected"}],
    ["selected",{remoteCandidateId:"r",localCandidateId:"l"}],
    ["r",{candidateType:"host",address}],
    ["l",{candidateType:"host"}],
  ]);
  expect(await selectedRoute({getStats:async()=>stats} as RTCPeerConnection)).toBe(route);
});
