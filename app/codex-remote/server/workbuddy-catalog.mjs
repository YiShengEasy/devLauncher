import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { check, Problem } from './messages.mjs'

const missing = '会话不存在或未授权'
const changed = 'WorkBuddy 会话已变化，请刷新后重试'
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const statuses = new Map([
  ['completed', 'completed'], ['idle', 'idle'], ['failed', 'failed'], ['error', 'failed'],
  ['terminated', 'interrupted'], ['interrupted', 'interrupted'], ['cancelled', 'interrupted'],
  ['running', 'active'], ['active', 'active'], ['in_progress', 'active'], ['processing', 'active'],
  ['waiting', 'waiting'], ['pending_approval', 'waiting'], ['waiting_for_input', 'waiting'],
])
const writable = new Set(['completed', 'idle', 'failed', 'interrupted'])
const lineLimit = 4 * 1024 * 1024

function localPath(path) {
  return typeof path === 'string' && isAbsolute(path) && path !== '/' && !path.includes('\0') && normalize(path) === path
}

function owned(path, directory = false) {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!st || st.uid !== BigInt(process.getuid())) return
  if (directory ? st.isDirectory() : st.isFile() && st.nlink === 1n) return st
}

function available(cwd) {
  try { return lstatSync(cwd).isDirectory() }
  catch { return false } // offline, replaced, or protected by macOS
}

function fingerprint(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

// A focused lookup retains the file identity on the server. Neither the
// filename nor the database's user ID is part of the browser's projection.
const versions = new WeakMap()

function catalog(home, threadId) {
  const projects = new Map()
  const sources = []
  if (threadId !== undefined) check(typeof threadId === 'string' && threadId.startsWith('wb:'), missing, 404)
  const id = threadId?.slice(3)
  if (id !== undefined) check(uuid.test(id), missing, 404)
  const file = join(home, 'workbuddy.db')
  const folder = join(home, 'projects')
  if (!owned(home, true) || !owned(file) || !owned(folder, true)) return { projects: [], sources }
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 100; BEGIN')
    // A login to the independent CLI is not evidence that every local
    // desktop profile belongs to it. Don't merge users from a shared index.
    const owners = db.prepare("SELECT DISTINCT user_id FROM sessions WHERE transport='local' AND deleted_at IS NULL LIMIT 2").all()
    check(owners.length < 2, '检测到多个 WorkBuddy 账号，已暂停远程访问', 409)
    const query = db.prepare(`SELECT s.id, s.cwd, s.user_id, s.status, s.created_at, s.updated_at,
        s.last_activity_at, s.is_playground, s.space_id,
        substr(coalesce(nullif(trim(s.custom_title), ''), s.title), 1, 120) AS title,
        p.name AS project, p.primary_folder_path, p.create_folder_path
      FROM sessions s LEFT JOIN spaces p ON s.space_id=p.id AND s.user_id=p.user_id
        AND p.transport='local' AND p.status='active' AND (p.deleted_at IS NULL OR p.deleted_at=-1)
      WHERE s.transport='local' AND s.deleted_at IS NULL AND s.visibility IS NULL
        AND coalesce(s.is_background_automation,0)=0 AND s.conversation_origin IS NULL
        AND s.group_id IS NULL AND (s.space_id IS NULL OR p.id IS NOT NULL)
        AND (s.source_mode IS NULL OR s.source_mode IN ('working','coding','craft','design'))
        ${threadId === undefined ? '' : 'AND s.id=?'}
      ORDER BY s.updated_at DESC`)
    const rows = threadId === undefined ? query.all() : query.all(id)
    for (const row of rows) {
      const { cwd } = row
      if (!uuid.test(row.id) || !localPath(cwd)) continue
      // WorkBuddy 5.13 stores local transcripts by flattened absolute cwd.
      // Do not search other projects by filename on a miss.
      const key = cwd.slice(1).replaceAll('/', '-')
      if (key === '.' || key === '..' || !key || Buffer.byteLength(key) > 255) continue
      const dir = join(folder, key)
      const path = join(dir, row.id + '.jsonl')
      if (!owned(dir, true)) continue
      const stats = owned(path)
      if (!stats?.size) continue
      const playground = row.is_playground === 1 && !row.space_id
      const projectCwd = [row.primary_folder_path, row.create_folder_path, playground && dirname(cwd)].find(localPath) ?? cwd
      const name = row.project?.trim() || (playground ? '独立会话' : basename(projectCwd))
      projects.set(projectCwd, { name, cwd: projectCwd })
      const status = statuses.get(row.status?.toLowerCase()) ?? 'unknown'
      const updatedAt = Math.max(row.created_at, row.updated_at, row.last_activity_at ?? 0, Number(stats.mtimeNs / 1000000n))
      const stamp = fingerprint(stats)
      const writeVersion = createHash('sha256').update(JSON.stringify([row.id, row.user_id, cwd, row.space_id,
        row.status, row.created_at, row.updated_at, row.last_activity_at, stamp])).digest('base64url')
      const thread = {
        id: 'wb:' + row.id, provider: 'workbuddy', cwd, projectCwd, status, updatedAt, writeVersion,
        title: row.title?.replace(/\s+/g, ' ').trim() || '未命名会话',
        control: writable.has(status) && available(cwd) ? 'direct' : 'view',
      }
      const source = { thread, file: path }
      versions.set(source, stamp)
      sources.push(source)
    }
    return { projects: [...projects.values()], sources }
  } finally {
    db.close()
  }
}

