import http from 'node:http'
import https from 'node:https'
import WebSocket from 'ws'
import { check, Problem } from './messages.mjs'
import { uplink, useUplink } from './uplink.mjs'

const valid = value => typeof value === 'string' && /^[\w-]{22}$/.test(value)
const secret = value => typeof value === 'string' && /^[\w-]{43}$/.test(value)
const purpose = value => ['pair', 'chat', 'desktop', 'files'].includes(value)
const live = value => Number.isSafeInteger(value) && value > Date.now()
const invalid = '设备组响应无效'

// Select one transport explicitly. Only the isolated fixture accepts a
// custom CA or port. Installed brokers use the two fixed TLS origins.
export class GroupClient {
  #gateway
  #identity
  #address
  #tls
  #run

  constructor({ lab, production, port, ca, device, token, gateway }) {
    if (production === true) {
      check(lab === undefined && port === undefined && ca === undefined, '设备组服务配置无效')
      this.#tls = { rejectUnauthorized: true }
    } else {
      port ??= 17864
      check(lab === true && Number.isInteger(port) && port > 0 && port <= 65535 &&
        (ca === undefined ? port === 17864 : typeof ca === 'string' && ca.includes('BEGIN CERTIFICATE')),
        '仅支持本机设备组测试服务')
      this.#address = '127.0.0.1:' + port
      // Validate the certificate against the actual IP, not the virtual Host.
      if (ca) this.#tls = { ca, servername: '', rejectUnauthorized: true }
    }
    check(valid(device?.id) && device.pending === false && live(device.expiresAt) && secret(token), '设备未获批准或已过期', 403)
    check(typeof gateway?.refreshGroupPortal === 'function', '设备组缺少目标网关')
    this.#identity = { id: device.id, token, expiresAt: device.expiresAt }
    this.#gateway = gateway
  }

