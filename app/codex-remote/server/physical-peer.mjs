// One short-lived, socket-bound macOS helper per peer. The private pipes
// transport the same ordered messages as the browser data channels.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { trace, tracing, testRouter, routerUnavailable } from './diagnostics.mjs'
import { join } from 'node:path'
import { foregroundRtc } from './rtc-runtime.mjs'

const source = fileURLToPath(new URL('../', import.meta.url))
export let binary
export function preparePhysicalRtc(runtime) {
  if (process.platform === 'darwin') binary = foregroundRtc(source, join(runtime, 'rtc-cache'))
}
export const physicalAvailable = () => process.platform === 'darwin' && !!binary && existsSync(binary)

class Channel extends EventTarget {
  ordered = true
  readyState = 'connecting'
  pending = 0
  buffer = 0
  get bufferedAmount() { return this.pending + this.buffer }
  constructor(peer, media) {
    super()
    this.peer = peer
    this.media = media
    this.label = media ? 'dl-frames' : 'devlauncher'
  }
  send(data) {
    const bytes = Buffer.from(data)
    if (this.readyState !== 'open' || bytes.length > 65536 || this.bufferedAmount > 16 * 1024 * 1024) {
      throw Error('RTC queue unavailable')
    }
    this.pending += bytes.length
    this.peer.write({ media: this.media, text: typeof data === 'string', data: bytes.toString('base64') })
  }
  close() { this.peer.close() }
}

export class PhysicalPeer {
  iceGatheringState = 'complete'
  connectionState = 'new'
  bound6 = new Set()
  bound4 = new Set()
  control = new Channel(this, false)
  constructor(p2p, lease, info) {
    this.info = info
    this.options = { p2p, url: lease?.ice.urls[0], username: lease?.ice.username, credential: lease?.ice.credential }
  }
  createDataChannel() { return this.frames = new Channel(this, true) }
  setRemoteDescription({ sdp }) { this.options.sdp = sdp }
  createAnswer() {
    return new Promise((resolve, reject) => {
      const child = this.child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', GOMAXPROCS: '2' } })
      this.reject = reject
      const fail = () => {
        if (this.closed) return
        this.connectionState = 'failed'
        this.onconnectionstatechange?.()
        this.close()
      }
      child.once('error', fail)
      child.once('exit', fail)
      child.stdin.on('error', fail)
      child.stdout.on('error', fail)
      createInterface({ input: child.stdout }).on('line', line => {
        if (this.closed) return
        try {
          const m = JSON.parse(line)
          const ch = m.media ? this.frames : this.control
          switch (m.event) {
            case 'bound':
              if (!/^en\d+$/.test(m.iface)) return fail()
              this.bound = true
              if (m.endpoint) (m.ipv6 ? this.bound6 : this.bound4).add(m.endpoint)
              trace('socket-bound', { ...this.info, iface: m.iface, protocol: m.protocol, ipv6: m.ipv6 })
              break
            case 'nat':
              trace('nat-behavior', { ...this.info, iface: m.iface, primary: m.primary, secondary: m.secondary,
                mapping: m.mapping, stability: m.stability, preserved: m.preserved })
              break
            case 'gateway-map':
              if (m.state !== 'mapped') routerUnavailable()
              trace('gateway-map', { ...this.info, state: m.state, iface: m.iface })
              break
            case 'answer':
              if (!this.bound) return fail()
              this.errorCode = m.errorCode
              this.reject = undefined
              if (this.info.path === 'p2p' && tracing()) {
                this.probe = setTimeout(() => {
                  if (!this.closed && tracing() && child.stdin.writable) this.write({ checks: true })
                }, 3150).unref()
              }
              resolve({ type: 'answer', sdp: m.sdp })
              break
            case 'state':
              this.connectionState = m.state
              this.onconnectionstatechange?.()
              break
            case 'open':
              ch.readyState = 'open'
              if (!m.media) this.ondatachannel?.({ channel: ch })
              ch.onopen?.()
              break
            case 'message': {
              const data = Buffer.from(m.data || '', 'base64')
              ch.onmessage?.({ data: m.text ? data.toString('utf8') : data })
              break
            }
            case 'sent':
              ch.pending = Math.max(0, ch.pending - m.size)
              ch.buffer = m.buffer
              if (ch.bufferedAmount <= 16384) ch.onbufferedamountlow?.()
              break
            case 'drain':
              ch.buffer = m.buffer
              if (ch.bufferedAmount <= 16384) ch.onbufferedamountlow?.()
              break
            case 'checks':
              trace('ice-checks', { ...this.info, ...m })
              break
            case 'stats':
              trace('ice', { ...this.info, ...m, buffer: this.control.bufferedAmount,
                mediaBuffer: this.frames?.bufferedAmount })
              break
            case 'close': fail(); break
          }
        } catch { fail() }
      })
      const gateway = this.info.path === 'p2p' && this.info.purpose === 'desktop' ? testRouter() : undefined
      this.write({ ...this.options, split: !!this.frames, diagnostics: tracing(), gateway })
      this.options = undefined
    })
  }
  setLocalDescription(answer) { this.localDescription = answer }
  addCandidate(candidate) {
    if (this.closed || !this.bound || this.info.path !== 'p2p' ||
        !['new', 'connecting'].includes(this.connectionState)) throw Error('RTC unavailable')
    this.write({ candidate })
  }
  write(message) {
    if (!this.child?.stdin.writable || this.child.stdin.writableLength > 24 * 1024 * 1024) throw Error('RTC unavailable')
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }
  sample() { if (!this.closed && this.child?.stdin.writable) this.write({ stats: true }) }
  close() {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.probe)
    this.reject?.(Error('RTC unavailable'))
    this.child?.stdin.end()
    const child = this.child
    if (child && child.exitCode === null) {
      const closing = Date.now()
      const timer = setTimeout(() => child.kill(), this.info.path === 'turn' ? 4000 : 2600).unref()
      child.once('exit', (code, signal) => {
        clearTimeout(timer)
        if (this.info.path === 'turn') trace('turn-helper-exit', { ...this.info,
          state: code === 0 && !signal ? 'closed' : 'failed', elapsedMs: Date.now() - closing })
      })
    }
    for (const ch of [this.control, this.frames]) {
      if (!ch) continue
      ch.readyState = 'closed'
      ch.dispatchEvent(new Event('close'))
    }
  }
}