export function readWorkBuddyCatalog(home, { threadId } = {}) {
  const { projects, sources } = catalog(home, threadId)
  return { projects, threads: sources.map(s => s.thread).sort((a, b) => b.updatedAt - a.updatedAt) }
}

export function workBuddySource(home, threadId) {
  check(typeof threadId === 'string', missing, 404)
  const { sources } = catalog(home, threadId)
  check(sources.length === 1, missing, 404)
  const source = sources[0]
  // Check the first identity-bearing record even when the requested page
  // only includes the tail, or a writer is about to resume the session.
  withTranscript(source, (fd, size) => {
    for (let length = 65536; length <= lineLimit; length *= 2) {
      const bytes = read(fd, 0, Math.min(size, length))
      const end = length >= size ? size : bytes.lastIndexOf(10)
      if (end < 0) continue
      for (const line of bytes.toString('utf8', 0, end).split('\n')) {
        if (!line.trim()) continue
        let row
        try { row = JSON.parse(line) } catch { throw new Problem(missing, 404) }
        if (row?.sessionId || row?.type === 'message') {
          check(row.sessionId === threadId.slice(3), missing, 404)
          return
        }
      }
      if (length >= size) break
    }
    throw new Problem(missing, 404)
  })
  return source
}

// Desktop messages include context and memory in separate input_text
// fragments. Only expose the final query. CLI turns use a single bare text.
function question(content) {
  const parts = content.filter(c => c?.type === 'input_text' && typeof c.text === 'string')
  const last = parts.at(-1)?.text.trim()
  if (!last) return
  const start = last.lastIndexOf('<user_query>')
  if (start >= 0 && last.endsWith('</user_query>') &&
      (start === 0 || last.slice(0, start).trimEnd().endsWith('</system-reminder>'))) {
    return last.slice(start + '<user_query>'.length, -'</user_query>'.length).trim()
  }
  if (content.length === 1 && start < 0 && !last.startsWith('<')) return last
}