  async #call(run, path, data, status = 200) {
    check(run && this.#run === run && live(this.#identity.expiresAt), '设备组连接已关闭', 403)
    const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(4500)])
    const { token } = this.#identity
    let result
    try {
      const transport = this.#tls ? https : http
      const origin = this.#address ? (this.#tls ? 'https://' : 'http://') + this.#address : 'https://connect.example.invalid'
      const req = transport.request(origin + '/v2/' + path, {
        ...this.#tls, signal, agent: !this.#address && useUplink ? uplink : false, method: data ? 'POST' : 'GET',
        headers: { Host: 'connect.example.invalid', Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      })
      // An abort can still emit an error on the request after response
      // headers arrive. Keep this listener until the request is discarded.
      const res = await new Promise((resolve, reject) => {
        req.once('error', reject).once('response', resolve)
        req.end(data && JSON.stringify(data))
      })
      if (res.statusCode !== status && !(path === 'heartbeat' && res.statusCode === 200)) {
        res.destroy()
        if (res.statusCode === 401 && run === this.#run) this.stop()
        throw new Problem('设备组请求未获允许或目标不可用', res.statusCode >= 400 ? res.statusCode : 502)
      }
      const chunks = []
      let size = 0
      for await (const part of res) {
        size += part.length
        check(size <= 65536, invalid, 502)
        chunks.push(part)
      }
      if (res.statusCode !== 204) result = JSON.parse(Buffer.concat(chunks).toString())
    } catch (error) {
      if (error instanceof Problem) throw error
      throw new Problem('设备协调服务暂时不可用', 503)
    }
    check(run === this.#run && live(this.#identity.expiresAt), '设备组连接已变化', 403)
    return result
  }

  async start() {
    check(!this.#run, '设备组已启动', 409)
    const run = this.#run = { controller: new AbortController(), prompts: new WeakSet() }
    try {
      await this.refresh()
      check(run === this.#run, '设备组连接已变化', 403)
      run.timer = setInterval(() => {
        // Portal's 45-second lease expires independently during an outage.
        if (run === this.#run) void this.refresh().catch(() => {})
      }, 20000).unref()
    } catch (err) {
      if (run === this.#run) this.stop()
      throw err
    }
  }

  async reconnect() {
    this.stop()
    await this.start()
  }

  get started() { return !!this.#run }

  stop() {
    const run = this.#run
    if (!run) return
    this.#run = undefined
    clearInterval(run.timer)
    run.controller.abort()
    this.#gateway.refreshGroupPortal()
  }

  async devices() {
    const list = await this.#call(this.#run, 'devices')
    check(Array.isArray(list) && list.length <= 64 && list.every(d => valid(d?.id) &&
      typeof d.name === 'string' && typeof d.pending === 'boolean' && Number.isSafeInteger(d.expiresAt)), invalid, 502)
    return list
  }

  async refresh() {
    const run = this.#run
    check(run, '设备组连接已关闭', 403)
    if (run.refreshing) return run.refreshing
    run.refreshing = this.#renew(run)
    try { await run.refreshing } finally { run.refreshing = undefined }
  }

  async #renew(run) {
    try {
      const heartbeat = await this.#call(run, 'heartbeat', {}, 204)
      check(heartbeat === undefined || heartbeat?.turnAvailable === true, invalid, 502)
      const self = (await this.devices()).find(d => d.id === this.#identity.id)
      check(self && !self.pending && live(self.expiresAt), '设备未获批准或已过期', 403)
      if (!run.generation) {
        const result = await this.#call(run, 'hosts/start', {}, 201)
        check(valid(result?.generation), invalid, 502)
        run.generation = result.generation
      }
      check(run === this.#run, '设备组连接已变化', 403)
      run.until = Math.min(self.expiresAt, this.#identity.expiresAt, Date.now() + 45000)
      this.#gateway.refreshGroupPortal({ ...this.#identity, expiresAt: run.until }, run.generation,
        (options, endpoint) => {
          check(endpoint === 'wss://remote.example.invalid/v2/portal' && run === this.#run, invalid)
          const url = this.#address ? (this.#tls ? 'wss://' : 'ws://') + this.#address + '/v2/portal' : endpoint
          const ws = new WebSocket(url, {
            ...options, ...this.#tls, agent: !this.#address && useUplink ? uplink : false, followRedirects: false,
            headers: { ...options.headers, Host: 'remote.example.invalid' },
          })
          // A rejected generation cannot be repaired by refilling slots. Only
          // an explicit reconnect may displace another instance of this host.
          ws.once('unexpected-response', (_, res) => {
            res.destroy()
            ws.terminate()
            if ([401, 403].includes(res.statusCode) && run === this.#run) this.stop()
          })
          return ws
        })
    } catch (err) {
      if (run === this.#run && [401, 403].includes(err.status)) this.stop()
      throw err
    }
  }

  async request(target, kind) {
    check(valid(target) && target !== this.#identity.id && purpose(kind), '无效的目标或用途')
    const row = await this.#call(this.#run, 'sessions', { id: target, purpose: kind }, 201)
    check(valid(row?.id) && row.source === this.#identity.id && row.target === target &&
      row.purpose === kind && row.approved === false && live(row.expiresAt), invalid, 502)
    return Object.freeze(row)
  }

  // The desktop inbox is a projection of this host generation. Only the
  // original frozen row can be submitted to approve(), never a UI payload.
  async sessions() {
    const run = this.#run
    check(live(run?.until), '主机注册已过期', 403)
    const list = await this.#call(run, 'sessions/list', {})
    const self = this.#identity.id
    check(Array.isArray(list?.targets) && list.targets.length <= 64 &&
      list.targets.every(id => valid(id) && id !== self) &&
      Array.isArray(list.incoming) && Array.isArray(list.outgoing) &&
      list.incoming.length + list.outgoing.length <= 64, invalid, 502)
    const ids = new Set()
    const rows = (items, inbound) => Object.freeze(items.map(item => {
      const { id, target, source, purpose, approved, redeemed, expiresAt } = item ?? {}
      check(valid(id) && !ids.has(id) && valid(target) && valid(source) && target !== source &&
        (inbound ? target : source) === self && ['pair','desktop'].includes(purpose) &&
        typeof approved === 'boolean' && typeof redeemed === 'boolean' && (!redeemed || approved) &&
        Number.isSafeInteger(expiresAt), invalid, 502)
      ids.add(id)
      const row = Object.freeze({ id, target, source, purpose, approved, redeemed, expiresAt })
      if (inbound && !approved) run.prompts.add(row)
      return row
    }).filter(row => live(row.expiresAt)))
    return Object.freeze({ targets: Object.freeze(list.targets), incoming: rows(list.incoming, true), outgoing: rows(list.outgoing, false) })
  }

  async inbox() {
    const run = this.#run
    check(live(run?.until), '主机注册已过期', 403)
    const rows = await this.#call(run, 'sessions/inbox', {})
    check(Array.isArray(rows) && rows.length <= 64, invalid, 502)
    return rows.map(row => {
      check(valid(row?.id) && valid(row.source) && row.source !== this.#identity.id &&
        row.target === this.#identity.id && purpose(row.purpose) && row.approved === false, invalid, 502)
      run.prompts.add(row)
      return Object.freeze(row)
    }).filter(row => live(row.expiresAt))
  }

  // The local confirmation must reference the exact immutable inbox item
  // displayed in this host generation. Never approve from a browser payload.
  async approve(prompt) {
    const run = this.#run
    check(live(run?.until) && run.prompts.delete(prompt) && live(prompt.expiresAt), '请重新确认设备请求', 403)
    await this.#call(run, 'sessions/approve', {
      id: prompt.id, purpose: prompt.purpose, generation: run.generation,
    }, 204)
  }

  async handoff(id) {
    check(valid(id), '无效的会话')
    const reply = await this.#call(this.#run, 'sessions/handoff', { id }, 201)
    check(reply?.id === id && secret(reply.code) && live(reply.expiresAt), invalid, 502)
    return { id, code: reply.code }
  }

  async closeSession(id) {
    check(valid(id), '无效的会话')
    await this.#call(this.#run, 'sessions/close', { id }, 204)
  }
}
