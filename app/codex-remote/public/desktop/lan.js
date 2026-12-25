// Dedicated ordered channel. Only the paired HTTPS origin handles signaling.
// Only a separately hosted portal supplies this runtime configuration.
// Local bundles never discover relay addresses from storage or pairing links.
const server = globalThis.devLauncherServer;
const portal = server?.origin && server.origin === globalThis.location?.origin && server.origin.startsWith("https://");
const { publicIP, turnHost } = portal && server.turnEnabled !== false ? server : {};
const stunUrls = publicIP ? [`stun:${publicIP}:3478`] : [];
const turnUrls = new Set(publicIP && turnHost ? [
  ...[publicIP, turnHost].flatMap(host => [
    `turn:${host}:3478?transport=udp`,
    `turn:${host}:3478?transport=tcp`,
  ]),
  `turns:${turnHost}:5349?transport=tcp`,
] : []);
export function iceConfig(p2p, ice) {
  // Use the configured numeric STUN service, including after failed probes.
  const iceServers = p2p ? stunUrls.map(urls => ({ urls })) : [];
  if (ice && turnUrls.size) {
    const urls = Array.isArray(ice.urls) ? ice.urls.slice(0, 1) : [ice.urls];
    return { iceServers: [{ ...ice, urls }], iceTransportPolicy: "relay" };
  }
  return { iceServers };
}

const managed = new WeakMap(), retryAt = new Map();
export function turnLease(ice) { return managed.get(ice)?.leaseId; }
export function releaseTurn(ice) {
  const active = managed.get(ice);
  if (!active) return;
  managed.delete(ice);
  const { identity, purpose, leaseId, leave } = active;
  globalThis.removeEventListener?.("pagehide", leave);
  void fetch("/api/turn", {
    method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", keepalive: true,
    headers: { "Content-Type": "application/json", "X-Codex-Remote": "1", "X-Codex-Identity": identity },
    body: JSON.stringify({ purpose, releaseTurn: leaseId }),
  }).catch(() => {});
}

// Provision per negotiation only. Do not put credentials in postMessage,
// session storage, the address bar or an error message.
export async function turnConfig(identity, signal, purpose) {
  signal.throwIfAborted();
  if (!turnUrls.size) throw Error("TURN unavailable");
  if (!identity || typeof identity !== "string" || (purpose && purpose !== "desktop")) throw Error("Invalid TURN request");
  const key = identity + ":" + (purpose ?? "data");
  if (performance.now() < retryAt.get(key)) throw Error("TURN cooling down");
  retryAt.delete(key);
  const response = await fetch("/api/turn", {
    method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal,
    headers: { "Content-Type": "application/json", "X-Codex-Remote": "1", "X-Codex-Identity": identity },
    body: JSON.stringify({ purpose, managed: true }),
  });
  if (response.status === 429) {
    retryAt.set(key, performance.now() + 1800);
    throw Object.assign(Error("TURN cooling down"), {turnBusy:true});
  }
  if (!response.ok) throw Error("TURN unavailable");
  const { ice, expiresAt, leaseId } = await response.json();
  if (ice && typeof ice === "object" && typeof leaseId === "string" && /^[\w-]{32}$/.test(leaseId)) {
    const leave = () => releaseTurn(ice);
    managed.set(ice, { identity, purpose, leaseId, leave, key });
    globalThis.addEventListener?.("pagehide", leave, { once: true });
  }
  if (signal.aborted) releaseTurn(ice);
  signal.throwIfAborted();
  const urls = Array.isArray(ice?.urls) ? ice.urls : [ice?.urls];
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() + 10000 ||
      !urls.length || !urls.every(url => turnUrls.has(url)) ||
      typeof ice.username !== "string" || !ice.username || typeof ice.credential !== "string" || !ice.credential) {
    releaseTurn(ice);
    throw Error("Invalid TURN configuration");
  }
  ice.urls = urls;
  return { ice, expiresAt };
}