// Some models print the tool protocol as output_text instead of issuing a
// structured call. Keep quoted examples and explanations visible.
export function isToolMarkup(text) {
  if (typeof text !== 'string') return false
  const start = /<tool_calls?(?::[\w-]+)?>/i.exec(text)
  if (!start || /```|~~~|`\s*$/.test(text.slice(0, start.index))) return false
  const body = text.slice(start.index + start[0].length).trim()
  // A truncated call may have no closing tag. A completed example followed
  // by prose, however, is part of a normal answer.
  if (/<\/tool_calls?(?::[\w-]+)?>/i.test(body) && !/<\/tool_calls?(?::[\w-]+)?>$/i.test(body)) return false
  return /^<tool_call(?::[\w-]+)?>/i.test(body) ||
    /^[\w.-]+\s*<(?:arg_key|\/tool_call)(?::[\w-]+)?>/i.test(body) ||
    /^\{\s*"(?:name|arguments)"\s*:/.test(body)
}

function message(row, id, offset) {
  if (row?.type !== 'message' || !['assistant', 'user'].includes(row.role)) return
  check(row.sessionId === id, missing, 404)
  if (!Array.isArray(row.content) || row.isMeta || row.isSidechain) return
  const text = row.role === 'user' ? question(row.content) :
    row.content.filter(c => c?.type === 'output_text' && typeof c.text === 'string').map(c => c.text).join('\n')
  if (!text) return
  if (row.role === 'assistant' && isToolMarkup(text)) {
    return { id: 'wb-' + offset, kind: 'info', incomplete: true, text: '本轮只有工具请求，未实际执行，也没有最终答复。请粘贴相关内容或在电脑上继续。' }
  }
  return { id: 'wb-' + offset, kind: row.role, text: text.length > 65536 ? text.slice(0, 65536) + '\n…（内容过长，已截断）' : text }
}

function read(fd, offset, length) {
  const bytes = Buffer.alloc(length)
  check(readSync(fd, bytes, 0, length, offset) === length, changed, 409)
  return bytes
}

// Walk from newest to oldest. Byte offsets stay valid when a new turn
// appends during pagination. Decode UTF-8 only after reassembling a line.
function* reverseRows(fd, end) {
  const limit = end - 8 * 1024 * 1024 - lineLimit
  let parts = [], length = 0
  while (end > 0) {
    check(end > limit, '单条 WorkBuddy 记录过大，请在电脑上查看', 413)
    const start = Math.max(0, end - 65536)
    const chunk = read(fd, start, end - start)
    let right = chunk.length
    while (right > 0) {
      const left = chunk.lastIndexOf(10, right - 1) + 1
      length += right - left
      if (length <= lineLimit) parts.push(chunk.subarray(left, right))
      if (left === 0 && start) break
      if (length) {
        // Large binary tool results should not prevent loading older turns.
        yield { offset: start + left, line: length <= lineLimit ? Buffer.concat(parts.reverse()).toString('utf8') : '' }
      }
      parts = []
      length = 0
      right = left - 1
    }
    end = start
  }
}

function withTranscript(source, operation) {
  const stamp = versions.get(source)
  check(stamp, missing, 404)
  let fd
  try { fd = openSync(source.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch { throw new Problem(changed, 409) }
  try {
    const stat = fstatSync(fd, { bigint: true })
    check(stat.isFile() && fingerprint(stat) === stamp, changed, 409)
    return operation(fd, Number(stat.size))
  } finally {
    closeSync(fd)
  }
}

export function readWorkBuddyHistory(source, cursor) {
  return withTranscript(source, (fd, size) => {
    const end = cursor == null ? size : Number(cursor)
    check(cursor == null || (/^[1-9]\d{0,14}$/.test(cursor) && end <= size &&
      read(fd, end - 1, 1)[0] === 10), '无效的历史分页')
    const items = []
    let nextCursor = null
    for (const { offset, line } of reverseRows(fd, end)) {
      let row
      try { row = JSON.parse(line) } catch { /* a partial last line can be in flight */ }
      const item = message(row, source.thread.id.slice(3), offset)
      if (item) items.push(item)
      if (items.length === 50 || end - offset >= 8 * 1024 * 1024) {
        if (offset) nextCursor = String(offset)
        break
      }
    }
    return { items: items.reverse(), nextCursor }
  })
}
