import { useUplink, directoryRequest } from './uplink.mjs'
import { randomBytes } from 'node:crypto'
import { lifetime } from './devices.mjs'
import { iceLease } from './relay.mjs'
import { check, Problem } from './messages.mjs'
import { GroupClient } from './group-client.mjs'
import { GroupRoutes } from './group-routes.mjs'

const valid = s => typeof s === 'string' && /^[A-Za-z0-9_-]{22}$/.test(s)
const failed = () => new Problem('设备协调服务暂时不可用', 503)
const personal = d => d && !d.guest && !d.projects.length && !d.revoked
const authError = e => e?.status === 401

async function cloud(path, token, body = {}) {
  const options = {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3500),
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: JSON.stringify(body),
  }
  const response = await (useUplink ? directoryRequest(path, options)
    : fetch('https://connect.example.invalid/v1/' + path, options)).catch(() => { throw failed() })
  if (!response.ok) throw new Problem(response.status === 429 ? '请求频繁，请稍后再试' :
    response.status >= 500 ? '设备协调服务暂时不可用' : '邀请已失效、设备未批准或权限不足', response.status)
  if (response.status !== 204) return response.json()
}

// All directory tokens stay in the local broker. A binding is per local
// pairing ID and HTTPS origin. Directory approval never grants a business API.
export class Connect {
  #host
  #portal
  #phones = new Map()
  #list = []
  #seen = 0
  #refreshing
  #busy = false
  #timer
  #closed = false
  #locked = false
  #relayReady = false
  #leases = new WeakMap()
  #issuing = new WeakMap()
  #routeGateway
  #routeClient
  #routes

