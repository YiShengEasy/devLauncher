import { trace, sampleIce, tracing } from './diagnostics.mjs'
import { relayIP, relayPort } from './relay.mjs'
import { networkInterfaces } from 'node:os'
import { randomBytes } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'
import { physicalAvailable, PhysicalPeer } from './physical-peer.mjs'
import { check, Problem } from './messages.mjs'

const unavailable = () => new Problem('局域网直连暂不可用', 503)

function createNativePeer(p2p, lease, info) {
  if (!physicalAvailable()) throw unavailable()
  return new PhysicalPeer(p2p, lease, info)
}

// The TLS gateway overwrites the source IP. Never use an address from
// the offer as a destination, or accept caller-supplied candidate strings.
const mappingPort = port => Number.isInteger(port) && port >= 1024 && port <= 65535
function reverseCandidate(offer, observed, previous = []) {
  if (!offer?.mappedIP || !observed) return { reason: 'missing' }
  const extra = Array.isArray(offer.mappings) ? offer.mappings.slice(0, 2) : []
  const matches = [offer, ...extra].filter(m => m?.mappedIP === observed)
  if (!matches.length) return { reason: 'mismatch' }
  const ports = [...new Set(matches.map(m => m.mappedPort).filter(mappingPort))]
  if (!publicV4(observed) || observed === relayIP || !ports.length) return { reason: 'invalid' }
  const fresh = ports.filter(port => !previous.includes(port)).slice(0, 3 - previous.length)
  return { reason: 'matched', ports: fresh, lines: fresh.map((port, i) =>
    'a=candidate:' + (previous.length+i+1) + ' 1 udp ' + (1694498815-previous.length-i) + ' ' +
    observed + ' ' + port + ' typ srflx raddr 0.0.0.0 rport 0') }
}

function dataOffer(offer, lease, reverse) {
  const ports = lease ? offer?.relayPorts : []
  check(Array.isArray(ports) && (!lease || ports.length > 0) && ports.length <= 6 &&
    ports.every(relayPort), '无效的中继地址')
  const { ufrag, pwd, fingerprint } = offer ?? {}
  check(typeof ufrag === 'string' && /^[a-zA-Z0-9+/]{4,256}$/.test(ufrag) &&
    typeof pwd === 'string' && /^[a-zA-Z0-9+/]{22,256}$/.test(pwd) &&
    typeof fingerprint === 'string' && /^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(fingerprint),
    '无效的直连协商参数')
  return [
    'v=0', 'o=- 1 2 IN IP4 0.0.0.0', 's=-', 't=0 0', 'a=group:BUNDLE 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
    'a=ice-ufrag:' + ufrag, 'a=ice-pwd:' + pwd, 'a=ice-options:trickle',
    'a=fingerprint:sha-256 ' + fingerprint, 'a=setup:actpass', 'a=mid:0',
    'a=sctp-port:5000', 'a=max-message-size:65536',
    ...(reverse?.lines ?? []),
    ...ports.map((port, i) => 'a=candidate:' + (i+1) + ' 1 udp ' + (16777215-i) + ' ' + relayIP + ' ' + port + ' typ relay raddr 0.0.0.0 rport 0'), '',
  ].join('\r\n')
}

function privateAddresses() {
  const addresses = new Set()
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (!/^en\d+$/.test(name)) continue
    for (const { internal, address } of entries ?? []) {
      if (!internal && isIPv4(address) && /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(address)) {
        addresses.add(address)
      }
    }
  }
  return addresses
}

// libwebrtc also gathers loopback, TCP, VPN and IPv6 addresses, and inserts
// its preferred address into c=. Expose just the selected LAN host candidates.
function publicV4(ip) {
  if (!isIPv4(ip)) return false
  const [a,b,c] = ip.split('.').map(Number)
  return a !== 0 && a !== 10 && a !== 127 && a < 224 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113)
}

// Accept a physical base address or an OS-verified bound transport.
function publicMapping(line, addresses, bound = false, bound4) {
  const base = / raddr ([0-9.]+) rport ([0-9]+)(?: |$)/.exec(line)
  // Pion redacts the base by default. Accept this sentinel only from
  // our helper after the kernel has confirmed IP_BOUND_IF.
  if (!base || (!addresses.has(base[1]) && !(bound && (base[1] === '0.0.0.0' || bound4?.has(base[1]+':'+base[2]))))) return null
  const match = /^(?:a=)?candidate:\d+ 1 udp \d+ ([\d.]+) (\d+) typ srflx\b/i.exec(line)
  return match && publicV4(match[1]) && +match[2] > 0 && +match[2] <= 65535 ? match : null
}