const quotaBlocked = new WeakSet();
function recordQuota(peer, event) {
  if (event.errorCode === 486 || event.errorCode === 508) quotaBlocked.add(peer);
}

// Provide only port numbers for our own authenticated relay pool. The Mac
// constructs its own ICE candidates and never accepts arbitrary SDP addresses.
export function relayPorts(peer, signal, timeout = 2800) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const ports = new Set();
    function add(line) {
      const m = /^(?:a=)?candidate:\S+ 1 udp \d+ (\S+) (\d+) typ relay\b/i.exec(line);
      if (m && m[1] === publicIP && +m[2] >= 49160 && +m[2] <= 49257) ports.add(+m[2]);
    }
    function allocationError(event) {
      recordQuota(peer, event);
      // An adapter may still succeed. Let gathering finish before giving up.
    }
    function done() {
      peer.removeEventListener("icecandidateerror", allocationError);
      clearTimeout(timer);
      peer.removeEventListener("icecandidate", candidate);
      signal.removeEventListener("abort", done);
      if (ports.size && !signal.aborted) resolve([...ports]);
      else reject(signal.reason || Error("TURN candidate unavailable"));
    }
    function candidate(event) {
      if (event.candidate) add(event.candidate.candidate);
      if (!event.candidate || ports.size) done();
    }
    const timer = setTimeout(done, timeout);
    signal.addEventListener("abort", done, { once: true });
    peer.addEventListener("icecandidateerror", allocationError);
    peer.addEventListener("icecandidate", candidate);
    for (const line of (peer.localDescription?.sdp || "").split(/\r?\n/)) add(line);
    if (ports.size || peer.iceGatheringState === "complete") done();
  });
}

// Avoid racing three allocations per adapter per channel. Use the credential
// for one transport at a time and restart ICE only if gathering failed.
export async function relayOffer(peer, offer, signal, ice) {
  const urls = Array.isArray(ice.urls) ? ice.urls : [ice.urls];
  for (let i = 0; i < urls.length; i++) {
    signal.throwIfAborted();
    if (i) {
      peer.setConfiguration(iceConfig(true, { ...ice, urls: [urls[i]] }));
      offer = await peer.createOffer({ iceRestart: true });
      await peer.setLocalDescription(offer);
    }
    try {
      const ports = await relayPorts(peer, signal, i === 0 && urls.length > 1 ? 1250 : 2200);
      return { offer, ports: ports.slice(0, 6) };
    } catch (error) {
      if (quotaBlocked.has(peer) && managed.has(ice)) retryAt.set(managed.get(ice).key, performance.now() + 15000);
      if (signal.aborted || quotaBlocked.has(peer) || i + 1 === urls.length) throw error;
    }
  }
  throw Error("No relay transport");
}

// Mac host candidates are filtered to its LAN interfaces. The answer may
// contain both host and reflexive candidates, so inspect the selected pair.
function globalV6(ip) {
  if (typeof ip !== "string" || !/^[23][0-9a-f]{3}:[0-9a-f:]+$/i.test(ip)) return false;
  try {
    const normalized = new URL("https://[" + ip + "]/").hostname.slice(1,-1);
    return !/^(?:2002:|2001:(?::|[0-9a-f]{1,2}:|1[0-9a-f]{2}:|db8:)|3fff:(?::|[0-9a-f]{1,3}:))/i.test(normalized);
  } catch { return false; }
}

