import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { hostname } from 'node:os'
import { statSync } from 'node:fs'
import { codexHome } from './protocol.mjs'
import { readCatalog, watchRollout } from './catalog.mjs'
import { answer, check, makePrompt, present, Problem, userInput } from './messages.mjs'

const busy = t => t.status === 'active' || t.status === 'waiting'
const allowed = (device, cwd) => !device.projects.length || device.projects.includes(cwd)
const conflict = '任务状态已变化，请刷新后重试'
const missing = '会话不存在或未授权'

// Keep account identifiers, billing details and other model pools off the phone.
function codexWindows(response) {
  const pool = response?.rateLimitsByLimitId?.codex ?? response?.rateLimits
  if (!pool || (pool.limitId && pool.limitId !== 'codex')) return []
  return [pool.primary, pool.secondary].flatMap(window => {
    const { usedPercent, windowDurationMins: minutes, resetsAt } = window ?? {}
    if (!Number.isFinite(usedPercent) || usedPercent < 0 ||
        !Number.isSafeInteger(minutes) || minutes <= 0) return []
    const resetAt = Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt < 8640000000000
      ? resetsAt * 1000 : undefined
    if (resetAt && resetAt <= Date.now()) return []
    return [{ minutes, remaining: Math.max(0, 100 - Math.round(usedPercent)), resetAt }]
  })
}

// All browser operations go through a scoped projection. The RPC transport,
// request IDs, capabilities and local paths are never supplied by a client.
export class Bridge extends EventEmitter {
  #watching = new Map()
  #quota
  sessions = new Map()
  writers = new Set()
  // Short-lived display metadata while the disk index catches up. Keeping a
  // new conversation visible must not require holding its writer open.
  recent = new Map()
  pending = new Map()
  changing = new Set()
  models = []

  constructor(rpc, catalog = options => readCatalog(codexHome, options)) {
    super()
    this.rpc = rpc
    this.catalog = catalog
    this.listen(rpc)
    rpc.once('close', () => {
      this.stopWatching()
      for (const writer of this.writers) writer.close()
    })
  }