function relayCandidate(line) {
  const match = /^(?:a=)?candidate:\d+ 1 udp \d+ ([\d.]+) (\d+) typ relay\b/i.exec(line)
  return match && match[1] === relayIP && relayPort(+match[2]) ? match : null
}

// Only the native helper can attest to an exact hardware-bound IPv6 socket.
// Never import an arbitrary phone IPv6 address from unverified signaling.
function nativeCandidate(line, bound6) {
  const m = /^a=candidate:\d+ 1 udp \d+ ([23][0-9a-f]{3}:[0-9a-f:]+) (\d+) typ host\b/i.exec(line)
  if (!m || !isIPv6(m[1]) || !bound6?.has('[' + m[1] + ']:' + m[2])) return null
  return m[0]
}

function lanAnswer(sdp, addresses, p2p, lease, bound, bound6, bound4) {
  let found = false
  const lines = []
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith('a=candidate:')) {
      if (lease) {
        const match = relayCandidate(line)
        if (match) {
          lines.push(match[0] + ' raddr 0.0.0.0 rport 0')
          found = true
        }
        continue
      }
      // Only advertise reflexive mappings gathered by this host's ICE agent.
      // Remove related addresses, network IDs and other adapter metadata.
      const mapped = p2p && publicMapping(line, addresses, bound, bound4)
      if (mapped) {
        lines.push(mapped[0] + ' raddr 0.0.0.0 rport 0')
        found = true
        continue
      }
      const v6 = p2p && bound && nativeCandidate(line, bound6)
      if (v6) {
        lines.push(v6)
        found = true
        continue
      }
      const host = /^a=candidate:\d+ 1 udp \d+ ([\d.]+) (\d+) typ host\b/i.exec(line)
      if (!host) continue
      const native4 = p2p && bound && publicV4(host[1]) && bound4?.has(host[1]+':'+host[2])
      if (!native4 && !addresses.has(host[1])) continue
      found = true
      lines.push(host[0])
    } else if (line.startsWith('o=')) lines.push('o=- 1 2 IN IP4 0.0.0.0')
    else if (line.startsWith('c=')) lines.push('c=IN IP4 0.0.0.0')
    else if (line.startsWith('m=')) lines.push('m=application 9 UDP/DTLS/SCTP webrtc-datachannel')
    else if (/^(?:[vst]=|a=(?:group:|mid:|ice-(?:ufrag|pwd|options):|fingerprint:|setup:|sctp-port:|max-message-size:))/.test(line)) {
      lines.push(line)
    }
  }
  if (!found) throw unavailable()
  return lines.join('\r\n') + '\r\n'
}

let sequence = 0

export class LanPeers {
  #peers = new Set()
  #closed = false
  #cooldown = new WeakMap()
  #released = new WeakMap()

