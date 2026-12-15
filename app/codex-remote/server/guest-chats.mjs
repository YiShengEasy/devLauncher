import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, lstatSync, openSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { check } from './messages.mjs'
import { lifetime } from './devices.mjs'

const missing = '会话不存在或未授权'
const shortError = '暂时无法获取文字回复，请稍后再试或联系机主检查 Codex。'
const maxReply = 65536
const refreshMs = 160

// A guest's public IDs are unrelated to Codex thread/turn IDs. Only the
// server-issued device ID from the authenticated cookie can select an owner.
export class GuestChats {
  #db
  #file
  #active = new Map()
  #recent = []

  constructor(model, deviceFile, notify) {
    this.model = model
    this.notify = notify
    if (deviceFile) this.#file = join(dirname(deviceFile), 'guest-chats.sqlite')
    if (this.#file && existsSync(this.#file)) this.#database()
  }

  get pending() { return this.#active.size }

  #database() {
    if (this.#db) return this.#db
    if (this.#file) {
      if (!existsSync(this.#file)) closeSync(openSync(this.#file, 'wx', 0o600))
      const file = lstatSync(this.#file)
      check(file.isFile() && file.uid === process.getuid() && file.nlink === 1 &&
        (file.mode & 0o777) === 0o600, '游客对话存储权限不安全')
    }
    const db = new DatabaseSync(this.#file ?? ':memory:')
    db.exec(`PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS chats (
        owner TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL,
        updatedAt INTEGER NOT NULL, status TEXT NOT NULL, items TEXT NOT NULL, expiresAt INTEGER NOT NULL,
        PRIMARY KEY(owner, id)
      );
      UPDATE chats SET status='interrupted' WHERE status='active';`)
    // A missing or invalid device file must never imply consent to delete
    // all history. Expiry is independently recorded at creation.
    db.prepare('DELETE FROM chats WHERE expiresAt <= ?').run(Date.now())
    return this.#db = db
  }

  #thread(owner, row) {
    const job = this.#active.get(owner)
    return { id: row.id, title: row.title, cwd: '', projectCwd: '', updatedAt: row.updatedAt,
      status: row.status, control: 'direct', turnId: job?.id === row.id ? job.turnId : undefined }
  }

  state({ id: owner }) {
    const rows = this.#database().prepare(
      'SELECT id,title,updatedAt,status FROM chats WHERE owner=? ORDER BY updatedAt DESC').all(owner)
    return { host: 'Codex', mode: 'local', guest: true, readOnly: false, projects: [],
      requests: [], models: [], threads: rows.map(row => this.#thread(owner, row)) }
  }

  history({ id: owner }, id) {
    check(typeof id === 'string', missing, 404)
    const row = this.#database().prepare('SELECT * FROM chats WHERE owner=? AND id=?').get(owner, id)
    check(row, missing, 404)
    const items = JSON.parse(row.items)
    // Only committed messages go to SQLite and future model prompts.
    const job = this.#active.get(owner)
    if (job?.id === id && job.preview.text) items.push({ ...job.preview })
    return { thread: this.#thread(owner, row), items }
  }

  act(device, action, body) {
    const owner = device.id
    const { threadId, turnId } = body
    const job = this.#active.get(owner)
    if (action === 'interrupt') {
      this.history(device, threadId)
      check(job && job.id === threadId && job.turnId === turnId, '这条回复已经结束，请刷新对话。', 409)
      this.#finish(job, 'interrupted')
      job.controller.abort()
      return { ok: true }
    }
    check(action === 'send' && Object.keys(body).every(key => ['text', 'threadId'].includes(key)),
      '游客仅可发送文字', 403)
    const text = typeof body.text === 'string' && body.text.trim()
    check(text && text.length <= 8000, '请输入 1 至 8000 个字符')
    const prior = threadId === undefined ? null : this.history(device, threadId)
    check(!job, '请等待上一条回复完成，或先停止回复。', 409)
    const now = Date.now()
    this.#recent = this.#recent.filter(t => now - t < 60000)
    check(this.#recent.length < 20 && this.pending < 4, '游客请求较多，请稍后再试。', 429)
    const items = prior?.items ?? []
    check(items.length < 200 && JSON.stringify(items).length < 512000, '对话较长，请新建对话。')
    const id = threadId ?? randomUUID()
    const userMessageId = randomUUID()
    items.push({ kind: 'user', id: userMessageId, text })
    const db = this.#database()
    if (prior) {
      db.prepare("UPDATE chats SET updatedAt=?, status='active', items=? WHERE owner=? AND id=?")
        .run(now, JSON.stringify(items), owner, id)
    } else {
      db.prepare("INSERT INTO chats VALUES (?,?,?,?,'active',?,?)")
        .run(owner, id, text.replace(/\s+/g, ' ').slice(0, 80), now, JSON.stringify(items), device.createdAt + lifetime * 1000)
    }
    const next = { owner, id, turnId: randomUUID(), controller: new AbortController(), items,
      preview: { kind: 'assistant', id: randomUUID(), text: '' } }
    this.#recent.push(now)
    this.#active.set(owner, next)
    this.notify(owner)
    void this.#reply(next)
    return { threadId: id, userMessageId }
  }

  #append(job, delta) {
    if (this.#active.get(job.owner) !== job || typeof delta !== 'string' || !delta) return
    const left = maxReply - job.preview.text.length
    if (left <= 0) return
    const first = !job.preview.text
    job.preview.text += delta.slice(0, left)
    if (first) return this.notify(job.owner)
    if (job.timer) return
    job.timer = setTimeout(() => {
      job.timer = undefined
      if (this.#active.get(job.owner) === job) this.notify(job.owner)
    }, refreshMs).unref()
  }

  async #reply(job) {
    const messages = []
    let left = 48000
    for (const { kind, text } of job.items.slice().reverse()) {
      if (kind !== 'assistant' && kind !== 'user') continue
      if (text.length > left) break
      left -= text.length
      messages.unshift({ kind, text })
    }
    let item
    try {
      const text = await this.model.reply(messages, job.controller.signal, delta => this.#append(job, delta))
      if (typeof text !== 'string' || !text.trim()) throw Error('empty')
      item = { kind: 'assistant', text: text.slice(0, maxReply) }
    } catch {
      // Never expose tool calls, host paths, RPC diagnostics or provider errors.
      item = { kind: 'error', text: shortError }
    }
    if (this.#active.get(job.owner) !== job) return
    job.items.push({ ...item, id: job.preview.id })
    this.#finish(job, item.kind === 'error' ? 'failed' : 'completed')
  }

  #finish(job, status) {
    clearTimeout(job.timer)
    this.#active.delete(job.owner)
    this.#database().prepare('UPDATE chats SET updatedAt=?, status=?, items=? WHERE owner=? AND id=?')
      .run(Date.now(), status, JSON.stringify(job.items), job.owner, job.id)
    this.notify(job.owner)
  }

  forget(owner) {
    const job = this.#active.get(owner)
    clearTimeout(job?.timer)
    this.#active.delete(owner)
    job?.controller.abort()
    this.#db?.prepare('DELETE FROM chats WHERE owner=?').run(owner)
  }

  close() {
    for (const job of this.#active.values()) {
      clearTimeout(job.timer)
      job.controller.abort()
    }
    this.#active.clear()
    this.model.close()
    this.#db?.close()
    this.#db = undefined
  }
}
