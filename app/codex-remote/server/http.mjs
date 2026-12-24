import { pageThreads } from './thread-page.mjs'
import { createServer } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { createHash, randomInt, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { promisify } from 'node:util'
import { brotliCompress, constants, gzip } from 'node:zlib'
import { check, Problem } from './messages.mjs'
import { DesktopAccess } from './desktop.mjs'
import { DeviceStore, lifetime } from './devices.mjs'
import { Connect } from './connect.mjs'
import { Portal, portalURL } from './portal.mjs'
import { trace, tracing } from './diagnostics.mjs'
import { LanPeers } from './lan-peer.mjs'
import { serveChannel } from './lan-channel.mjs'
import { FileTransfers } from './file-transfers.mjs'
import { fileGrant, fileSummary } from './file-access.mjs'
import { GuestChats } from './guest-chats.mjs'
import { ReplyImages } from './reply-images.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')
// Preserve old FRP session keys. The new HTTPS origin uses a separate namespace.
const sessionKey = (token, target, binding) => digest(binding ? portalURL.origin + ':v2:' + binding + ':' + token :
  target === portalURL ? portalURL.origin + ':' + token : token)
const pairingBinding = req => {
  const binding = req.headers['x-dl-pairing']
  return typeof binding === 'string' && /^[\w-]{22}\.[\w-]{22}$/.test(binding) ? binding : undefined
}
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const guestPairingMs = 60 * 60 * 1000
const personalPairingMs = 7 * 24 * 60 * 60 * 1000
const pairingWindowMs = 60_000
const pairingFailureLimit = 10
function pairing(url, other, pairingLifetimeMs) {
  let code
  do { code = Array.from({ length: 12 }, () => alphabet[randomInt(alphabet.length)]).join('') }
  while (code === other?.code)
  return { code, expiresAt: Date.now() + pairingLifetimeMs, url: url.href + '#pair=' + code }
}
const json = (res, data, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

const compressGzip = promisify(gzip)
const compressBrotli = promisify(brotliCompress)
function encoding(res, allowBrotli = false) {
  const quality = new Map()
  for (const part of (res.req.headers['accept-encoding'] || '').split(',')) {
    const match = /^\s*(gzip|br|\*)\s*(?:;\s*q\s*=\s*([\d.]+))?\s*$/i.exec(part)
    if (match) quality.set(match[1].toLowerCase(), Number(match[2] ?? 1))
  }
  const weight = name => quality.get(name) ?? quality.get('*') ?? 0
  if (allowBrotli && weight('br') > 0 && weight('br') >= weight('gzip')) return 'br'
  if (weight('gzip') > 0) return 'gzip'
}

function sendBytes(res, data, type, codec) {
  if (res.destroyed) return
  res.setHeader('Vary', 'Accept-Encoding')
  if (codec) res.setHeader('Content-Encoding', codec)
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length })
  res.end(data)
}

// Only compress large, authorized reads. Pairing, errors, event streams and
// acknowledgements stay small and independent of compression work.
async function sendSnapshot(res, data, verify) {
  const raw = Buffer.from(JSON.stringify(data))
  const codec = raw.length >= 2048 ? encoding(res) : undefined
  const bytes = codec ? await compressGzip(raw, { level: constants.Z_BEST_SPEED }) : raw
  verify()
  sendBytes(res, bytes, 'application/json; charset=utf-8', codec)
}

async function body(req, limit) {
  check(req.headers['x-codex-remote'] === '1' && req.headers['content-type']?.split(';')[0] === 'application/json',
    '不接受此请求格式', 403)
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    check(size <= limit, '请求过大', 413)
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* invalid input */ }
  throw new Problem('请求格式不正确')
}

const types = {
  '.mjs': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png',
}
async function asset(dist, path, res, cache) {
  if (path === '/') path = '/index.html'
  if (path === '/desktop/') path = '/desktop/index.html'
  check(/^\/(desktop\/(index\.html|controls\.js|gestures\.js|tools\.(css|js)|pointer\.css|lan\.js|picker\.(css|js)|viewer\.(css|js))|index\.html|sw\.js|icon\.svg|manifest\.webmanifest|icon[-\d]*\.png|assets\/[\w.-]+\.(css|m?js|svg|png))$/.test(path), '未找到', 404)
  const versioned = /^\/assets\/[\w.-]+-[\w-]{8,}\.(m?js|css)$/.test(path)
  let entry = cache.get(path)
  if (!entry) {
    try { entry = { raw: readFileSync(join(dist, path)) } } catch { throw new Problem('未找到', 404) }
    if (versioned) cache.set(path, entry)
  }
  const codec = versioned && entry.raw.length >= 1024 ? encoding(res, true) : undefined
  if (codec) {
    entry[codec] ??= codec === 'br'
      ? compressBrotli(entry.raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 6 } })
      : compressGzip(entry.raw)
  }
  const bytes = codec ? await entry[codec] : entry.raw
  if (versioned) res.setHeader('Cache-Control', 'private, max-age=31536000, immutable')
  sendBytes(res, bytes, types[extname(path)], codec)
}

// Subscribe before the first read so a write during an RPC cannot get lost.
// Events are only hints. The deadline also covers missed file notifications
// and desktop writes not yet reflected in the history index.
function watchHistory(polls, res, device) {
  check(polls.size < 64 && [...polls].filter(p => p.device === device).length < 4, '连接数已达上限', 429)
  let signal = Promise.withResolvers()
  let burst, next = 0
  const wake = () => signal.resolve()
  const poll = {
    device,
    closed: false,
    expired: false,
    notify() {
      if (!burst) burst = setTimeout(wake, Math.max(0, next - performance.now())).unref()
    },
    async wait() {
      await signal.promise
      clearTimeout(burst)
      burst = undefined
      next = performance.now() + 100
      signal = Promise.withResolvers()
    },
    close() {
      poll.closed = true
      polls.delete(poll)
      res.off('close', poll.close)
      clearTimeout(burst)
      clearTimeout(deadline)
      wake()
    },
  }
  const deadline = setTimeout(() => { poll.expired = true; wake() }, 1200).unref()
  polls.add(poll)
  res.once('close', poll.close)
  return poll
}

