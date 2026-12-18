import { networkInterfaces } from 'node:os'
import { isIPv4 } from 'node:net'
import { accelerationAvailable, loadWebRTC } from './acceleration.mjs'
import { check, Problem } from './messages.mjs'

const unavailable = () => new Problem('局域网直连暂不可用', 503)

function createNativePeer() {
  const { RTCPeerConnection } = loadWebRTC()
  return new RTCPeerConnection({ iceServers: [] })
}

// Accept only the three fields needed for ICE and DTLS. In particular, never
// ask the Mac to initiate traffic to a caller-supplied candidate or hostname.
function dataOffer(offer) {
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
    'a=sctp-port:5000', 'a=max-message-size:65536', '',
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
function lanAnswer(sdp, addresses) {
  let found = false
  const lines = []
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith('a=candidate:')) {
      const host = /^a=candidate:\d+ 1 udp \d+ ([\d.]+) \d+ typ host\b/i.exec(line)
      if (!host || !addresses.has(host[1])) continue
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

export class LanPeers {
  #peers = new Set()
  #closed = false

  constructor(onChannel, { createPeer = createNativePeer, addresses = privateAddresses } = {}) {
    this.onChannel = onChannel
    this.createPeer = createPeer
    this.addresses = addresses
  }

  available() {
    // Re-check on each HTTPS heartbeat so installing the optional component
    // can enable direct connections without restarting the gateway.
    try { return this.createPeer !== createNativePeer || accelerationAvailable() }
    catch { return false }
  }

  async answer(device, offer) {
    const sdp = dataOffer(offer)
    if (this.#closed || device.revoked) throw unavailable()
    check(this.#peers.size < 16 && [...this.#peers].filter(p => p.device === device).length < 3,
      '直连数量已达上限', 429)
    let pc, channel, cleanup, timer
    const gathered = Promise.withResolvers()
    const peer = {
      device,
      close: () => {
        if (!this.#peers.delete(peer)) return
        clearTimeout(timer)
        gathered.resolve()
        try { cleanup?.() } finally {
          channel?.close()
          pc?.close()
        }
      },
    }
    const live = () => this.#peers.has(peer) && !device.revoked
    this.#peers.add(peer)
    try {
      const addresses = this.addresses()
      if (!addresses.size) throw unavailable()
      pc = this.createPeer()
      timer = setTimeout(peer.close, 10000).unref()
      pc.onconnectionstatechange = () => {
        if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) peer.close()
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
        ch.addEventListener('close', peer.close)
        ch.addEventListener('error', peer.close)
        const open = () => {
          ch.onopen = null
          if (!live()) return peer.close()
          clearTimeout(timer)
          try {
            const dispose = this.onChannel(device, ch, peer.close)
            if (typeof dispose === 'function') {
              if (live()) cleanup = dispose
              else dispose()
            }
          } catch { peer.close() }
        }
        if (ch.readyState === 'open') open()
        else ch.onopen = open
      }
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') gathered.resolve()
      }
      await pc.setRemoteDescription({ type: 'offer', sdp })
      if (!live()) throw unavailable()
      const answer = await pc.createAnswer()
      if (!live()) throw unavailable()
      await pc.setLocalDescription(answer)
      if (pc.iceGatheringState !== 'complete') await gathered.promise
      if (!live()) throw unavailable()
      return { sdp: lanAnswer(pc.localDescription.sdp, addresses) }
    } catch {
      peer.close()
      throw unavailable()
    }
  }

  revoke(device) {
    for (const peer of this.#peers) if (peer.device === device) peer.close()
  }

  close() {
    this.#closed = true
    for (const peer of this.#peers) peer.close()
  }
}
