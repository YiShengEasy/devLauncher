import { createServer } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { createHash, randomInt, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { promisify } from 'node:util'
import { brotliCompress, constants, gzip } from 'node:zlib'
import { check, Problem } from './messages.mjs'
import { DeviceStore, lifetime } from './devices.mjs'
import { LanPeers } from './lan-peer.mjs'
import { serveChannel } from './lan-channel.mjs'
import { FileTransfers } from './file-transfers.mjs'
import { fileGrant, fileSummary } from './file-access.mjs'
import { GuestChats } from './guest-chats.mjs'
import { ReplyImages } from './reply-images.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const pairingLifetimeMs = 60 * 60 * 1000
function pairing(url, other) {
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
  check(/^\/(index\.html|sw\.js|icon\.svg|manifest\.webmanifest|icon[-\d]*\.png|assets\/[\w.-]+\.(css|m?js|svg|png))$/.test(path), '未找到', 404)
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
  #assets = new Map()
  #autoRenew = false
  #store
  #updates = new Map()
  #polls = new Set()
  devices = new Map()
  streams = new Map()
  failures = []

  constructor(bridge, { dist, origin, tls, audit = () => {}, deviceFile, guestModel, workbuddy, files = new FileTransfers() }) {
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
    if (guestModel) this.guests = new GuestChats(guestModel, deviceFile, owner => {
      this.#notify(owner)
      this.emit('guestActivity')
    })
    this.cookie = this.url.protocol === 'https:' ? '__Host-codex-remote' : 'local-codex-remote'
    this.attrs = '; Path=/; HttpOnly; SameSite=Strict' + (this.url.protocol === 'https:' ? '; Secure' : '')
    this.server = tls ? createSecureServer(tls) : createServer()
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

  issue(readOnly, projects = [], autoRenew = false) {
    const known = this.bridge.catalog({ projectsOnly: true }).projects
    check(typeof readOnly === 'boolean' && Array.isArray(projects) &&
      projects.every(cwd => known.some(p => p.cwd === cwd)), '请重新选择已存在的项目')
    this.#autoRenew = autoRenew === true
    this.pair = { ...pairing(this.url, this.guestPair), readOnly, projects: [...new Set(projects)] }
    this.failures = []
    this.emit('state')
    return this.pair
  }

  issueGuest() {
    check(this.guests, '游客模式不可用', 503)
    this.guestPair = pairing(this.url, this.pair)
    this.emit('state')
    return this.guestPair
  }

  cancelGuestPair() {
    if (!this.guestPair) return
    this.guestPair = undefined
    this.emit('state')
  }

  cancelPair() {
    if (!this.pair) return
    this.#autoRenew = false
    this.pair = undefined
    this.emit('state')
  }

  expire() {
    const now = Date.now()
    if (this.guestPair && this.guestPair.expiresAt <= now) this.cancelGuestPair()
    if (this.pair && this.pair.expiresAt <= now) {
      if (this.#autoRenew) {
        // Do not silently broaden a restricted scope if a project disappeared.
        try { this.issue(this.pair.readOnly, this.pair.projects, true) }
        catch { this.cancelPair() }
      } else this.cancelPair()
    }
    const valid = new Map([...this.devices].filter(([, d]) => d.createdAt + lifetime * 1000 > now))
    if (valid.size !== this.devices.size) {
      this.#replaceDevices(valid)
      this.emit('state')
    }
  }

  redeem(data, res, key) {
    const now = Date.now()
    this.failures = this.failures.filter(time => now - time < 60000)
    check(this.failures.length < 10, '尝试过于频繁，请稍后再试', 429)
    const code = String(data.code || '').replace(/[\s-]/g, '').toUpperCase()
    const matches = grant => grant && grant.expiresAt > now && /^[A-Z0-9]{12}$/.test(code) &&
      timingSafeEqual(Buffer.from(grant.code), Buffer.from(code))
    const guest = !!matches(this.guestPair)
    if (!guest && !matches(this.pair)) {
      this.failures.push(now)
      throw new Problem('配对码错误或已过期', 401)
    }
    const { readOnly, projects } = guest ? { readOnly: false, projects: [] } : this.pair
    const previous = this.devices.get(key)
    if (previous && now - previous.createdAt < lifetime * 1000) {
      // Never silently destroy a guest's conversation history by scanning
      // a personal QR. Only explicit sign-out may end a valid guest grant.
      check(!previous.guest || guest, '当前处于游客模式。请刷新网页，先退出游客模式再使用个人码。', 409)
      // Scanning again on an already authorized browser is idempotent.
      // A scope change rotates the cookie and invalidates the old token.
      if (!!previous.guest === guest && previous.readOnly === readOnly &&
          previous.projects.length === projects.length && projects.every(cwd => previous.projects.includes(cwd))) {
        return json(res, { ok: true, identity: previous.id })
      }
    }
    const token = randomBytes(32).toString('base64url')
    const device = { id: randomUUID(), name: ['iOS', 'Android'].includes(data.name) ? data.name : '浏览器',
      readOnly, projects: [...projects], createdAt: now, ...(guest ? { guest: true } : {}) }
    const next = new Map(this.devices)
    next.delete(key)
    next.set(digest(token), device)
    this.#replaceDevices(next)
    res.setHeader('Set-Cookie', this.cookie + '=' + token + this.attrs + '; Max-Age=' + lifetime)
    this.audit('pair', device)
    this.emit('state')
    json(res, { ok: true, identity: device.id })
  }

  // Only the owner's local control pipe can add this separate permission.
  // Keep the device object live so ongoing watches immediately lose access.
  setFiles(id, options) {
    const entry = [...this.devices].find(([, device]) => device.id === id)
    check(entry, '设备不可用', 404)
    const [key, device] = entry
    check(!device.guest && !device.projects.length, '仅支持未限制项目的个人设备', 403)
    const files = fileGrant(device, options)
    if (files?.upload) this.files.prepareInbox()
    this.#store?.save(new Map(this.devices).set(key, { ...device, files }))
    this.files.revoke(device)
    if (files) device.files = files
    else delete device.files
    this.audit(files ? 'files-enable' : 'files-disable', device)
    this.#notify()
    this.emit('state')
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
      device.revoked = true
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

  async handle(req, res) {
    const receivedAt = performance.now()
    const { method, headers } = req
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:; font-src 'self' blob:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    if (this.url.protocol === 'https:') res.setHeader('Strict-Transport-Security', 'max-age=86400')
    check(headers.host?.toLowerCase() === this.url.host && req.url.startsWith('/') && !req.url.startsWith('//'), '无效的主机', 403)
    check(!headers.origin || headers.origin === this.url.origin, '来源不匹配', 403)
    const url = new URL(req.url, this.url)
    const path = url.pathname
    if (!path.startsWith('/api/')) {
      check(method === 'GET' || method === 'HEAD', '无效的方法', 405)
      return asset(this.dist, path, res, this.#assets)
    }
    check(!headers['sec-fetch-site'] || ['same-origin', 'none'].includes(headers['sec-fetch-site']), '无效来源', 403)
    if (method === 'POST') check(headers.origin === this.url.origin, '来源不匹配', 403)
    const raw = headers.cookie?.split(/;\s*/).find(x => x.startsWith(this.cookie + '='))?.slice(this.cookie.length + 1)
    const key = raw && /^[A-Za-z0-9_-]{43}$/.test(raw) ? digest(raw) : undefined
    if (method === 'POST' && path === '/api/pair') return this.redeem(await body(req, 2048), res, key)
    return this.#api(req, res, key, url, receivedAt, false)
  }

  async #api(req, res, key, { pathname: path, searchParams }, receivedAt, direct) {
    const { method, headers } = req
    const device = this.devices.get(key)
    const verify = () => check(device && this.devices.get(key) === device &&
      Date.now() - device.createdAt < lifetime * 1000, '请重新配对', 401)
    verify()
    check(headers['x-codex-identity'] === undefined || headers['x-codex-identity'] === device.id,
      '请重新配对', 401)
    if (method === 'GET' && path === '/api/ping') {
      const directAvailable = !direct && !device.guest && this.peers?.available() === true
      return json(res, { route: direct ? 'lan' : this.route, directAvailable })
    }
    if (method === 'POST' && path === '/api/direct') {
      check(!direct && this.peers && !device.guest && headers['x-codex-identity'] === device.id, '无法建立直连', 403)
      check(this.peers.available(), '局域网直连暂不可用', 503)
      const offer = await body(req, 1024)
      verify()
      const answer = await this.peers.answer(device, offer)
      verify()
      return json(res, answer)
    }
    if (path === '/api/files' || path === '/api/file' || path === '/api/upload') {
      const grant = device.files
      const verifyFiles = () => {
        verify()
        check((direct || headers['x-codex-identity'] === device.id) && grant && grant === device.files &&
          fileSummary(device), '此设备没有文件访问权限，请在 Mac 上授权', 403)
      }
      verifyFiles()
      if (method === 'GET' && path === '/api/files') {
        const { view, kind, query, folder, offset } = Object.fromEntries(searchParams)
        const page = await this.files.catalog.list(device, { view, kind, query, folder, offset: Number(offset ?? 0) })
        verifyFiles()
        return sendSnapshot(res, page, verifyFiles)
      }
      if (method === 'GET' && path === '/api/file') {
        const bytes = await this.files.read(device, searchParams, verifyFiles)
        verifyFiles()
        if (!Number(searchParams.get('offset'))) this.audit('file-read', device)
        res.setHeader('Content-Disposition', 'attachment')
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
        return sendBytes(res, bytes, 'application/octet-stream')
      }
      check(method === 'POST' && path === '/api/upload', '未找到', 404)
      check(grant.upload && !device.readOnly, '未授权上传', 403)
      const result = this.files.upload(device, await body(req, 704 * 1024), verifyFiles)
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
      const state = { ...snapshot, ...(quotaAllowed() && { canReadQuota: true }), transport: this.route,
        files: fileSummary(device) }
      if (!wbAllowed()) return sendSnapshot(res, { ...state, identity: device.id }, verifyState)
      return sendSnapshot(res, { ...state, workbuddy: this.workbuddy.state(device), identity: device.id }, () => {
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