// Pairing and revocation only exist on the parent's local control pipe.
// Plaintext session tokens are never returned to the desktop or stored on disk.
export class Gateway extends EventEmitter {
  #replyImages = new ReplyImages()
  #desktopGeneration = new WeakMap()
  #assets = new Map()
  #autoRenew = false
  #store
  #updates = new Map()
  #polls = new Set()
  devices = new Map()
  streams = new Map()
  #portal
  #scopedPortal
  #generation
  get portalOrigin() { return this.#portal?.origin }
  #pairingFailures = []
  #lastPairingAlert = -Infinity

  constructor(bridge, { dist, origin, tls, audit = () => {}, connectStore, portalEnabled = false, enableGroupRoutes = false, portalDial, deviceFile, guestModel, workbuddy, files = new FileTransfers() }) {
    super()
    this.bridge = bridge
    this.dist = dist
    this.files = files
    this.url = new URL(origin)
    this.route = tls ? 'lan' : this.url.protocol === 'https:' ? 'public' : 'preview'
    if (this.route === 'public') {
      this.peers = new LanPeers((device, channel, close) => {
        const key = [...this.devices].find(([, d]) => d === device)?.[0]
        if (!key || device.guest || device.revoked) return close()
        return serveChannel(channel, close, (req, res) =>
          this.#api(req, res, key, new URL(req.url, this.url), performance.now(), true)
            .catch(error => this.#failure(res, error)))
      })
    }
    this.audit = audit
    this.workbuddy = workbuddy
    workbuddy?.on('change', () => {
      this.#notify(undefined, true)
      this.emit('workbuddyActivity')
    })
    if (deviceFile !== undefined) {
      this.#store = new DeviceStore(deviceFile, this.url)
      this.devices = this.#store.load()
    }
    if (connectStore && this.peers) {
      if (portalEnabled === true) this.#portal = this.#newPortal(portalDial)
      this.connect = new Connect(connectStore, () => this.devices.values(), () => this.emit('state'), id => {
        const target = [...this.devices.values()].find(d => d.id === id)
        if (target) this.peers.revokePublic(target)
      }, undefined, this.#portal, { gateway: this, enableGroupRoutes })
    }
    if (guestModel) this.guests = new GuestChats(guestModel, deviceFile, owner => {
      this.#notify(owner)
      this.emit('guestActivity')
    })
    this.cookie = this.url.protocol === 'https:' ? '__Host-codex-remote' : 'local-codex-remote'
    this.attrs = '; Path=/; HttpOnly; SameSite=Strict' + (this.url.protocol === 'https:' ? '; Secure' : '')
    this.server = tls ? createSecureServer(tls) : createServer()
    this.desktop = new DesktopAccess(this.url, () => {
      this.#notify()
      this.emit('state')
    })
    this.server.on('upgrade', (req, socket, head) => {
      const device = this.devices.get(this.#deviceKey(req.headers))
      this.desktop.upgrade(req, socket, head, device)
    })
    this.server.requestTimeout = 30000
    this.server.headersTimeout = 10000
    this.server.on('request', (req, res) => {
      this.handle(req, res).catch(error => this.#failure(res, error))
    })
    bridge.on('change', () => this.#notify())
    this.expiry = setInterval(() => this.expire(), 2000).unref()
    this.ping = setInterval(() => {
      for (const res of this.streams.keys()) res.write(': alive\n\n')
    }, 10000).unref()
    // A desktop writer can take ownership or finish a queued turn entirely
    // between polls without sending any events on this transport.
    this.watching = setInterval(() => {
      if (![...this.streams.values()].some(d => !d.guest)) return
      try {
        const { threads, locked } = this.bridge.catalog()
        const active = threads.some(t =>
          !bridge.sessions.has(t.id) && ['active', 'waiting'].includes(t.status))
        const desktop = threads.filter(t => locked?.has(t.id) && !bridge.sessions.has(t.id))
          .map(t => t.id + ':' + t.updatedAt + ':' + t.status).join(',')
        if (active || this.wasActive || desktop !== (this.lastDesktop ?? '')) bridge.emit('change')
        this.lastDesktop = desktop
        this.wasActive = active
      } catch { /* state reads retry independently if the index is busy */ }
    }, 3000).unref()
  }

  // Send the leading change immediately, then coalesce token bursts per stream.
  // Never send a guest's activity to a different browser or to personal devices.
  #notify(guestId, workbuddyOnly = false) {
    for (const poll of this.#polls) {
      if (workbuddyOnly && !poll.device.workbuddy) continue
      if (poll.device.guest ? poll.device.id === guestId : guestId === undefined) poll.notify()
    }
    for (const [res, device] of this.streams) {
      if (workbuddyOnly && !device.workbuddy) continue
      if (device.guest ? device.id !== guestId : guestId !== undefined) continue
      const update = this.#updates.get(res) ?? {}
      if (update.timer || res.writableEnded) continue
      const flush = () => {
        update.timer = undefined
        if (res.writableEnded || res.destroyed) return
        update.next = performance.now() + 100
        res.write('data: {}\n\n')
      }
      this.#updates.set(res, update)
      const wait = (update.next ?? 0) - performance.now()
      if (wait > 0) update.timer = setTimeout(flush, wait).unref()
      else flush()
    }
  }

  #anytimeTicket
  #claim
  get anytimeClaim() {
    if (this.#claim?.until > Date.now()) return this.#claim.value
  }

  issueAnytime(ticket) {
    check(this.route === 'public' && typeof ticket === 'string' && /^[a-f0-9]{32}$/.test(ticket), '无效的远控配对请求')
    this.#autoRenew = false
    this.#claim = undefined
    this.#anytimeTicket = ticket
    this.pair = { ...pairing(this.url, this.guestPair, 120000), readOnly: false, projects: [], anytime: true }
    this.emit('state')
    return this.pair
  }

  // Only a local Mac process can match this ephemeral receipt and start control.
  #consumeAnytime(device) {
    if (!this.pair?.anytime || !this.#anytimeTicket) return false
    this.#claim = { until: Date.now() + 30000,
      value: { ticket: this.#anytimeTicket, id: device.id, createdAt: device.createdAt } }
    this.#anytimeTicket = undefined
    this.pair = undefined
    // Only a new owner-issued anytime QR authorizes this default. Never
    // replace a custom grant or re-enable files on ordinary reconnect.
    if (!device.files && !device.guest && !device.readOnly && !device.projects.length) {
      try {
        this.setFiles(device.id, { library: false, folders: [], upload: true })
      } catch {
        // An inaccessible Downloads directory must not break desktop pairing.
        this.audit('files-unavailable', device)
      }
    }
    return true
  }

  issue(readOnly, projects = [], autoRenew = false) {
    const known = this.bridge.catalog({ projectsOnly: true }).projects
    check(typeof readOnly === 'boolean' && Array.isArray(projects) &&
      projects.every(cwd => known.some(p => p.cwd === cwd)), '请重新选择已存在的项目')
    this.#claim = this.#anytimeTicket = undefined
    this.#autoRenew = autoRenew === true
    this.pair = { ...pairing(this.url, this.guestPair, personalPairingMs), readOnly, projects: [...new Set(projects)] }
    this.emit('state')
    return this.pair
  }

  issueGuest() {
    check(this.guests, '游客模式不可用', 503)
    this.guestPair = pairing(this.url, this.pair, guestPairingMs)
    this.emit('state')
    return this.guestPair
  }

  cancelGuestPair() {
    if (!this.guestPair) return
    this.guestPair = undefined
    this.emit('state')
  }

  cancelPair() {
    if (!this.pair && !this.#claim) return
    this.#claim = this.#anytimeTicket = undefined
    this.#autoRenew = false
    this.pair = undefined
    this.emit('state')
  }

  expire() {
    const now = Date.now()
    if (this.#claim && this.#claim.until <= now) {
      this.#claim = undefined
      this.emit('state')
    }
    if (this.guestPair && this.guestPair.expiresAt <= now) this.cancelGuestPair()
    if (this.pair && this.pair.expiresAt <= now) {
      if (this.#autoRenew) {
        // Do not silently broaden a restricted scope if a project disappeared.
        try { this.issue(this.pair.readOnly, this.pair.projects, true) }
        catch { this.cancelPair() }
      } else this.cancelPair()
    }
    const valid = new Map([...this.devices].filter(([, d]) => d.createdAt + lifetime * 1000 > now))
    // The local control panel caches the latest snapshot. Invalidate it even
    // when the recipient is offline and no other event would refresh the UI.
    let changed = false
    for (const device of valid.values()) {
      const offer = this.#drops.get(device)
      if (offer && !['received', 'revoked', 'expired'].includes(offer.status) && !this.#drop(device)) {
        offer.status = 'expired'
        changed = true
      }
    }
    if (changed) {
      this.emit('delivery')
      this.#notify()
    }
    if (valid.size !== this.devices.size) {
      this.#replaceDevices(valid)
      this.emit('state')
    }
  }

  // FRP can present a shared loopback address. Client-controlled forwarded
  // headers must not create fresh failure budgets or unbounded map entries.
  #checkPairingBudget(res) {
    const now = Date.now()
    const failures = this.#pairingFailures.filter(time => now - time < pairingWindowMs)
    this.#pairingFailures = failures
    if (failures.length < pairingFailureLimit) return
    res.setHeader('Retry-After', Math.ceil((failures[0] + pairingWindowMs - now) / 1000))
    throw new Problem('尝试过于频繁，请稍后再试', 429)
  }

  #pairingFailed() {
    const now = Date.now()
    this.#pairingFailures.push(now)
    if (this.#pairingFailures.length === pairingFailureLimit && now - this.#lastPairingAlert >= pairingWindowMs) {
      this.#lastPairingAlert = now
      this.audit('pair-throttled', {})
    }
  }

  redeem(data, res, key, target = this.url, binding) {
    this.#checkPairingBudget(res)
    const now = Date.now()
    const code = typeof data.code === 'string' ? data.code.replace(/[\s-]/g, '').toUpperCase() : ''
    const matches = grant => grant && grant.expiresAt > now && /^[A-Z0-9]{12}$/.test(code) &&
      timingSafeEqual(Buffer.from(grant.code), Buffer.from(code))
    const guest = !!matches(this.guestPair)
    if (!guest && !matches(this.pair)) {
      this.#pairingFailed()
      throw new Problem('配对码错误或已过期', 401)
    }
    const { readOnly, projects } = guest ? { readOnly: false, projects: [] } : this.pair
    if (binding) check(!guest && !readOnly && !projects.length && !this.pair.anytime, '请使用普通个人设备操作码', 403)
    const previous = this.devices.get(key)
    if (previous && now - previous.createdAt < lifetime * 1000) {
      // Never silently destroy a guest's conversation history by scanning
      // a personal QR. Only explicit sign-out may end a valid guest grant.
      check(!previous.guest || guest, '当前处于游客模式。请刷新网页，先退出游客模式再使用个人码。', 409)
      // Scanning again on an already authorized browser is idempotent.
      // A scope change rotates the cookie and invalidates the old token.
      if (!!previous.guest === guest && previous.readOnly === readOnly &&
          previous.projects.length === projects.length && projects.every(cwd => previous.projects.includes(cwd))) {
        if (!guest && this.#consumeAnytime(previous)) this.emit('state')
        return json(res, { ok: true, identity: previous.id })
      }
    }
    const token = randomBytes(32).toString('base64url')
    const device = { id: randomUUID(), name: ['iOS', 'Android'].includes(data.name) ? data.name : '浏览器',
      readOnly, projects: [...projects], createdAt: now, ...(guest ? { guest: true } : {}) }
    const next = new Map(this.devices)
    next.delete(key)
    next.set(sessionKey(token, target, binding), device)
    this.#replaceDevices(next)
    if (!guest) this.#consumeAnytime(device)
    res.setHeader('Set-Cookie', this.cookie + '=' + token + this.attrs + '; Max-Age=' + lifetime)
    this.audit('pair', device)
    this.emit('state')
    json(res, { ok: true, identity: device.id })
  }

  // Scope changes require local control or the owner's one-use grant above.
  // Keep the device object live so ongoing watches immediately lose access.
  setFiles(id, options) {
    const entry = [...this.devices].find(([, device]) => device.id === id)
    check(entry, '设备不可用', 404)
    const [key, device] = entry
    check(!device.guest && !device.projects.length, '仅支持未限制项目的个人设备', 403)
    const files = fileGrant(device, options)
    if (files?.upload) this.files.prepareInbox()
    this.#store?.save(new Map(this.devices).set(key, { ...device, files }))
    this.#drops.delete(device)
    this.files.revoke(device)
    if (files) device.files = files
    else delete device.files
    this.audit(files ? 'files-enable' : 'files-disable', device)
    this.#notify()
    this.emit('state')
  }

  #drops = new WeakMap()
  #seen = new WeakMap()

  phoneStatus(device) {
    const lastSeen = this.#seen.get(device)
    const offer = this.#drops.get(device)
    if (!offer) return { lastSeen }
    const { fileId, expires, item, sent } = offer
    const status = this.#drop(device) || ['received', 'revoked'].includes(offer.status) ? offer.status : 'expired'
    return { lastSeen, delivery: { fileId, expires, ref: item.ref, status, sent, size: item.size } }
  }

  cancelDrop({ id, reference }) {
    const device = [...this.devices.values()].find(d => d.id === id)
    const offer = device && this.#drop(device)
    check(offer && offer.item.ref === reference, '投递已失效', 409)
    offer.status = 'revoked'
    this.emit('delivery')
    this.#notify()
  }

  dropFile({ id, fileId, path }) {
    const device = [...this.devices.values()].find(d => d.id === id)
    check(device && !device.guest && !device.projects.length && !device.revoked &&
      Date.now() - device.createdAt < lifetime * 1000, '设备不可用', 403)
    this.#drops.set(device, { ...this.files.catalog.offer(path, fileId),
      fileId, status: 'waiting', sent: 0, expires: Date.now() + 600000, until: performance.now() + 600000 })
    this.emit('delivery')
    this.#notify()
  }

  #drop(device) {
    const offer = this.#drops.get(device)
    if (offer && !['revoked', 'received', 'expired'].includes(offer.status) && !device.guest && !device.projects.length && !device.revoked &&
        Date.now() < offer.expires && performance.now() < offer.until) return offer
  }

  setDesktop({ id, enabled, port, token, instance, minutes }) {
    const device = [...this.devices.values()].find(d => d.id === id)
    check(device && typeof enabled === 'boolean', '设备不可用', 404)
    this.desktop.set(device, enabled, port, token, instance, minutes)
    this.#desktopGeneration.set(device, Symbol())
    this.audit(enabled ? 'desktop-enable' : 'desktop-disable', device)
  }

  setWorkBuddy(id, enabled) {
    const entry = [...this.devices].find(([, d]) => d.id === id)
    check(this.workbuddy && typeof enabled === 'boolean' && entry, '设备不可用', 404)
    const [key, device] = entry
    check(!device.guest && !device.projects.length, '仅支持未限制项目的个人设备', 403)
    if (!!device.workbuddy === enabled) return
    this.#store?.save(new Map(this.devices).set(key, { ...device, workbuddy: enabled }))
    if (enabled) device.workbuddy = true
    else {
      delete device.workbuddy
      this.workbuddy.revoke(device)
    }
    this.audit(enabled ? 'workbuddy-enable' : 'workbuddy-disable', device)
    this.#notify()
    this.emit('state')
  }

  #replaceDevices(next) {
    // Commit a scope change, revocation or new grant in a single atomic write
    // before returning success or handing out the corresponding cookie.
    this.#store?.save(next)
    const previous = this.devices
    this.devices = next
    for (const [key, device] of previous) {
      if (next.has(key)) continue
      if (this.#claim?.value.id === device.id) this.#claim = undefined
      device.revoked = true
      this.connect?.forget(device.id)
      this.#drops.delete(device)
      this.desktop.revoke(device)
      this.peers?.revoke(device)
      this.files.revoke(device)
      if (device.workbuddy) this.workbuddy?.revoke(device)
      this.bridge.stopWatching?.(device)
      for (const poll of this.#polls) if (poll.device === device) poll.close()
      for (const [res, owner] of this.streams) if (owner.id === device.id) res.end()
      if (device.guest) this.guests?.forget(device.id)
      this.audit('revoke', device)
    }
  }

  clearDevices() {
    this.#replaceDevices(new Map())
    this.#claim = this.#anytimeTicket = undefined
    this.#autoRenew = false
    this.pair = undefined
    this.guestPair = undefined
    this.emit('state')
  }

  removeDevice(key) {
    const next = new Map(this.devices)
    next.delete(key)
    this.#replaceDevices(next)
  }

  revoke(id) {
    for (const [key, d] of this.devices) {
      if (d.id !== id) continue
      this.removeDevice(key)
      // A revoked device may have retained a screenshot of the shared code.
      if (d.guest) this.guestPair = undefined
      else {
        this.#claim = this.#anytimeTicket = undefined
        this.#autoRenew = false
        this.pair = undefined
      }
      this.emit('state')
      return
    }
  }

  #failure(res, error) {
    if (res.destroyed) return
    if (res.headersSent) return res.end()
    if (error instanceof Problem) return json(res, { error: error.message }, error.status)
    json(res, { error: 'Codex 未能完成请求，请刷新检查会话状态和本机连接。' }, 502)
  }

  #newPortal(open, generation) {
    return new Portal(
      (req, res) => {
        const binding = generation && pairingBinding(req)
        if (generation && !binding) return json(res, { error: '设备会话无效' }, 403)
        if (generation && req.url === '/api/rtc') {
          return this.#scopedRTC(req, res, binding).catch(error => this.#failure(res, error))
        }
        return this.handle(req, res, portalURL, binding).catch(error => this.#failure(res, error))
      },
      (req, socket, head) => {
        const binding = generation && pairingBinding(req)
        if (generation && !binding) return socket.destroy()
        const device = this.devices.get(this.#deviceKey(req.headers, portalURL, binding))
        this.desktop.upgrade(req, socket, head, device, portalURL)
      },
      () => this.emit('state'), open, generation,
    )
  }

  // Only the local coordinator adapter may supply a generation. This is
  // separate from the unscoped owner portal and never advertised as its URL.
  refreshGroupPortal(member, generation, open) {
    if (!this.peers || !generation || generation !== this.#generation) {
      this.#scopedPortal?.close()
      this.#scopedPortal = undefined
      this.#generation = undefined
      if (!this.peers || !generation) return
      this.#scopedPortal = this.#newPortal(open, generation)
      this.#generation = generation
    }
    this.#scopedPortal.refresh(member)
  }

  // A scoped offer keeps its authenticated HTTP response open as a lease.
  // Losing that stream (including host replacement or revocation) closes
  // the exact peer, leaving other tabs and targets alone.
  async #scopedRTC(req, res, binding) {
    const headers = req.headers
    const purpose = headers['x-dl-scope']
    const deadline = Number(headers['x-dl-deadline'])
    const key = this.#deviceKey(headers, portalURL, binding)
    const device = this.devices.get(key)
    const active = () => device && !device.guest && !device.revoked && this.devices.get(key) === device &&
      device.createdAt + lifetime * 1000 > Date.now() && deadline > Date.now() && !res.destroyed
    check(req.method === 'POST' && headers.origin === portalURL.origin && active() &&
      Number.isSafeInteger(deadline) && deadline <= Date.now() + 300000 &&
      headers['x-codex-identity'] === device.id && ['chat', 'files', 'desktop'].includes(purpose),
      '设备授权已变更', 403)
    const offer = await body(req, 2048)
    const desktop = purpose === 'desktop'
    const grant = desktop ? this.#desktopGeneration.get(device) : undefined
    check(active() && !offer.p2p && !offer.turn && offer.purpose === (desktop ? 'desktop' : undefined),
      '无效的直连协商参数', 403)
    const controller = new AbortController()
    const handler = desktop ? this.desktop.handler(device, false) : (_, channel, close) =>
      serveChannel(channel, close, async (inner, reply) => {
        const url = new URL(inner.url, portalURL)
        if (!active() || controller.signal.aborted) return close()
        if (purpose === 'files' && url.pathname === '/api/events') return reply.destroy()
        const allowed = purpose === 'files' ? ['files','file','upload']
          : ['state','quota','events','thread','image','send','respond','interrupt']
        if (url.pathname !== '/api/ping' && !allowed.some(name => url.pathname === '/api/' + name)) return close()
        await this.#api(inner, reply, key, url, performance.now(), true).catch(close)
      })
    const stop = () => controller.abort()
    res.once('close', stop)
    const timer = setTimeout(stop, Math.max(1, deadline - Date.now())).unref()
    let keepAlive
    const closed = () => {
      clearTimeout(timer)
      clearInterval(keepAlive)
      if (res.headersSent && !res.destroyed) res.end()
    }
    try {
      const answer = await this.peers.answer(device, offer, handler, false, undefined, undefined,
        grant, { signal: controller.signal, closed })
      check(active() && (!desktop || (this.desktop.allowed(device) && this.#desktopGeneration.get(device) === grant)), '设备授权已变更', 403)
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
      res.write(JSON.stringify(answer) + '\n')
      keepAlive = setInterval(() => {
        if (!active() || !res.write('\n')) stop()
      }, 15000).unref()
    } catch (error) {
      stop()
      closed()
      throw error
    }
  }

  #deviceKey(headers, target = this.url, binding) {
    const raw = headers.cookie?.split(/;\s*/).find(x => x.startsWith(this.cookie + '='))?.slice(this.cookie.length + 1)
    return raw && /^[A-Za-z0-9_-]{43}$/.test(raw) ? sessionKey(raw, target, binding) : undefined
  }

  async handle(req, res, target = this.url, binding) {
    const receivedAt = performance.now()
    const { method, headers } = req
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:; font-src 'self' blob:; connect-src 'self'; worker-src 'self'; frame-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    if (target.protocol === 'https:') res.setHeader('Strict-Transport-Security', 'max-age=86400')
    check(headers.host?.toLowerCase() === target.host && req.url.startsWith('/') && !req.url.startsWith('//'), '无效的主机', 403)
    check(!headers.origin || headers.origin === target.origin, '来源不匹配', 403)
    const url = new URL(req.url, target)
    const path = url.pathname
    if (path === '/desktop/' || path === '/desktop/index.html') {
      res.setHeader('X-Frame-Options', 'SAMEORIGIN')
      res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' wss://${target.host}; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`)
    }
    if (!path.startsWith('/api/')) {
      check(method === 'GET' || method === 'HEAD', '无效的方法', 405)
      return asset(this.dist, path, res, this.#assets)
    }
    check(!headers['sec-fetch-site'] || ['same-origin', 'none'].includes(headers['sec-fetch-site']), '无效来源', 403)
    if (method === 'POST') check(headers.origin === target.origin, '来源不匹配', 403)
    const key = this.#deviceKey(headers, target, binding)
    if (binding && method === 'GET' && path === '/api/desktop') {
      const device = this.devices.get(key)
      check(device && !device.guest && !device.revoked && !device.readOnly && !device.projects.length &&
        Date.now() < device.createdAt + lifetime * 1000, '请重新配对', 401)
      return json(res, { identity: device.id, desktop: this.desktop.allowed(device) })
    }
    if (method === 'POST' && path === '/api/pair') {
      this.#checkPairingBudget(res)
      let data
      try {
        data = await body(req, 2048)
      } catch (error) {
        if (error instanceof Problem) {
          this.#checkPairingBudget(res)
          this.#pairingFailed()
        }
        throw error
      }
      // Another request may have exhausted the budget while reading the body.
      return this.redeem(data, res, key, target, binding)
    }
    return this.#api(req, res, key, url, receivedAt, false, target === portalURL)
  }

  async #api(req, res, key, { pathname: path, searchParams }, receivedAt, direct, portal = false) {
    const { method, headers } = req
    const device = this.devices.get(key)
    const verify = () => check(device && this.devices.get(key) === device &&
      Date.now() - device.createdAt < lifetime * 1000, '请重新配对', 401)
    verify()
    check(headers['x-codex-identity'] === undefined || headers['x-codex-identity'] === device.id,
      '请重新配对', 401)
    if (!device.guest && !device.projects.length && Date.now() - (this.#seen.get(device) ?? 0) >= 15000) {
      this.#seen.set(device, Date.now())
      this.connect?.touch(device)
      this.emit('delivery')
    }
    if (method === 'POST' && path === '/api/drop/received') {
      check(direct || headers['x-codex-identity'] === device.id, '请重新配对', 401)
      const receipt = await body(req, 2048)
      verify()
      const offer = this.#drop(device)
      check(offer && receipt?.ref === offer.item.ref && offer.status === 'sent', '投递已失效', 409)
      offer.status = 'received'
      this.emit('delivery')
      this.#notify()
      return json(res, { ok: true })
    }
    if (path === '/api/connect' && ['GET', 'POST'].includes(method)) {
      check(!direct && !device.guest && !device.projects.length && headers['x-codex-identity'] === device.id, '仅限本人已配对设备', 403)
      if (method === 'POST') {
        check(this.connect, '请先更新电脑端后台', 503)
        const input = await body(req, 2048)
        verify()
        await this.connect.run(input, device)
        verify()
      }
      return json(res, this.connect?.status(device) ?? { enabled: false, online: false })
    }
    if (method === 'POST' && path === '/api/turn') {
      check(!direct && !device.guest && headers['x-codex-identity'] === device.id &&
        this.connect && this.peers, '中继不可用', 403)
      const { purpose = 'data', managed, releaseTurn } = await body(req, 512)
      verify()
      check(purpose === 'data' || purpose === 'desktop', '未授权', 403)
      const desktop = purpose === 'desktop'
      const info = { purpose: desktop ? 'desktop' : 'chat', path: 'turn' }
      if (releaseTurn !== undefined) {
        // A lost directory heartbeat must not prevent an authenticated
        // phone from closing only its own existing relay by lease ID.
        check(typeof releaseTurn === 'string' && /^[\w-]{32}$/.test(releaseTurn), '无效的中继请求')
        const pending = this.connect.releaseRelay(device, purpose, releaseTurn)
        const released = pending || this.peers.releaseRelay(device, desktop, releaseTurn)
        trace('turn-release', { ...info, state: pending ? 'checking' : released ? 'closed' : 'unavailable' })
        return json(res, { released })
      }
      check(this.connect.canRelay(device) && this.peers.available(), '中继不可用', 403)
      const permitted = () => {
        verify()
        check(!desktop || this.desktop.allowed(device), '未授权', 403)
      }
      permitted()
      let result
      try {
        check(!this.peers.relayBusy(device, desktop), '中继协商中', 429)
        result = await this.connect.issueRelay(device, purpose, managed === true)
        permitted()
      } catch (error) {
        if (error?.status === 429) trace('turn-backoff', { ...info, errorCode: 429 })
        if (result?.leaseId) this.connect.releaseRelay(device, purpose, result.leaseId)
        throw error
      }
      if (result.leaseId) {
        const cancel = () => this.connect.releaseRelay(device, purpose, result.leaseId)
        if (res.destroyed) return cancel()
        res.once('close', () => { if (!res.writableFinished) cancel() })
      }
      return json(res, result)
    }
    if (method === 'GET' && path === '/api/ping') {
      const available = !device.guest && this.peers?.available() === true
      const directAvailable = !direct && available
      return json(res, { route: direct ? 'lan' : this.route, directAvailable,
        ...(available && this.connect?.canRelay(device) && { turnAvailable: true }),
        ...(direct ? { p2pAvailable: available && !!this.connect?.allowed(device) } :
          available && this.connect?.allowed(device) && { p2pAvailable: true }) })
    }
    if (method === 'POST' && path === '/api/desktop') {
      check(direct || headers['x-codex-identity'] === device.id, '请重新配对', 401)
      const options = await body(req, 2048)
      verify()
      trace('viewer-invite', { portal, direct: options.direct === true && !!this.peers?.available(),
        p2p: !!this.connect?.allowed(device), turn: !!this.connect?.canRelay(device),
        rtc: options.rtc, viewer: options.chunks, secure: options.secure })
      return json(res, { token: this.desktop.invitation(device),
        ...(options.chunks === true && { chunks: true }),
        ...(this.connect?.canRelay(device) && this.peers?.available() && { turnAvailable: true }),
        ...(this.connect?.allowed(device) && this.peers?.available() && { p2pAvailable: true }),
        ...(options.direct === true && this.peers?.available() && { direct: true, warmWss: true, standbyTurn: true, activeEcho: true }) })
    }
    if (method === 'POST' && path === '/api/direct') {
      check(!direct && this.peers && !device.guest && headers['x-codex-identity'] === device.id, '无法建立直连', 403)
      check(this.peers.available(), '局域网直连暂不可用', 503)
      const offer = await body(req, 1024)
      verify()
      check(offer.purpose === undefined || offer.purpose === 'desktop', '无效的直连协商参数')
      const desktop = offer.purpose === 'desktop'
      const grant = desktop ? this.#desktopGeneration.get(device) : undefined
      if (offer.trickle4 !== undefined) {
        check(portal && this.connect?.allowed(device) && (!desktop || this.desktop.allowed(device)),
          '直连增量协商未授权', 403)
        check(Object.keys(offer).every(key => ['trickle4', 'purpose', 'mappings'].includes(key)),
          '无效的直连协商参数')
        return json(res, this.peers.trickle(device, offer, headers['x-dl-observed-ip'], grant))
      }
      if (offer.diagnostic === true) {
        if (tracing() && (!desktop || this.desktop.allowed(device))) {
          const { path, state, reason, ipv6Count, mapping, preserved, hostCount, mappedCount, remoteCount, requests, responses, elapsedMs, errorCode, gathering } = offer
          trace('phone-ice', { purpose: desktop ? 'desktop' : 'chat', path, state, reason, ipv6Count, mapping, preserved, hostCount,
            mappedCount, remoteCount, requests, responses, elapsedMs, errorCode, gathering })
        }
        return json(res, {})
      }
      const handler = desktop ? this.desktop.handler(device, offer.turn === true) : undefined
      const p2p = offer.p2p === true
      if (p2p) check(this.connect?.allowed(device), '请先批准设备', 403)
      check(offer.turn !== true || p2p, '中继未授权', 403)
      const lease = offer.turn === true ? this.connect.takeRelay(device, desktop ? 'desktop' : 'data', offer.leaseId) : undefined
      if (lease?.leaseId) {
        if (res.destroyed) return
        res.once('close', () => {
          if (!res.writableFinished) this.peers.releaseRelay(device, desktop, lease.leaseId)
        })
      }
      const answer = await this.peers.answer(device, offer, handler, p2p, lease,
        portal && p2p && !lease ? headers['x-dl-observed-ip'] : undefined, grant)
      if (p2p && !this.connect?.allowed(device)) {
        this.peers.revokePublic(device)
        throw new Problem('设备授权已变更', 403)
      }
      verify()
      if (desktop) check(this.desktop.allowed(device) && this.#desktopGeneration.get(device) === grant,
        '请先在 Mac 上允许本设备控制桌面', 403)
      return json(res, answer)
    }
    if (path === '/api/files' || path === '/api/file' || path === '/api/upload') {
      const pending = method === 'GET' && path === '/api/file' && this.#drop(device)
      const offer = pending && pending.item.ref === searchParams.get('ref') ? pending : undefined
      const grant = device.files
      const verifyFiles = () => {
        verify()
        check((direct || headers['x-codex-identity'] === device.id) && (offer ? this.#drop(device) === offer :
          grant && grant === device.files && fileSummary(device)), '此设备没有文件访问权限，请在 Mac 上授权', 403)
      }
      verifyFiles()
      if (method === 'GET' && path === '/api/files') {
        const { view, kind, query, folder, offset } = Object.fromEntries(searchParams)
        const page = await this.files.catalog.list(device, { view, kind, query, folder, offset: Number(offset ?? 0) })
        verifyFiles()
        return sendSnapshot(res, page, verifyFiles)
      }
      if (method === 'GET' && path === '/api/file') {
        const bytes = await this.files.read(offer?.scope ?? device, searchParams, verifyFiles)
        verifyFiles()
        const offset = Number(searchParams.get('offset'))
        if (offer && offset === offer.sent) {
          // Only contiguous chunks count. Duplicates and jumps cannot mark a file complete.
          offer.sent += bytes.length
          const complete = offer.sent === offer.item.size
          const announce = !offset || complete || performance.now() - offer.updated >= 1000
          offer.status = complete ? 'sent' : 'transferring'
          if (announce) {
            offer.updated = performance.now()
            this.emit('delivery')
          }
        }
        if (!offset) this.audit('file-read', device)
        res.setHeader('Content-Disposition', 'attachment')
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
        return sendBytes(res, bytes, 'application/octet-stream')
      }
      check(method === 'POST' && path === '/api/upload', '未找到', 404)
      check(grant.upload && !device.readOnly, '未授权上传', 403)
      const result = this.files.upload(device, direct && req.binaryUpload ? req.binaryUpload : await body(req, 704 * 1024), verifyFiles)
      if (result.done) this.audit('file-upload', device)
      return json(res, result)
    }
    const target = device.guest ? this.guests : this.bridge
    check(target, '游客模式不可用', 503)
    const wbAllowed = () => this.workbuddy && !device.guest && !device.projects.length && device.workbuddy === true
    const quotaAllowed = () => !device.guest && !device.readOnly && !device.projects.length && typeof this.bridge.quota === 'function'
    const resolveTarget = id => {
      if (typeof id !== 'string' || !id.startsWith('wb:')) return target
      check(wbAllowed(), '会话不存在或未授权', 404)
      return this.workbuddy
    }
    if (method === 'GET' && path === '/api/events') {
      check(this.streams.size < 64, '连接数已达上限', 429)
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
      res.write('retry: 4000\n\n')
      this.streams.set(res, device)
      res.once('close', () => {
        clearTimeout(this.#updates.get(res)?.timer)
        this.#updates.delete(res)
        this.streams.delete(res)
      })
      return
    }
    if (method === 'GET' && path === '/api/quota') {
      const verifyQuota = () => {
        verify()
        check(quotaAllowed(), '此设备无权查看额度', 403)
      }
      verifyQuota()
      const windows = await this.bridge.quota()
      verifyQuota()
      return sendSnapshot(res, { windows }, verifyQuota)
    }
    if (method === 'GET' && path === '/api/state') {
      const snapshot = await target.state(device, true)
      verify()
      const grant = device.files
      const verifyState = () => {
        verify()
        check(grant === device.files, '文件权限已变更，请刷新', 403)
      }
      const drop = this.#drop(device)?.item
      const state = { ...pageThreads(snapshot, searchParams), ...(quotaAllowed() && { canReadQuota: true }), transport: this.route,
        drop: drop && { ...drop, receipt: true }, desktop: this.desktop.allowed(device),
        desktopUntil: this.desktop.until(device), files: fileSummary(device) }
      if (!wbAllowed()) return sendSnapshot(res, { ...state, identity: device.id }, verifyState)
      return sendSnapshot(res, { ...state, workbuddy: pageThreads(this.workbuddy.state(device), searchParams), identity: device.id }, () => {
        verifyState()
        check(wbAllowed(), '权限已变更，请刷新', 403)
      })
    }
    if (method === 'GET' && path === '/api/image') {
      const { data, type } = await this.#replyImages.read(device, searchParams.get('ref'), id => {
        verify()
        return resolveTarget(id)
      })
      verify()
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
      return sendBytes(res, data, type)
    }
    if (method === 'GET' && path === '/api/thread') {
      const id = searchParams.get('id')
      const reader = resolveTarget(id)
      const verifyThread = () => { verify(); resolveTarget(id) }
      const cursor = searchParams.get('cursor')
      const after = cursor ? null : searchParams.get('after')
      const poll = after ? watchHistory(this.#polls, res, device) : undefined
      try {
        while (!res.destroyed) {
          const finalRead = poll?.expired
          verifyThread()
          if (poll?.closed) return
          const page = await reader.history(device, id, cursor)
          verifyThread()
          if (res.destroyed || poll?.closed) return
          if (cursor) return sendSnapshot(res, this.#replyImages.attach(device, page, cursor), verifyThread)
          // updatedAt alone misses in-progress text and changes to the queue.
          const revision = digest(JSON.stringify(page))
          if (revision !== after) return sendSnapshot(res, {
            ...this.#replyImages.attach(device, page, cursor), revision,
          }, verifyThread)
          if (finalRead) return json(res, { unchanged: true, revision })
          await poll.wait()
        }
        return
      } finally {
        poll?.close()
      }
    }
    check(method === 'POST' && ['/api/logout', '/api/send', '/api/interrupt', '/api/respond'].includes(path), '未找到', 404)
    const data = await body(req, device.guest ? 64 * 1024 : path === '/api/send' ? 12 * 1024 * 1024 : 256 * 1024)
    verify()
    if (path === '/api/logout') {
      this.removeDevice(key)
      this.emit('state')
      res.setHeader('Set-Cookie', this.cookie + '=' + this.attrs + '; Max-Age=0')
      return json(res, { ok: true })
    }
    const action = path.slice('/api/'.length)
    const writer = resolveTarget(data.threadId)
    const result = await writer.act(device, action, data)
    if (action === 'send') {
      // This interval is part of the phone's acknowledgement time. Use a
      // duration, never subtract clocks from two different devices.
      const serverMs = Math.round(performance.now() - receivedAt)
      const route = writer === this.workbuddy ? 'workbuddy' : device.guest ? 'guest' : result.queued ? 'queue' : 'direct'
      this.audit(action, device, { serverMs, route })
      return json(res, { ...result, serverMs })
    }
    this.audit(action, device)
    json(res, result)
  }

  close() {
    this.#scopedPortal?.close()
    this.connect?.close()
    this.desktop.close()
    this.peers?.close()
    this.files.close()
    for (const poll of this.#polls) poll.close()
    this.bridge.stopWatching?.()
    this.workbuddy?.close()
    this.guests?.close()
    clearInterval(this.expiry)
    clearInterval(this.ping)
    clearInterval(this.watching)
    for (const update of this.#updates.values()) clearTimeout(update.timer)
    this.#updates.clear()
    for (const res of this.streams.keys()) res.end()
    this.server.close()
    this.server.closeAllConnections()
  }
}