export async function selectedRoute(peer, socket) {
  try {
    const stats = await peer.getStats();
    const reports = Array.from(stats.values());
    const transport = reports.find(r => r.type === "transport" && r.selectedCandidatePairId);
    const pair = transport ? stats.get(transport.selectedCandidatePairId) :
      reports.find(r => r.type === "candidate-pair" && r.state === "succeeded" && r.selected);
    const remote = stats.get(pair?.remoteCandidateId);
    const local = stats.get(pair?.localCandidateId);
    // The browser owns interface selection. Discard a known tunnel on
    // initial selection and on ICE migration, before carrying user traffic.
    if (local?.networkType === "vpn" || /^198\.1[89]\./.test(local?.address || local?.ip || "")) {
      socket?.close();
      return "direct";
    }
    const v6 = remote?.candidateType === "host" && globalV6(remote.address || remote.ip);
    if (socket) socket.ipv6 = v6 && local?.candidateType !== "relay";
    if (remote?.candidateType === "relay" || local?.candidateType === "relay") return "turn";
    if (remote?.candidateType === "host") {
      const ip = remote.address || remote.ip || "";
      const global4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) &&
        !/^(?:10|127|192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01]))\./.test(ip);
      return v6 || global4 ? "p2p" : "lan";
    }
    if (remote?.candidateType === "srflx" || remote?.candidateType === "prflx") return "p2p";
  } catch { /* Limited WebKit stats support. */ }
  return "direct";
}