  relayBusy(device, desktop) {
    return (this.#cooldown.get(device) ?? 0) > Date.now() ||
      (this.#released.get(device)?.[desktop] ?? 0) > Date.now() ||
      [...this.#peers].some(p => p.device === device && p.desktop === desktop && p.allocating)
  }

  releaseRelay(device, desktop, leaseId) {
    if (!leaseId) return false
    const peer = [...this.#peers].find(p => p.device === device && p.desktop === desktop && p.leaseId === leaseId)
    if (!peer) return false
    // Give the native peer time to release its allocation before a second
    // network-change notification starts another one. Keep chat independent.
    this.#released.set(device, { ...this.#released.get(device), [desktop]: Date.now() + 600 })
    peer.close('phone')
    return true
  }

  constructor(onChannel, { createPeer = createNativePeer, addresses = privateAddresses } = {}) {
    this.onChannel = onChannel
    this.createPeer = createPeer
    this.addresses = addresses
  }

  available() {
    try { return this.createPeer !== createNativePeer || physicalAvailable() }
    catch { return false }
  }

  // Only the TLS portal can attest the endpoint. Consume one short-lived
  // update on this exact negotiating peer, never create a fresh transport.
  trickle(device, offer, observed, grant) {
    const { trickle4, mappings } = offer
    const desktop = offer.purpose === 'desktop'
    const peer = typeof trickle4 === 'string' && [...this.#peers].find(p => p.update?.key === trickle4)
    const pending = peer?.update
    check(pending && !device.revoked && peer.device === device && peer.desktop === desktop &&
      pending.grant === grant && pending.observed === observed &&
      performance.now() < pending.until && ['new', 'connecting'].includes(pending.pc.connectionState),
      '直连协商已结束', 403)
    delete peer.update
    check(Array.isArray(mappings) && mappings.length >= 1 && mappings.length <= 2 &&
      mappings.every(m => m?.mappedIP === observed && mappingPort(m.mappedPort)), '无效的公网映射')
    const reverse = reverseCandidate({ ...mappings[0], mappings: mappings.slice(1) }, observed, pending.ports)
    check(reverse.lines, '无效的公网映射')
    try {
      for (const line of reverse.lines) pending.pc.addCandidate(line.slice(2))
    } catch { throw unavailable() }
    trace('trickle4', { ...pending.info, mappedCount: reverse.lines.length })
    return { added: reverse.lines.length }
  }

  async answer(device, offer, onChannel = this.onChannel, p2p = false, lease, observed, grant, scope) {
    const reverse = p2p && !lease ? reverseCandidate(offer, observed) : undefined
    const sdp = dataOffer(offer, lease, reverse)
    if (this.#closed || device.revoked || scope?.signal.aborted) throw unavailable()
    // Chat and desktop can probe LAN at the same time while both relays
    // still carry traffic. A stalled offer must not crowd out the other path.
    const desktop = offer.purpose === 'desktop'
    const split = desktop && offer.split === true
    const warm = desktop && offer.warm === true
    if (lease) check(!this.relayBusy(device, desktop), '中继协商中', 429)
    const own = [...this.#peers].filter(p => p.device === device)
    check(this.#peers.size < 16 && own.length < 6 &&
      own.filter(p => p.desktop === desktop).length < (p2p ? 4 : 3),
      '直连数量已达上限', 429)
    let pc, channel, frames, cleanup, timer, disconnectTimer, expiry, settle
    const gathered = Promise.withResolvers()
    const info = { peer: ++sequence, purpose: desktop ? 'desktop' : 'chat', warm,
      path: lease ? 'turn' : p2p ? 'p2p' : 'lan', stun: !lease && p2p ? 'numeric' : 'none' }
    const start = Date.now()
    trace('offer', info)
    if (reverse) trace('reverse-ice', { ...info, reason: reverse.reason, bidirectional: !!reverse.lines, mappedCount: reverse.lines?.length ?? 0 })
    let sampling
    const peer = {
      device, p2p, desktop, allocating: !!lease, leaseId: lease?.leaseId,
      close: (reason = 'closed') => {
        if (!this.#peers.delete(peer)) return
        scope?.signal.removeEventListener('abort', peer.close)
        scope?.closed()
        delete peer.update
        clearInterval(sampling)
        trace('peer-close', { ...info, reason: typeof reason === 'string' ? reason : 'channel', elapsedMs: Date.now() - start })
        clearTimeout(timer)
        clearTimeout(expiry)
        clearTimeout(settle)
        clearTimeout(disconnectTimer)
        gathered.resolve()
        try { cleanup?.() } finally {
          channel?.close()
          frames?.close()
          pc?.close()
        }
      },
    }
    const live = () => this.#peers.has(peer) && !device.revoked
    this.#peers.add(peer)
    scope?.signal.addEventListener('abort', peer.close, { once: true })
    try {
      const addresses = this.addresses()
      if (!addresses.size && !p2p) throw unavailable()
      pc = this.createPeer(p2p, lease, info)
      if (split) {
        // The viewer reserves the same SCTP stream. Only the gateway writes
        // here. Input, ACKs and the login remain on the control channel.
        frames = pc.createDataChannel('dl-frames', { ordered: true, negotiated: true, id: 10 })
        for (const type of ['error', 'close', 'message']) frames.addEventListener(type, peer.close)
      }
      if (lease) expiry = setTimeout(() => peer.close('expiry'), Math.max(1, lease.expiresAt - Date.now())).unref()
      timer = setTimeout(() => peer.close('handshake-timeout'), 10000).unref()
      pc.onconnectionstatechange = () => {
        clearTimeout(disconnectTimer)
        if (!live()) return
        if (!['new', 'connecting'].includes(pc.connectionState)) delete peer.update
        trace('ice-state', { ...info, state: pc.connectionState, elapsedMs: Date.now() - start })
        if (['failed', 'closed'].includes(pc.connectionState)) peer.close(pc.connectionState)
        // Match the phone's grace period for transient ICE loss on wake.
        if (pc.connectionState === 'disconnected') {
          disconnectTimer = setTimeout(() => peer.close('disconnected'), 2500).unref()
        }
      }
      pc.ondatachannel = event => {
        const ch = event.channel
        // wrtc represents the two unset reliability limits as uint16 max.
        if (!live() || channel || ch.label !== 'devlauncher' || !ch.ordered ||
          [ch.maxRetransmits, ch.maxPacketLifeTime].some(v => v != null && v !== 65535)) {
          ch.close()
          return peer.close()
        }
        channel = ch
        delete peer.update
        ch.addEventListener('close', peer.close)
        ch.addEventListener('error', peer.close)
        const open = () => {
          ch.onopen = null
          if (!live()) return peer.close()
          clearTimeout(timer)
          try {
            peer.allocating = false
            trace('channel-open', { ...info, elapsedMs: Date.now() - start })
            if (tracing()) {
              const sample = () => {
                if (!tracing()) return clearInterval(sampling)
                if (pc instanceof PhysicalPeer) pc.sample()
                else void sampleIce(pc, info, ch, frames)
              }
              sampling = setInterval(sample, 3000).unref()
              sample()
            }
            const dispose = onChannel(device, ch, peer.close, frames, warm, info.peer)
            if (typeof dispose === 'function') {
              if (live()) cleanup = dispose
              else dispose()
            }
          } catch { peer.close() }
        }
        if (ch.readyState === 'open') open()
        else ch.onopen = open
      }
      if (lease) pc.onicecandidate = e => {
        if (relayCandidate(e.candidate?.candidate)) gathered.resolve()
      }
      else if (p2p) pc.onicecandidate = e => {
        // Collect near-simultaneous mappings without waiting for silent adapters.
        if (live() && publicMapping(e.candidate?.candidate, addresses)) settle ??= setTimeout(gathered.resolve, 100)
      }
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') gathered.resolve()
      }
      await pc.setRemoteDescription({ type: 'offer', sdp })
      if (!live()) throw unavailable()
      const answer = await pc.createAnswer()
      if (!live()) throw unavailable()
      await pc.setLocalDescription(answer)
      if (pc.iceGatheringState !== 'complete') {
        // Allow a delayed STUN retransmission but leave time for the ICE handshake.
        const deadline = p2p && setTimeout(gathered.resolve, lease ? 1400 : 2200)
        try { await gathered.promise } finally { if (deadline) clearTimeout(deadline) }
      }
      if (!live()) throw unavailable()
      const local = pc.localDescription.sdp
      const bound = pc instanceof PhysicalPeer && pc.bound
      const missingRelay = lease && !local.split(/\r?\n/).some(relayCandidate)
      if (missingRelay && [486, 508].includes(pc.errorCode)) {
        trace('turn-quota', { ...info, errorCode: pc.errorCode })
        this.#cooldown.set(device, Date.now() + 15000)
        throw unavailable()
      }
      if (missingRelay && lease.ice.urls?.length > 1 && lease.expiresAt > Date.now()+3000) {
        peer.close()
        const ice = { ...lease.ice, urls: lease.ice.urls.slice(1) }
        return this.answer(device, offer, onChannel, p2p, { ...lease, ice }, observed, grant, scope)
      }
      if (p2p && !lease) {
        const mapped = local.split(/\r?\n/).filter(line => /^a=candidate:\S+ 1 udp .* typ srflx\b/i.test(line))
        const physicalCount = mapped.filter(line => publicMapping(line, addresses, bound, pc.bound4)).length
        const ipv6Count = bound ? local.split(/\r?\n/).filter(line => nativeCandidate(line, pc.bound6)).length : 0
        trace('mapping', { ...info, physicalCount, ipv6Count, filteredCount: mapped.length - physicalCount })
      }
      const ports = reverse?.ports ?? []
      if (p2p && !lease && publicV4(observed) && observed !== relayIP && ports.length < 3 &&
          !channel && ['new', 'connecting'].includes(pc.connectionState) && typeof pc.addCandidate === 'function') {
        peer.update = { key: randomBytes(24).toString('base64url'), observed, grant, ports, pc, info,
          until: performance.now() + 4000 }
      }
      return { sdp: lanAnswer(local, addresses, p2p, lease, bound, pc.bound6, pc.bound4),
        ...(peer.update && { trickle4: peer.update.key }),
        ...(!desktop && lease && { chatStandby: true }), ...(split && { split: true }), ...(warm && { warm: true }) }
    } catch {
      peer.close('negotiation')
      throw unavailable()
    }
  }

  revokePublic(device) {
    for (const peer of this.#peers) if (peer.device === device && peer.p2p) peer.close('permission')
  }

  revoke(device) {
    for (const peer of this.#peers) if (peer.device === device) peer.close('revoked')
  }

  close() {
    this.#closed = true
    for (const peer of this.#peers) peer.close()
  }
}
