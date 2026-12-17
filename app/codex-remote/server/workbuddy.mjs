import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { lifetime } from './devices.mjs'
import { check, Problem } from './messages.mjs'
import { readWorkBuddyCatalog, readWorkBuddyHistory, workBuddySource } from './workbuddy-catalog.mjs'
import { resumeWorkBuddy } from './workbuddy-cli.mjs'
import { workBuddyRuntime } from './workbuddy-runtime.mjs'

const missing = '会话不存在或未授权'
const changed = '会话已变化，请刷新后确认再发送'
const allowed = d => d.workbuddy === true && !d.guest && !d.revoked && !d.projects.length &&
  Date.now() < d.createdAt + lifetime * 1000

export class WorkBuddy extends EventEmitter {
  #jobs = new Map()
  #errors = new Map()
  #incomplete = new Map()
  constructor({ runtime, home = join(homedir(), '.workbuddy'), profile = workBuddyRuntime(runtime), run }) {
    super()
    this.home = home
    this.profile = profile
    this.run = run
  }

  get pending() { return this.#jobs.size }
  ready() { return this.profile.ready() }

  #thread(device, thread, ready) {
    const job = this.#jobs.get(thread.id)
    const view = device.readOnly || !ready || thread.control === 'view'
    if (job) {
      const controls = job.device === device && !device.readOnly
      return { ...thread, status: 'active', updatedAt: Math.max(job.start, thread.updatedAt),
        turnId: controls ? job.id : undefined, control: controls ? 'direct' : 'view' }
    }
    const error = this.#errors.get(thread.id)
    if (error && (error.version !== thread.writeVersion || error.expires < Date.now())) this.#errors.delete(thread.id)
    const recent = this.#errors.get(thread.id)
    if (this.#incomplete.get(thread.id) !== thread.writeVersion) this.#incomplete.delete(thread.id)
    return { ...thread, control: view ? 'view' : 'direct',
      ...(this.#incomplete.has(thread.id) && ['idle', 'completed'].includes(thread.status) && { status: 'failed' }),
      ...(recent?.device === device && !['active', 'waiting'].includes(thread.status) &&
        { status: recent.status, updatedAt: Math.max(thread.updatedAt, recent.at) }) }
  }

  state(device) {
    check(allowed(device), missing, 404)
    try {
      check(existsSync(join(this.home, 'workbuddy.db')), '请先在 Mac 上打开 WorkBuddy 并登录', 409)
      const { threads, projects } = readWorkBuddyCatalog(this.home)
      const ready = this.ready()
      return { ready, projects, threads: threads.map(t => this.#thread(device, t, ready)) }
    } catch (e) {
      // A desktop update, migration or busy database must not break Codex.
      return { ready: false, threads: [], projects: [], error: e instanceof Problem ? e.message :
        '暂时无法读取 WorkBuddy，请在 Mac 确认版本及登录状态' }
    }
  }

  history(device, threadId, cursor) {
    check(allowed(device), missing, 404)
    const source = workBuddySource(this.home, threadId)
    const page = readWorkBuddyHistory(source, cursor)
    // Remember a bad historical turn for the dashboard without scanning every
    // project's transcript on each refresh. A new version invalidates it.
    if (!cursor && page.items.at(-1)?.incomplete && this.#incomplete.get(threadId) !== source.thread.writeVersion) {
      this.#incomplete.set(threadId, source.thread.writeVersion)
      this.emit('change')
    }
    const thread = this.#thread(device, source.thread, this.ready())
    const error = this.#errors.get(threadId)
    if (!cursor && error?.device === device) page.items.push({ id: error.id, kind: 'error', text: error.text })
    return { thread, ...page }
  }

  act(device, action, body) {
    check(allowed(device), missing, 404)
    check(!device.readOnly, '此设备仅有查看权限', 403)
    const { threadId, writeVersion } = body
    const job = this.#jobs.get(threadId)
    if (action === 'interrupt') {
      check(job && job.device === device && body.turnId === job.id, '只能停止本设备发起的回复', 409)
      job.controller.abort()
      return { ok: true }
    }
    check(action === 'send' && Object.keys(body).every(k => ['threadId', 'writeVersion', 'text'].includes(k)),
      'WorkBuddy 仅支持向已有会话发送文字')
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    check(text && text.length <= 8000 && !text.includes('\0'), '请输入 1 到 8000 字的消息')
    check(!/^[!/<]|(?:^|\s)@\S/.test(text), '请发送普通文字，不支持命令、标签开头或文件引用')
    check(!job && this.pending < 3, '正在回复，请稍后再试', 409)
    check(this.ready(), '请先在 Mac 远程访问窗口登录 CodeBuddy', 409)
    const source = workBuddySource(this.home, threadId)
    check(source.thread.control === 'direct' && writeVersion === source.thread.writeVersion, changed, 409)
    const next = { id: randomUUID(), start: Date.now(), device, controller: new AbortController() }
    this.#errors.delete(threadId)
    this.#jobs.set(threadId, next)
    this.emit('change')
    void this.#reply(next, source, text)
    return { threadId }
  }

  async #reply(job, source, text) {
    const { device, controller: { signal } } = job
    const threadId = source.thread.id
    try {
      await resumeWorkBuddy({ profile: this.profile, home: this.home, source, text, signal, run: this.run,
        authorized: () => allowed(device) && !device.readOnly && this.#jobs.get(threadId) === job })
    } catch (err) {
      if (allowed(device)) {
        const at = Date.now()
        if (this.#errors.size >= 64) this.#errors.delete(this.#errors.keys().next().value)
        // If another writer won, show the failure alongside its new history.
        let version = source.thread.writeVersion
        try { version = workBuddySource(this.home, threadId).thread.writeVersion } catch { /* no longer available */ }
        this.#errors.set(threadId, { id: job.id, device, at, version, expires: at + 300000,
          status: signal.aborted ? 'interrupted' : 'failed',
          text: signal.aborted ? '已停止回复' : err instanceof Problem ? err.message :
            'WorkBuddy 续聊失败，请刷新确认记录后重试' })
      }
    } finally {
      this.#jobs.delete(threadId)
      this.emit('change')
    }
  }

  revoke(device) {
    for (const job of this.#jobs.values()) if (job.device === device) job.controller.abort()
    for (const [id, outcome] of this.#errors) if (outcome.device === device) this.#errors.delete(id)
  }

  close() {
    for (const job of this.#jobs.values()) job.controller.abort()
    this.#errors.clear()
    this.#incomplete.clear()
  }
}
