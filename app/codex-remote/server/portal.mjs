import { uplink, useUplink } from './uplink.mjs'
import { createServer } from 'node:http'
import { Duplex } from 'node:stream'
import WebSocket from 'ws'

export const portalURL = new URL('https://remote.example.invalid')
const endpoint = 'wss://remote.example.invalid/v1/portal'
const scopedEndpoint = 'wss://remote.example.invalid/v2/portal'
const ready = Buffer.from('READY')
const dial = (options, url) => new WebSocket(url, useUplink ? { ...options, agent: uplink } : options)

// Each authenticated outbound connection carries a single HTTP exchange, possibly
// upgraded to the desktop WebSocket. There is no listener or forwarding target.
function exchange(ws, server) {
  const socket = new Duplex({
    read() { ws.resume() },
    write(data, _, done) {
      let offset = 0
      function next(error) {
        if (error || offset >= data.length) return done(error)
        const part = data.subarray(offset, offset += 32768)
        ws.send(part, { binary: true }, next)
      }
      next()
    },
    final(done) {
      ws.close()
      done()
    },
    destroy(error, done) {
      if (ws.readyState === WebSocket.OPEN) ws.terminate()
      done(error)
    },
  })
  socket.on('error', () => {})
  ws.once('close', () => socket.destroy())
  server.emit('connection', socket)
  return socket
}

export class Portal {
  #server = createServer()
  #slots = new Set()
  #token
  #generation
  #until = 0
  #expiry
  #retry
  #delay = 1000
  #online = false
  #changed
  #dial
  constructor(request, upgrade, changed, open = dial, generation) {
    if (generation !== undefined && (typeof generation !== 'string' || !/^[\w-]{22}$/.test(generation))) {
      throw new Error('Invalid portal generation')
    }
    this.#generation = generation
    this.#changed = changed
    this.#dial = open
    const used = new WeakSet()
    const accept = req => {
      if (used.has(req.socket)) return false
      used.add(req.socket)
      return Date.now() < this.#until && req.headers.host === portalURL.host &&
        (!req.headers.origin || req.headers.origin === portalURL.origin)
    }
    this.#server.on('request', (req, res) => {
      res.shouldKeepAlive = false
      res.setHeader('Connection', 'close')
      if (!accept(req) || !['GET', 'POST'].includes(req.method) ||
          !/^\/api\/[a-zA-Z0-9_/-]+(?:\?|$)/.test(req.url)) return res.writeHead(403).end()
      request(req, res)
    })
    this.#server.on('upgrade', (req, socket, head) => {
      if (!accept(req) || req.url !== '/desktop/ws' || req.method !== 'GET' ||
          req.headers.origin !== portalURL.origin) return socket.destroy()
      upgrade(req, socket, head)
    })
  }

  get origin() {
    return !this.#generation && this.#online && this.#until > Date.now() ? portalURL.origin : undefined
  }
  #publish() {
    const online = [...this.#slots].some(slot => slot.ready)
    if (online === this.#online) return
    this.#online = online
    this.#changed()
  }

  // A successful directory refresh renews the host lease. Missing heartbeats,
  // group expiry, logout and revocation tear down even long-lived streams.
  refresh(owner) {
    if (!owner || (!owner.owner && !this.#generation) || owner.pending || !Number.isSafeInteger(owner.expiresAt) ||
        owner.expiresAt <= Date.now() || !/^[\w-]{43}$/.test(owner.token)) return this.close()
    if (this.#token !== owner.token) this.close()
    this.#token = owner.token
    this.#until = Math.min(owner.expiresAt, Date.now() + 45000)
    clearTimeout(this.#expiry)
    this.#expiry = setTimeout(() => this.close(), Math.max(1, this.#until - Date.now())).unref()
    this.#fill()
  }

  #fill() {
    if (this.#retry || !this.#token || Date.now() >= this.#until) return
    let idle = [...this.#slots].filter(slot => !slot.socket).length
    while (idle++ < 6 && this.#slots.size < 16) {
      let ws
      try {
        ws = this.#dial({
          headers: { Authorization: 'Bearer ' + this.#token,
            ...(this.#generation && { 'X-DL-Generation': this.#generation }) },
          handshakeTimeout: 9000, followRedirects: false, rejectUnauthorized: true,
          maxPayload: 1024 * 1024, perMessageDeflate: false,
        }, this.#generation ? scopedEndpoint : endpoint)
      } catch { return this.#backoff() }
      const slot = { ws }
      this.#slots.add(slot)
      const watchdog = setTimeout(() => ws.terminate(), 12000).unref()
      let life
      const ping = () => {
        clearTimeout(watchdog)
        life ??= setTimeout(() => ws.terminate(), 50000).unref()
        life.refresh()
      }
      ws.on('error', () => ws.terminate())
      ws.on('ping', () => { if (slot.ready) ping() })
      ws.on('close', () => {
        clearTimeout(watchdog)
        clearTimeout(life)
        if (!this.#slots.delete(slot)) return
        this.#publish()
        if (slot.socket) this.#fill()
        else this.#backoff()
      })
      ws.on('message', (bytes, binary) => {
        if (!binary || !this.#slots.has(slot) || Date.now() >= this.#until) return ws.terminate()
        if (!slot.ready) {
          if (!bytes.equals(ready)) return ws.terminate()
          slot.ready = true
          ping()
          this.#delay = 1000
          return this.#publish()
        }
        if (!slot.socket) {
          slot.socket = exchange(ws, this.#server)
          this.#fill()
        }
        if (!slot.socket.push(bytes)) ws.pause()
      })
    }
  }
  #backoff() {
    if (this.#retry || !this.#token) return
    this.#retry = setTimeout(() => {
      this.#retry = undefined
      this.#fill()
    }, this.#delay + Math.random() * 500).unref()
    this.#delay = Math.min(30000, this.#delay * 2)
  }
  close() {
    clearTimeout(this.#expiry)
    clearTimeout(this.#retry)
    this.#retry = undefined
    this.#token = undefined
    this.#until = 0
    for (const { ws, socket } of this.#slots) {
      socket?.destroy()
      ws.terminate()
    }
    this.#slots.clear()
    this.#publish()
  }
}