// Only report counts, never SDP or addresses. The authenticated offer carries
// up to three UDP mappings, each checked by the gateway against the TLS source.
export function phoneIce(peer, identity, purpose, path) {
  const start = performance.now();
  let errorCode, reported = false, finish;
  let submitted, onLate, cancelLate;
  const trusted = new Set();
  const hosts = new Set(), mapped = new Map(), excluded = new Set();
  const ipv6 = new Set(), bases = new Map();
  // Some WebKit versions omit the source URL. Only accept such events
  // from a peer whose entire ICE server list is our configured STUN list.
  function trustedSource(url) {
    if (url) return stunUrls.includes(url);
    try {
      const urls = peer.getConfiguration().iceServers.flatMap(s => s.urls);
      return urls.length > 0 && urls.every(u => stunUrls.includes(u));
    } catch { return false; }
  }
  // Only compare candidates with an exposed, identical base socket.
  // Browsers may redact the base or collapse equivalent STUN candidates.
  function observeBase(line, ip, port, url) {
    const base = / raddr ([0-9.]+) rport ([0-9]+)/i.exec(line);
    if (!base || base[1] === "0.0.0.0" || !+base[2] || !url) return;
    const key = base[1] + ":" + base[2];
    if (!bases.has(key)) bases.set(key, new Map());
    bases.get(key).set(url, {ip, port, preserved: +port === +base[2]});
  }
  function observedMapping() {
    for (const endpoints of bases.values()) {
      const [a,b] = endpoints.values();
      if (a && b) return a.ip !== b.ip ? "different-ip" : a.port !== b.port ? "different-port" : "same";
    }
    return "unknown";
  }
  function add(line, networkType, url) {
    const match = /^(?:a=)?candidate:\S+ 1 udp \d+ (\S+) (\d+) typ (host|srflx)\b/i.exec(line);
    if (!match) return;
    const [, ip, port, kind] = match;
    const key = ip + ":" + Number(port);
    if (networkType === "vpn" || / raddr 198\.1[89]\./.test(line)) {
      excluded.add(key);
      mapped.delete(key);
      ipv6.delete(key);
      return;
    }
    if (excluded.has(key)) return;
    if (globalV6(ip)) ipv6.add(key);
    if (kind === "host") hosts.add(key);
    else if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) && +port >= 1024 && +port <= 65535 &&
        !/^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168|198\.1[89]|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(ip)) {
      observeBase(line, ip, port, url);
      mapped.set(key, { mappedIP: ip, mappedPort: +port });
      if (path === "p2p" && trustedSource(url) && ip.split(".").every(octet => String(+octet) === octet && +octet <= 255) &&
          +ip.split(".")[0] < 224 && !/^(?:192\.0\.|192\.88\.99\.|198\.51\.100\.|203\.0\.113\.)/.test(ip)) trusted.add(key);
    }
  }
  function candidate(event) {
    if (event.candidate) add(event.candidate.candidate, event.candidate.networkType, event.url || event.candidate.url);
    finish?.(!event.candidate);
    onLate?.(!event.candidate);
  }
  function error(event) {
    errorCode = event.errorCode;
    if (path === "turn") recordQuota(peer, event);
  }
  const counters = { requests: 0, responses: 0, remoteCount: 0 };
  async function sample() {
    try {
      const stats = await peer.getStats();
      let requests = 0, responses = 0, remoteCount = 0;
      for (const item of stats.values()) {
        if (item.type === "remote-candidate") remoteCount++;
        if (item.type === "local-candidate" && item.networkType !== "vpn" && globalV6(item.address || item.ip)) {
          ipv6.add((item.address || item.ip) + ":" + item.port);
        }
        if (item.type === "candidate-pair") {
          requests += item.requestsSent || 0;
          responses += item.responsesReceived || 0;
        }
      }
      for (const [key, value] of Object.entries({ requests, responses, remoteCount })) {
        counters[key] = Math.max(counters[key], value);
      }
    } catch { /* Some browsers release the ICE report as soon as the channel closes. */ }
  }
  const snapshots = path === "p2p" ? [750, 1800, 3500].map(ms => setTimeout(sample, ms)) : [];
  peer.addEventListener("icecandidate", candidate);
  peer.addEventListener("icecandidateerror", error);
  return {
    gather(signal) {
      signal.throwIfAborted();
      for (const line of (peer.localDescription?.sdp || "").split(/\r?\n/)) add(line);
      return new Promise((resolve, reject) => {
        let settle;
        const done = () => {
          clearTimeout(timer);
          clearTimeout(settle);
          signal.removeEventListener("abort", done);
          finish = undefined;
          if (signal.aborted) return reject(signal.reason);
          submitted = new Set(Array.from(mapped.keys()).slice(0, 3));
          const [first, ...mappings] = Array.from(submitted, key => mapped.get(key));
          resolve(mappings.length ? { ...first, mappings } : first || {});
        };
        const timer = setTimeout(done, 1200);
        finish = complete => {
          if (complete || mapped.size >= 3) return done();
          if (mapped.size || ipv6.size) settle ??= setTimeout(done, 110);
        };
        signal.addEventListener("abort", done, { once: true });
        finish(peer.iceGatheringState === "complete" || (!peer.iceGatheringState && mapped.size));
      });
    },
    // The first offer keeps its existing timing. A response can authorize
    // one small update, including candidates gathered while HTTPS was busy.
    trickle4(token, signal, onSupplement) {
      if (path !== "p2p" || !submitted || cancelLate || reported || signal.aborted ||
          typeof token !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(token)) return;
      const controller = new AbortController();
      let timer;
      const pending = () => Array.from(mapped.keys()).filter(key => trusted.has(key) && !submitted.has(key))
        .slice(0, 2).map(key => mapped.get(key));
      const cancel = cancelLate = () => {
        onLate = undefined;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        controller.abort();
      };
      async function send() {
        clearTimeout(timer);
        timer = undefined;
        const mappings = pending();
        if (!onLate || !mappings.length) return;
        onLate = undefined;
        timer = setTimeout(cancel, 2000);
        onSupplement?.();
        try {
          await fetch("/api/direct", {
            method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal: controller.signal,
            headers: { "Content-Type": "application/json", "X-Codex-Remote": "1", "X-Codex-Identity": identity },
            body: JSON.stringify({ trickle4: token, purpose: purpose === "desktop" ? purpose : undefined, mappings }),
          });
        } catch { /* Supplemental candidates are optional. */ }
        finally { cancel(); }
      }
      onLate = complete => {
        const count = pending().length;
        if (count === 2 || (count && complete)) void send();
        else if (count) timer ??= setTimeout(send, 80);
      };
      signal.addEventListener("abort", cancel, { once: true });
      const expiry = setTimeout(cancel, 4000);
      controller.signal.addEventListener("abort", () => clearTimeout(expiry), { once: true });
      onLate(peer.iceGatheringState === "complete");
    },
    report(reason) {
      if (reported) return;
      reported = true;
      cancelLate?.();
      snapshots.forEach(clearTimeout);
      peer.removeEventListener("icecandidate", candidate);
      peer.removeEventListener("icecandidateerror", error);
      const report = { diagnostic: true, purpose: purpose === "desktop" ? purpose : undefined,
        path, reason, state: peer.iceConnectionState, gathering: peer.iceGatheringState, errorCode,
        hostCount: hosts.size, mappedCount: mapped.size, elapsedMs: performance.now() - start };
      async function send() {
        await sample();
        const first = bases.values().next().value?.values().next().value;
        Object.assign(report, counters, {ipv6Count:ipv6.size, mapping:observedMapping(), preserved:first?.preserved});
        await fetch("/api/direct", { method: "POST", credentials: "same-origin", cache: "no-store",
          redirect: "error", headers: { "Content-Type": "application/json", "X-Codex-Remote": "1",
            "X-Codex-Identity": identity }, body: JSON.stringify(report) });
      }
      void send().catch(() => {});
    },
  };
}