  constructor(store, devices, changed, drop, call = cloud, portal, { gateway, enableGroupRoutes } = {}) {
    this.#portal = portal
    if (enableGroupRoutes === true) this.#routeGateway = gateway
    Object.assign(this, { store, devices, changed, drop, call })
    try {
      const saved = store.load()
      if (saved) {
        this.#host = saved.host
        this.#phones = new Map(saved.phones)
        for (const id of this.#phones.keys()) if (!this.#device(id)) this.forget(id)
      }
    } catch { this.#locked = true }
    this.#timer = setInterval(() => this.#tick(), 15000).unref()
    if (this.#host) void this.#tick()
  }

  #device(id) { return [...this.devices()].find(d => d.id === id && personal(d)) }
  #save() {
    try { this.store.save(this.#host && { host: this.#host, phones: [...this.#phones] }) }
    catch { throw new Problem('无法保存设备组，请检查钥匙串和目录权限', 503) }
  }
  #reset() {
    this.#stopRoutes()
    this.#portal?.close()
    for (const id of this.#phones.keys()) this.drop(id)
    this.#phones.clear()
    this.#host = undefined
    this.#list = []
    this.#seen = 0
    this.#save()
  }
  #stopRoutes() {
    this.#routes?.close()
    this.#routeClient?.stop()
    this.#routes = this.#routeClient = undefined
  }
  async #startRoutes(h) {
    if (!this.#routeGateway || this.#routeClient || this.#closed || this.#locked || !this.#active(h)) return
    const client = this.#routeClient = new GroupClient({
      production: true, gateway: this.#routeGateway, device: h, token: h.token,
    })
    try {
      await client.start()
      if (this.#routeClient !== client || this.#closed || h !== this.#host) return client.stop()
      this.#routes = new GroupRoutes(client, { changed: this.changed })
      await this.#routes.refresh()
    } catch {
      // An unavailable v2 endpoint must not interrupt the original portal.
      // Retry failed startup only on the next authenticated directory sync.
      if (this.#routeClient === client && !this.#routes) this.#stopRoutes()
    }
  }
  forget(id) {
    const p = this.#phones.get(id)
    if (!p) return
    this.#phones.delete(id)
    this.drop(id)
    try { this.#save() } catch { this.#locked = true }
    void this.call('leave', p.token).catch(() => {})
  }
  #active(d) {
    return !!d && !d.pending && d.expiresAt > Date.now() && this.#seen > Date.now() - 45000
  }
  allowed(device) {
    return !this.#closed && !this.#locked && personal(device) &&
      this.#active(this.#host) && this.#active(this.#phones.get(device.id))
  }
  canRelay(device) {
    return this.#relayReady && this.allowed(device)
  }
  async issueRelay(device, purpose, managed = false) {
    check(this.canRelay(device), '中继不可用', 403)
    const p = this.#phones.get(device.id)
    const h = this.#host
    const pending = this.#issuing.get(device) ?? new Set()
    // Do not overwrite the single-use host half while the browser gathers.
    const previous = this.#leases.get(device)?.[purpose]
    check(!previous || previous.p !== p || previous.retryAt <= Date.now(), '中继协商中', 429)
    check(!pending.has(purpose), '请稍后重试', 429)
    this.#issuing.set(device, pending)
    pending.add(purpose)
    try {
      // Never rely on a cached directory snapshot for a new allocation.
      await this.call('heartbeat', p.token)
      const result = await this.call('relay', h.token, { id: p.id, purpose, peerToken: p.token })
      check(this.canRelay(device) && h === this.#host && p === this.#phones.get(device.id), '设备授权已变更', 403)
      const phone = iceLease(result.phone)
      const host = iceLease(result.host)
      // A TURN username may be shared across renewals. Bind cancellation
      // and consumption to a distinct broker-issued ID, never the username.
      if (managed) phone.leaseId = host.leaseId = randomBytes(24).toString('base64url')
      this.#leases.set(device, { ...this.#leases.get(device), [purpose]: { host, p, retryAt: Date.now()+8000, until: Date.now()+20000 } })
      return phone
    } finally { pending.delete(purpose) }
  }
  releaseRelay(device, purpose, leaseId) {
    const leases = this.#leases.get(device)
    if (!leaseId || leases?.[purpose]?.host.leaseId !== leaseId) return false
    delete leases[purpose]
    return true
  }
  takeRelay(device, purpose, leaseId) {
    const lease = this.#leases.get(device)?.[purpose]
    check(this.canRelay(device) && lease && lease.p === this.#phones.get(device.id) &&
      lease.host.leaseId === leaseId && lease.until > Date.now() && lease.host.expiresAt > Date.now()+5000,
      '请重新申请中继', 403)
    delete this.#leases.get(device)[purpose]
    return lease.host
  }
  status(device) {
    const h = this.#host
    if (!h) return { enabled: false, online: false, locked: this.#locked }
    const current = device ? this.#phones.get(device.id) : h
    const online = device ? this.allowed(device) : this.#active(h)
    const bindings = new Map([...this.#phones].map(([id, p]) => [p.id, id]))
    return { canLink: !!h.owner && !this.#closed && !this.#locked && this.#active(h) &&
        (!device || (personal(device) && !current)),
      enabled: !device || this.#active(h), hostId: h.id, online, turnAvailable: online && this.#relayReady,
      id: current?.id, name: current?.name, owner: current?.owner, pending: current?.pending,
      expiresAt: current?.expiresAt,
      ...(!device && online && this.#routes && { routes: this.#routes.status() }),
      devices: !online ? [] : this.#list.filter(d => !device || !d.pending).map(d => ({
        id: d.id, name: d.name, owner: d.owner, pending: d.pending,
        online: d.online, lastSeen: d.lastSeen, expiresAt: d.expiresAt,
        favorite: device ? !!current.favorites?.includes(d.id) : d.favorite,
        ...(!device && { localId: bindings.get(d.id) }),
      })) }
  }
  async #sync() {
    const h = this.#host
    if (!h || this.#closed) return
    let list
    try {
      this.#relayReady = (await this.call('heartbeat', h.token))?.turnAvailable === true
      list = await this.call('devices', h.token)
      if (!Array.isArray(list) || !list.some(d => d.id === h.id)) throw failed()
    } catch (e) {
      this.#relayReady = false
      if (authError(e) && (!h.pending || h.expiresAt <= Date.now())) this.#reset()
      throw e
    }
    if (h !== this.#host || this.#closed) return
    const self = list.find(d => d.id === h.id)
    let dirty = h.pending
    h.pending = false
    h.expiresAt = self.expiresAt
    this.#list = list
    this.#seen = Date.now()
    this.#portal?.refresh(self.owner && !self.pending ? h : undefined)
    for (const [id,p] of this.#phones) {
      const entry = list.find(d => d.id === p.id)
      // A non-owner Mac cannot see unapproved entries.
      if (!entry && p.pending && p.expiresAt > Date.now()) continue
      if (!entry || !this.#device(id)) {
        this.#phones.delete(id)
        this.drop(id)
        dirty = true
      } else if (p.pending && !entry.pending) {
        p.pending = false
        p.expiresAt = entry.expiresAt
        dirty = true
      }
    }
    if (dirty) this.#save()
    if (self.pending === false) void this.#startRoutes(h).catch(() => {})
  }
  async #tick() {
    if (this.#busy || this.#closed || !this.#host) return
    this.#busy = true
    this.#refreshing = this.#sync()
    try { await this.#refreshing } catch { /* keep HTTPS available during outages */ }
    finally {
      this.#refreshing = undefined
      this.#busy = false
      for (const id of this.#phones.keys()) if (!this.allowed(this.#device(id))) this.drop(id)
      if (!this.#closed) this.changed()
    }
  }
  touch(d) {
    const p = this.#phones.get(d.id)
    if (!p || !this.allowed(d) || Date.now() - (p.touched || 0) < 14000) return
    p.touched = Date.now()
    void this.call('heartbeat', p.token).catch(e => {
      if (authError(e) && this.#phones.get(d.id) === p) this.forget(d.id)
    })
  }
  async run(q, device) {
    const route = ['routeRequest','routeApprove','routeOpen','routeClose'].includes(q.operation)
    if (!device && (q.operation === 'link' || route) && this.#refreshing) await this.#refreshing.catch(() => {})
    check(!this.#closed && !this.#busy, '设备列表正在刷新，请稍后重试', 409)
    check(!this.#locked, '设备组已锁定，请解锁登录钥匙串后重启后台', 503)
    const h = this.#host
    const current = device ? this.#phones.get(device.id) : h
    const { operation, id, name, code, on } = q
    if (device) check(personal(device) && this.#device(device.id) === device &&
      ['join','leave','favorite'].includes(operation), '仅限本人已配对设备', 403)
    this.#busy = true
    try {
      if (route && !device) {
        check(this.#routes && this.#active(h), '设备组连接不可用', 403)
        return await this.#routes.run(q)
      } else if (operation === 'link' && !device) {
        const phone = this.#device(id)
        const eligible = () => !this.#closed && h?.owner && this.#active(h) &&
          phone && this.#device(id) === phone && phone.createdAt + lifetime * 1000 > Date.now()
        check(eligible(), '仅组主可批准有效的个人设备', 403)
        if (this.allowed(phone)) return
        check(!this.#phones.has(id), '请在设备组处理已有申请', 409)
        const name = phone.name + ' · ' + id.slice(0, 6)
        const { device: p, token } = await this.call('link', h.token, { name })
        check(valid(p?.id) && p.id !== h.id && /^[a-zA-Z0-9_-]{43}$/.test(token) &&
          p.owner === false && p.pending === false && Number.isSafeInteger(p.expiresAt) &&
          p.expiresAt > Date.now() && p.expiresAt <= h.expiresAt, '设备响应无效')
        try {
          check(eligible(), '配对已失效', 403)
          this.#phones.set(id, { id: p.id, token, name, owner: false, pending: false, expiresAt: p.expiresAt })
          this.#save()
        } catch (e) {
          this.#phones.delete(id)
          await this.call('revoke', h.token, { id: p.id }).catch(() => {})
          throw e
        }
        this.#list.push({ id: p.id, name, owner: false, pending: false, expiresAt: p.expiresAt,
          online: false, lastSeen: 0, favorite: false })
      } else if (operation === 'join') {
        check(!current && valid(code) && typeof name === 'string' && !!name.trim() && name.length <= 64, '请检查设备名称和邀请码')
        check(!device || this.#active(h), '请先在电脑加入设备组', 403)
        this.store.prepare()
        const result = await this.call('enroll', null, { name, code, ...(device && { id: h.id }) })
        const p = result.device
        check(valid(p?.id) && /^[A-Za-z0-9_-]{43}$/.test(result.token), '设备响应无效')
        const record = { id: p.id, token: result.token, name: p.name, owner: p.owner, pending: p.pending, expiresAt: p.expiresAt }
        if (this.#closed || (device && (this.#device(device.id) !== device || p.owner || !p.pending))) {
          if (!p.owner) void this.call('leave', record.token).catch(() => {})
          throw failed()
        }
        if (device) this.#phones.set(device.id, record)
        else this.#host = record
        try { this.#save() } catch (e) {
          if (device) this.#phones.delete(device.id)
          else this.#host = undefined
          await this.call('leave', record.token).catch(() => {})
          throw e
        }
        if (!record.pending || device) await this.#sync().catch(() => {})
      } else {
        check(current, '请先加入设备组', 403)
        if (operation === 'leave') {
          await this.call('leave', current.token).catch(e => { if (!authError(e)) throw e })
          if (device) {
            this.#phones.delete(device.id)
            this.drop(device.id)
            this.#save()
          } else this.#reset()
        } else if (operation === 'invite' && !device && h.owner) {
          const invite = await this.call('invite', h.token)
          check(valid(invite.code), '无效邀请')
          return invite.code
        } else if (operation === 'favorite' && valid(id) && typeof on === 'boolean') {
          await this.call('favorite', current.token, { id, on })
          if (device) {
            const favorites = new Set(current.favorites)
            if (on) favorites.add(id)
            else favorites.delete(id)
            current.favorites = [...favorites]
            this.#save()
          } else await this.#sync()
        } else if (!device && h.owner && ['approve','revoke'].includes(operation) && valid(id)) {
          await this.call(operation, h.token, { id })
          if (operation === 'revoke') {
            for (const [local,p] of this.#phones) if (p.id === id) {
              this.#phones.delete(local)
              this.drop(local)
              this.#save()
            }
          }
          await this.#sync()
        } else if (!device && operation === 'refresh') {
          // After a rejected generation, only a deliberate local refresh may
          // displace another copy of this host. Do not fight in a timer loop.
          if (this.#routeClient && !this.#routeClient.started) this.#stopRoutes()
          await this.#sync()
        }
        else throw new Problem('无效的设备操作', 403)
      }
    } finally {
      this.#busy = false
      if (!this.#closed) this.changed()
    }
  }
  close() { this.#closed = true; clearInterval(this.#timer); this.#stopRoutes(); this.#portal?.close() }
}