  // An independent desktop writer sends no turn events to our stdio client.
  // File changes are hints only. Browsers still reauthorize and fetch via RPC.
  #watchDesktop(thread, device) {
    const id = thread.id
    if (device.revoked || this.rpc.closed || this.sessions.has(id)) return
    let entry = this.#watching.get(id)
    if (!entry) {
      const watcher = watchRollout(thread)
      if (!watcher) return
      if (this.#watching.size >= 32) this.#watching.values().next().value.close()
      entry = { devices: new Set(), close: () => {
        if (this.#watching.get(id) !== entry) return
        this.#watching.delete(id)
        clearTimeout(entry.expire)
        clearTimeout(entry.flush)
        watcher.close()
      } }
      watcher.once('error', entry.close)
      watcher.once('close', entry.close)
      watcher.on('change', event => {
        if (event === 'rename') return entry.close()
        if (entry.flush || this.#watching.get(id) !== entry) return
        // Allow the desktop's SQLite projection to catch up with the append.
        entry.flush = setTimeout(() => {
          entry.flush = undefined
          this.emit('change')
        }, 80).unref()
      })
    }
    this.#watching.delete(id)
    this.#watching.set(id, entry)
    entry.devices.add(device)
    clearTimeout(entry.expire)
    entry.expire = setTimeout(entry.close, 45000).unref()
  }

  stopWatching(device) {
    for (const entry of this.#watching.values()) {
      if (!device || (entry.devices.delete(device) && !entry.devices.size)) entry.close()
    }
  }

  listen(rpc) {
    rpc.on('notification', msg => {
      const session = this.sessions.get(msg.params?.threadId)
      if (!rpc.closed && (!session || session.rpc === rpc)) this.onEvent(msg)
    })
    rpc.on('request', msg => {
      const session = this.sessions.get(msg.params.threadId)
      if (rpc.closed || rpc.finishing || (session && session.rpc !== rpc)) return
      const prompt = makePrompt(msg, session?.items.get(msg.params.itemId))
      if (!prompt) {
        // A shared desktop may handle its own dynamic tools. Never fabricate an approval.
        if (rpc.mode === 'local') rpc.write({ id: msg.id, error: { code: -32601, message: 'Unsupported remote request' } })
        return
      }
      this.pending.set(prompt.prompt.id, { ...prompt, rpc })
      this.emit('change')
    })
  }

  // A stdio server retains the writer even after a successful unsubscribe.
  // Keep browsing on the long-lived reader and isolate each writing process
  // so finishing one turn cannot interrupt a different phone task.
  async open(method, params, thread) {
    const rpc = this.rpc.createWriter?.() ?? this.rpc
    try {
      if (rpc !== this.rpc) {
        this.writers.add(rpc)
        this.listen(rpc)
        rpc.once('close', () => {
          this.writers.delete(rpc)
          for (const [id, s] of this.sessions) {
            if (s.rpc === rpc) this.onEvent({ method: 'thread/closed', params: { threadId: id } })
          }
          for (const [key, q] of this.pending) if (q.rpc === rpc) this.pending.delete(key)
          this.emit('change')
        })
        await rpc.initialize()
      }
      const result = await rpc.call(method, params)
      check(!rpc.closed && result.thread.id && (!thread || result.thread.id === thread.id), conflict, 409)
      const session = { rpc, items: new Map(), model: result.model, effort: result.reasoningEffort,
        direct: result.thread.canAcceptDirectInput === true,
        status: result.thread.status.type !== 'active' ? 'idle' : result.thread.status.activeFlags?.length ? 'waiting' : 'active',
        updatedAt: thread?.updatedAt ?? Date.now() }
      this.#watching.get(result.thread.id)?.close()
      this.sessions.set(result.thread.id, session)
      return { session, meta: result.thread }
    } catch (error) {
      if (rpc !== this.rpc) rpc.close()
      throw error
    }
  }

  async init() {
    const { data } = await this.rpc.call('model/list', { limit: 100 }, 10000).catch(() => ({ data: [] }))
    this.models = data.filter(m => !m.hidden).map(m => ({
      id: m.model || m.id, name: m.displayName || m.id,
      efforts: m.supportedReasoningEfforts.map(e => e.reasoningEffort),
    }))
    return this
  }

  // A separate read keeps slow or unsupported account RPCs off the chat path.
  async quota() {
    if (!this.#quota || Date.now() >= this.#quota.until) {
      const request = this.rpc.call('account/rateLimits/read', {}, 8000)
        .then(codexWindows).catch(() => [])
      this.#quota = { request, until: Date.now() + 15000 }
    }
    const cached = this.#quota
    const windows = await cached.request
    if (cached !== this.#quota) return []
    return windows.filter(w => !w.resetAt || w.resetAt > Date.now())
  }

  onEvent({ method, params: p }) {
    if (method === 'account/rateLimits/updated' && this.#quota) this.#quota.until = 0
    if (method === 'account/updated') {
      this.#quota = undefined
      return
    }
    const id = p?.threadId
    if (!id) return
    if (method === 'thread/queue/changed') return this.emit('change')
    const closed = method === 'thread/closed' || method === 'thread/archived' ||
      (method === 'thread/status/changed' && p.status.type === 'notLoaded')
    if (method === 'thread/archived') this.recent.delete(id)
    if (method === 'serverRequest/resolved' || method === 'turn/completed' || closed) {
      for (const [key, q] of this.pending) {
        if (q.prompt.threadId !== id) continue
        if (method === 'serverRequest/resolved' ? q.id === p.requestId :
          closed || q.params.turnId === p.turn.id) this.pending.delete(key)
      }
    }
    const s = this.sessions.get(id)
    if (!s) return
    if (closed) {
      clearTimeout(s.releaseTimer)
      this.sessions.delete(id)
      if (s.rpc !== this.rpc && !s.rpc.closed) s.rpc.close()
    } else if (method === 'turn/started') {
      this.started(s, p.turn.id)
    } else if (method === 'turn/plan/updated') {
      if (!s.turnId || p.turnId !== s.turnId || !Array.isArray(p.plan)) return
      s.progress = p.plan.length ? {
        done: p.plan.filter(step => step?.status === 'completed').length,
        total: p.plan.length,
      } : undefined
    } else if (method === 'turn/completed') {
      if (s.turnId && s.turnId !== p.turn.id) return
      s.lastCompleted = p.turn.id
      s.status = p.turn.status
      s.turnId = undefined
      s.progress = undefined
      s.error = p.turn.error?.message
      s.updatedAt = Date.now()
      s.items.clear()
      this.remember(id, s)
    } else if (method === 'item/started' || method === 'item/completed') {
      s.items.set(p.item.id, p.item)
      if (s.items.size > 40) s.items.delete(s.items.keys().next().value)
    } else if (method === 'item/agentMessage/delta' || method === 'item/commandExecution/outputDelta') {
      const item = s.items.get(p.itemId)
      if (item) {
        const field = method === 'item/agentMessage/delta' ? 'text' : 'aggregatedOutput'
        item[field] = ((item[field] || '') + p.delta).slice(0, 65536)
      }
    } else if (method === 'turn/diff/updated') {
      s.diff = { id: 'diff-' + p.turnId, kind: 'file', text: '本轮代码变更', detail: p.diff.slice(0, 130000) }
    } else if (method === 'thread/status/changed') {
      if (p.status.type === 'active') {
        s.status = p.status.activeFlags?.length ? 'waiting' : 'active'
      } else if (busy(s) && ['idle', 'systemError'].includes(p.status.type)) {
        // Some interruptions report idle before (or instead of) completion.
        s.status = p.status.type === 'idle' ? 'idle' : 'failed'
        s.lastCompleted = s.turnId
        s.turnId = undefined
        s.progress = undefined
        this.remember(id, s)
      }
    } else if (method !== 'serverRequest/resolved') return
    this.scheduleRelease(id)
    this.emit('change')
  }

  remember(id, s) {
    this.recent.delete(id)
    if (this.recent.size >= 32) this.recent.delete(this.recent.keys().next().value)
    this.recent.set(id, { fresh: s.fresh, status: s.status, turnId: s.lastCompleted,
      diff: s.diff, error: s.error?.slice(0, 65536), updatedAt: s.updatedAt, expires: Date.now() + 60000 })
  }

  unlock(id) {
    this.changing.delete(id)
    this.scheduleRelease(id)
    this.emit('change')
  }

  canRelease(id, s) {
    return s && this.sessions.get(id) === s && !busy(s) && !this.changing.has(id) &&
      ![...this.pending.values()].some(q => q.prompt.threadId === id)
  }

  scheduleRelease(id, delay) {
    const s = this.sessions.get(id)
    if (!this.canRelease(id, s) || s.releaseTimer || this.rpc.closed) return
    // Idle may immediately precede turn/completed. Allow time for the final
    // record if that notification has not arrived yet.
    s.releaseTimer = setTimeout(() => {
      s.releaseTimer = undefined
      if (this.canRelease(id, s)) void this.release(id, s)
    }, delay ?? (s.status === 'idle' && s.lastCompleted ? 150 : 0)).unref()
  }

  async release(id, session) {
    this.changing.add(id)
    try {
      if (session.rpc === this.rpc) await this.rpc.call('thread/unsubscribe', { threadId: id }, 3000)
      else await session.rpc.finish()
      if (this.sessions.get(id) === session && !busy(session)) this.sessions.delete(id)
    } catch {
      session.failures = (session.failures || 0) + 1
    } finally {
      this.changing.delete(id)
      if (this.sessions.get(id) === session && session.failures <= 4) {
        this.scheduleRelease(id, 150 * 2 ** (session.failures - 1))
      }
      this.emit('change')
    }
  }

  started(s, turnId) {
    if (turnId === s.turnId || turnId === s.lastCompleted) return
    clearTimeout(s.releaseTimer)
    s.releaseTimer = undefined
    s.failures = 0
    s.progress = undefined
    Object.assign(s, { status: 'active', turnId, updatedAt: Date.now(), diff: null, error: null })
    s.items.clear()
  }

  async join(thread) {
    const threadId = thread.id
    const { session: s, meta } = await this.open('thread/resume', { threadId, excludeTurns: true }, thread)
    try {
      check(meta.cwd === thread.cwd, '会话工作目录已变化', 409)
      if (meta.status.type === 'active') {
        const turns = await s.rpc.call('thread/turns/list', { threadId, sortDirection: 'desc', limit: 1, itemsView: 'notLoaded' })
        const t = turns.data[0]
        if (t?.status === 'inProgress' && busy(s)) {
          const waiting = s.status === 'waiting'
          this.started(s, t.id)
          if (waiting && s.turnId === t.id) s.status = 'waiting'
        }
        check(!busy(s) || s.turnId, conflict, 409)
      }
    } catch (e) {
      // We have subscribed, but cannot use the subscription. Drop only our
      // own listener, never send an interrupt to another client's turn.
      if (!s.turnId) s.status = 'idle'
      throw e
    }
    return s
  }

  async subscribeShared(threads) {
    const candidates = threads.filter(t => busy(t) && !this.sessions.has(t.id) && !this.changing.has(t.id))
    if (!candidates.length) return
    const loaded = await this.rpc.call('thread/loaded/list')
    for (const t of candidates) {
      if (!loaded.data.includes(t.id) || this.sessions.has(t.id) || this.changing.has(t.id)) continue
      // Join only threads already running on THIS server. Never resume a foreign
      // active turn to get a subscription or break a desktop writer lock.
      this.changing.add(t.id)
      try { await this.join(t) } catch { /* stay in queue mode */ }
      finally { this.unlock(t.id) }
    }
  }

  async state(device, subscribe = false, scope) {
    check(!device.guest, '游客不可访问本机项目', 403)
    const raw = this.catalog(scope)
    const projects = raw.projects.filter(p => allowed(device, p.cwd))
    const threads = raw.threads.filter(t => allowed(device, t.projectCwd))
    for (const [id, entry] of this.recent) {
      if (entry.expires <= Date.now()) { this.recent.delete(id); continue }
      if (scope?.projectsOnly || (scope?.threadId && scope.threadId !== id)) continue
      const t = threads.find(t => t.id === id)
      if (!t && entry.fresh && !raw.threads.some(t => t.id === id) && projects.some(p => p.cwd === entry.fresh.projectCwd)) {
        threads.unshift({ ...entry.fresh, status: entry.status, updatedAt: entry.updatedAt })
      } else if (t && entry.turnId && t.turnId === entry.turnId) {
        t.status = entry.status
        t.turnId = undefined
      }
      if (t) {
        entry.fresh = null
        const session = this.sessions.get(id)
        if (session) session.fresh = null
        if (busy(t) && t.turnId && t.turnId !== entry.turnId) this.recent.delete(id)
      }
    }
    if (subscribe && this.rpc.mode === 'shared' && !device.readOnly) await this.subscribeShared(threads)
    const requests = [...this.pending.values()].map(q => q.prompt)
      .filter(p => threads.some(t => t.id === p.threadId))
    for (const t of threads) {
      let s = this.sessions.get(t.id)
      if (s && busy(t) && t.turnId && t.turnId !== s.turnId && t.turnId !== s.lastCompleted &&
          (!busy(s) || t.updatedAt > s.updatedAt)) {
        this.scheduleRelease(t.id)
        s = undefined
      }
      if (s) {
        t.status = s.status === 'idle' && !busy(t) ? t.status : s.status
        t.turnId = s.turnId
        if (s.turnId && s.progress) t.progress = s.progress
        t.updatedAt = Math.max(t.updatedAt, s.updatedAt)
      }
      if (requests.some(q => q.threadId === t.id)) t.status = 'waiting'
      const desktopOwns = this.rpc.mode === 'local' && !s && raw.locked?.has(t.id)
      const queue = desktopOwns || (busy(t) && !s?.turnId) || s?.direct === false
      t.control = device.readOnly ? 'view' : queue ? 'queue' : 'direct'
    }
    return { host: hostname(), mode: this.rpc.mode, readOnly: device.readOnly, projects,
      threads: threads.sort((a, b) => b.updatedAt - a.updatedAt), requests, models: this.models }
  }

  async history(device, threadId, cursor) {
    check(typeof threadId === 'string' && threadId, missing, 404)
    const thread = (await this.state(device, false, { threadId })).threads.find(t => t.id === threadId)
    check(thread, missing, 404)
    check(!cursor || cursor.length < 4096, '无效的历史分页')
    // These requests are independent. Overlay the live session after the reads
    // so arriving deltas aren't held for an extra refresh cycle.
    const initial = this.sessions.get(threadId)
    if (!cursor && !initial && (thread.control === 'queue' || busy(thread))) this.#watchDesktop(thread, device)
    const [result, meta, queue] = await Promise.all([
      this.rpc.call('thread/items/list', { threadId, sortDirection: 'desc', limit: 50, cursor }),
      !cursor && !initial ? this.rpc.call('thread/read', { threadId }) : undefined,
      !cursor ? this.rpc.call('thread/queue/list', { threadId, limit: 20 }).catch(() => ({ data: [] })) : undefined,
    ])
    const latestTurn = result.data[0]?.turnId
    const items = new Map()
    for (const { item } of result.data.reverse()) {
      const row = present(item)
      if (row) items.set(row.id, row)
    }
    const s = this.sessions.get(threadId)
    const model = s?.model ?? meta?.thread.model ?? initial?.model
    const effort = s?.effort ?? meta?.thread.reasoningEffort ?? initial?.effort
    if (!cursor) {
      for (const item of s?.items.values() || []) {
        const row = present(item)
        if (row) items.set(row.id, row)
      }
      const recent = this.recent.get(threadId)
      const summary = s ?? (!busy(thread) && (!latestTurn || latestTurn === recent?.turnId) ? recent : null)
      if (summary?.diff) items.set(summary.diff.id, summary.diff)
      if (summary?.error) {
        const id = s?.lastCompleted ?? recent.turnId
        items.set(id, { id, kind: 'error', text: summary.error })
      }
      for (const q of queue.data) {
        const text = q.input.map(i => i.type === 'text' ? i.text :
          i.type === 'image' || i.type === 'localImage' ? '[图片]' : '[附件]').join('\n')
        items.set(q.id, { id: q.id, kind: 'info', text: '排队中 · ' + text })
      }
    }
    return { thread, items: [...items.values()], model, effort, nextCursor: result.nextCursor }
  }

  async act(device, action, body) {
    check(!device.readOnly, '此设备仅有查看权限', 403)
    const target = action === 'respond' ? this.pending.get(body.id)?.prompt.threadId : body.threadId
    check(target == null || typeof target === 'string', missing, 404)
    const state = await this.state(device, false, target ? { threadId: target } : { projectsOnly: true })
    if (action === 'respond') {
      const pending = this.pending.get(body.id)
      check(pending && state.requests.some(q => q.id === body.id), '请求已失效', 409)
      const result = answer(pending, body)
      pending.rpc.write({ id: pending.id, result })
      this.pending.delete(body.id)
      this.scheduleRelease(pending.prompt.threadId)
      this.emit('change')
      return { ok: true }
    }
    const threadId = body.threadId
    const thread = state.threads.find(t => t.id === threadId)
    const project = state.projects.find(p => p.cwd === body.cwd)
    if (threadId != null || action === 'interrupt') check(thread, missing, 404)
    else check(project && statSync(project.cwd, { throwIfNoEntry: false })?.isDirectory(), '项目不可用', 403)
    const lock = threadId ?? project.cwd
    check(!this.changing.has(lock), '操作处理中，请稍后再试', 409)
    this.changing.add(lock)
    try {
      if (action === 'interrupt') {
        check(thread.control === 'direct' && body.turnId && body.turnId === thread.turnId, conflict, 409)
        const session = this.sessions.get(threadId)
        check(session?.turnId === thread.turnId, conflict, 409)
        await session.rpc.call('turn/interrupt', { threadId, turnId: thread.turnId })
        return { ok: true }
      }
      check(action === 'send', '未知操作')
      check(thread?.status !== 'waiting', '请先处理当前会话的待确认请求。', 409)
      return await this.send(thread, project, body, device)
    } finally {
      this.unlock(lock)
    }
  }

  async send(thread, project, body, device) {
    const { model, effort, turnId } = body
    const threadId = thread?.id
    const choice = this.models.find(m => m.id === model)
    check(model === undefined || choice, '模型不可用')
    check(effort === undefined || (choice ? [choice] : this.models).some(m => m.efforts.includes(effort)), '推理强度不可用')
    const clientUserMessageId = randomUUID()
    const enqueue = async () => {
      check(!device.revoked, '设备已撤销', 401)
      check(!turnId && !model && !effort, '排队发送时请使用电脑的模型设置。', 409)
      const input = userInput(body, { imagesOnly: true })
      const result = await this.rpc.call('thread/queue/add', { threadId, input, clientUserMessageId })
      const queueId = result.queuedSubmission?.id
      check(queueId, '未收到队列确认，请刷新会话。', 502)
      this.#watchDesktop(thread, device)
      return { threadId, queued: true, queueId, userMessageId: clientUserMessageId }
    }
    if (thread?.control === 'queue' || body.queue) {
      check(thread?.control === 'queue' && (body.queue === true || body.queueIfLocked === true), conflict, 409)
      return enqueue()
    }
    if (turnId || (thread && busy(thread))) {
      check(turnId && thread?.turnId === turnId && !model && !effort, conflict, 409)
      const session = this.sessions.get(threadId)
      check(session?.turnId === turnId, conflict, 409)
      await session.rpc.call('turn/steer', { threadId, expectedTurnId: turnId, input: userInput(body), clientUserMessageId })
      return { threadId, userMessageId: clientUserMessageId }
    }
    const input = userInput(body)
    let id = threadId
    let session = this.sessions.get(id)
    if (!thread) {
      const opened = await this.open('thread/start', { cwd: project.cwd, projectId: project.projectId,
        model, sandbox: 'workspace-write', approvalPolicy: 'on-request', ephemeral: false })
      id = opened.meta.id
      this.changing.add(id)
      const fresh = { id, projectCwd: project.cwd, cwd: project.cwd,
        title: body.text?.trim().slice(0, 80) || '手机附件', updatedAt: Date.now() }
      session = opened.session
      session.fresh = fresh
      this.remember(id, session)
    } else if (!session) {
      try { session = await this.join(thread) }
      catch (error) {
        // Desktop may acquire the writer between the last snapshot and resume.
        // Only a definite writer conflict BEFORE turn/start can be redirected.
        if (/already has an active writer|another (?:app[- ]server|process) (?:owns|holds)|writer lock (?:is )?(?:held|in use)/i.test(error.message)) {
          if (body.queueIfLocked === true) return enqueue()
          throw new Problem('电脑正在使用此会话。可排队发送文字和图片，沿用电脑的模型设置。', 409)
        }
        throw error
      }
    }
    try {
      if (thread && !session.direct && body.queueIfLocked === true) return await enqueue()
      check(session.direct && !busy(session), conflict, 409)
      check(!device.revoked, '设备已撤销', 401)
      const { turn } = await session.rpc.call('turn/start', { threadId: id, input, model, effort, clientUserMessageId })
      this.started(session, turn.id)
      session.model = model ?? session.model
      session.effort = effort ?? session.effort
      return { threadId: id, userMessageId: clientUserMessageId }
    } finally {
      if (!thread) this.unlock(id)
    }
  }
}