export async function openLan(identity, signal, p2p = false, turn = false, warm = false, onSupplement) {
  signal.throwIfAborted();
  const config = turn ? await turnConfig(identity, signal, "desktop") : undefined;
  if (signal.aborted) releaseTurn(config?.ice);
  signal.throwIfAborted();
  const numeric = p2p && !turn;
  let peer;
  try { peer = new RTCPeerConnection(iceConfig(p2p, config?.ice)); }
  catch (error) { releaseTurn(config?.ice); throw error; }
  const diagnostic = phoneIce(peer, identity, "desktop", turn ? "turn" : p2p ? "p2p" : "lan");
  let frame, offset = 0, rejectOpen, disconnectTimer;
  const socket = {
    expiresAt: config?.expiresAt,
    route: turn ? "turn" : p2p ? "direct" : "lan",
    readyState: WebSocket.CONNECTING,
    close() {
      if (socket.readyState === WebSocket.CLOSED) return;
      socket.readyState = WebSocket.CLOSED;
      clearTimeout(disconnectTimer);
      peer.onconnectionstatechange = null;
      signal.removeEventListener("abort", socket.close);
      diagnostic.report(signal.aborted ? "timeout" : "failed");
      peer.close();
      releaseTurn(config?.ice);
      frame = undefined;
      rejectOpen?.(new Error("LAN closed"));
      socket.onclose?.();
    },
  };
  signal.addEventListener("abort", socket.close, { once: true });
  try {
    const channel = peer.createDataChannel("devlauncher", { ordered: true });
    channel.binaryType = "arraybuffer";
    channel.onerror = channel.onclose = socket.close;
    peer.onconnectionstatechange = () => {
      clearTimeout(disconnectTimer);
      if (["failed", "closed"].includes(peer.connectionState)) return socket.close();
      // Match the gateway's ICE grace period. Brief packet loss can trigger
      // disconnected even though the ordered channel is still usable.
      if (peer.connectionState === "disconnected") {
        disconnectTimer = setTimeout(() => {
          if (peer.connectionState === "disconnected") socket.close();
        }, 2500);
      }
    };
    socket.send = text => {
      try { channel.send(text); } catch { socket.close(); }
    };
    // Never put input, authentication or heartbeats in the frame stream.
    // Old gateways multiplex both on the original ordered channel.
    let media, checkOpen, ready = !warm, echo;
    // Measure control traffic after ICE and DTLS finish. Exclude signaling.
    if (warm) socket.measure = async () => {
      const samples = [];
      for (let i = 0; i < 3; i++) {
        if (socket.readyState !== WebSocket.OPEN) return Infinity;
        const start = performance.now();
        const elapsed = await new Promise(resolve => {
          const timeout = setTimeout(() => resolve(Infinity), 1100);
          echo = () => { clearTimeout(timeout); resolve(performance.now() - start); };
          socket.send("latency");
        });
        echo = undefined;
        if (!Number.isFinite(elapsed)) return Infinity;
        samples.push(elapsed);
      }
      return samples.sort((a,b) => a-b)[1];
    };
    const receiveFrame = ({ data }) => {
      if (typeof data === "string") {
        if (frame) return socket.close();
        if (!data.startsWith("frame:")) return socket.close();
        const size = Number(data.slice(6));
        if (!Number.isInteger(size) || size < 8 || size > 16 * 1024 * 1024) return socket.close();
        frame = new Uint8Array(size);
        offset = 0;
      } else {
        if (!frame || !(data instanceof ArrayBuffer) || offset + data.byteLength > frame.length) return socket.close();
        frame.set(new Uint8Array(data), offset);
        offset += data.byteLength;
        if (offset === frame.length) {
          const complete = frame.buffer;
          frame = undefined;
          socket.onmessage?.({ data: complete });
        }
      }
    };
    channel.onmessage = event => {
      const data = event.data;
      if (data === "latency" && warm) return echo?.();
      if (data === "ready" && warm) {
        ready = true;
        checkOpen?.();
      } else if (typeof data === "string" && !data.startsWith("frame:")) {
        socket.onmessage?.({ data });
      } else if (!media) receiveFrame(event);
      else socket.close();
    };
    let offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    let ports;
    if (turn) ({ offer, ports } = await relayOffer(peer, offer, signal, config.ice));
    const mapping = numeric ? await diagnostic.gather(signal) : {};
    const response = await fetch("/api/direct", {
      method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal,
      headers: { "Content-Type": "application/json", "X-Codex-Remote": "1", "X-Codex-Identity": identity },
      body: JSON.stringify({
        purpose: "desktop", split: true, warm: warm || undefined, fixedStun: numeric || undefined, turn: turn || undefined, p2p: p2p || undefined,
        ...mapping, relayPorts: ports, expiresAt: config?.expiresAt, leaseId: turnLease(config?.ice),
        ufrag: /^a=ice-ufrag:(\S+)/m.exec(offer.sdp)?.[1],
        pwd: /^a=ice-pwd:(\S+)/m.exec(offer.sdp)?.[1],
        fingerprint: /^a=fingerprint:sha-256 (\S+)/mi.exec(offer.sdp)?.[1],
      }),
    });
    if (!response.ok) throw Error("LAN unavailable");
    const answer = await response.json();
    signal.throwIfAborted();
    if (warm && !answer.warm) throw Error("No warm handoff support");
    if (numeric) diagnostic.trickle4(answer.trickle4, signal, onSupplement);
    if (answer.split) {
      media = peer.createDataChannel("dl-frames", { negotiated: true, id: 10, ordered: true });
      media.binaryType = "arraybuffer";
      media.onmessage = receiveFrame;
      media.onerror = media.onclose = socket.close;
      socket.split = true;
    }
    await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    await new Promise((resolve, reject) => {
      rejectOpen = reject;
      checkOpen = () => {
        if (socket.readyState === WebSocket.CLOSED) return reject(Error("LAN closed"));
        if (ready && channel.readyState === "open" && (!media || media.readyState === "open")) resolve();
      };
      channel.onopen = checkOpen;
      if (media) media.onopen = checkOpen;
      checkOpen();
    });
    rejectOpen = undefined;
    signal.throwIfAborted();
    if (socket.readyState === WebSocket.CLOSED) throw Error("LAN closed");
    {
      const update = () => selectedRoute(peer, socket).then(route => { socket.route = turn ? "turn" : p2p ? route : "lan"; });
      const ice = peer.sctp?.transport?.iceTransport;
      if (ice) ice.onselectedcandidatepairchange = update;
      await Promise.race([update(), new Promise(resolve => setTimeout(resolve, 120))]);
      if (socket.readyState === WebSocket.CLOSED) throw Error("ICE path unavailable");
    }
    diagnostic.report("connected");
    socket.readyState = WebSocket.OPEN;
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  }
}
