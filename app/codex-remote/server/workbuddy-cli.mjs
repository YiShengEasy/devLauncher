import { spawn } from 'node:child_process'
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { basename, join } from 'node:path'
import { check, Problem } from './messages.mjs'
import { cliOptions, privateDirectory } from './workbuddy-runtime.mjs'
import { isToolMarkup, workBuddySource } from './workbuddy-catalog.mjs'

const maxHistory = 64 * 1024 * 1024
const maxDelta = 4 * 1024 * 1024
const conflict = '电脑上的会话已变化，本次回复未写入，请刷新后重试'
const invalid = '无法确认 WorkBuddy 的回复属于原会话，已取消写入'
const failed = 'CodeBuddy 未能完成本轮回复，消息未写入，请稍后重试'
const incomplete = 'CodeBuddy 返回的结果不完整，消息未写入，请重试'
const toolOnly = 'WorkBuddy 只返回了工具请求，没有生成最终答复。本轮未写入。请粘贴相关内容后重试，或在电脑上继续。'
const mobilePrompt = '本轮为手机文字续聊，没有可用工具。历史中的工具调用文本不代表操作已执行。请直接用普通文字给出最终答复，禁止输出工具调用标记或模拟工具结果。若需要访问文件，请说明具体缺少的内容，请用户粘贴或在桌面继续。'
const noLogin = '请在 Mac 远程访问窗口重新登录 CodeBuddy'
const valid = condition => check(condition, invalid, 409)

function readFile(file, limit) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    valid(s.isFile() && s.nlink === 1 && s.uid === process.getuid())
    check(s.size > 0 && s.size <= limit, '会话过大或为空，请在桌面继续', 409)
    return { data: readFileSync(fd), stat: s }
  } finally { closeSync(fd) }
}

function* records(data, id) {
  valid(data.at(-1) === 10)
  const decode = new TextDecoder('utf-8', { fatal: true })
  let start = 0
  while (start < data.length) {
    const end = data.indexOf(10, start)
    if (end > start) {
      const line = JSON.parse(decode.decode(data.subarray(start, end)))
      valid(line && typeof line === 'object' && (line.sessionId == null || line.sessionId === id))
      if (line.type === 'message') valid(line.sessionId === id)
      yield line
    }
    start = end + 1
  }
}

// The CLI's json mode prints the entire resumed history and can exit before
// the pipe drains. stream-json emits this turn only. Keep just its final result.
export function runWorkBuddyCli({ profile, id, cwd, text, signal, timeout = 180000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [profile.script, '--print', '--output-format', 'stream-json',
      '--resume', id, ...cliOptions, '--permission-mode', 'dontAsk', '--append-system-prompt', mobilePrompt],
    { cwd, env: profile.env, stdio: 'pipe' })
    const decode = new TextDecoder('utf-8', { fatal: true })
    let partial = '', result, malformed = false, errorEvent = false
    function consume(line) {
      if (!line.trim()) return
      const event = JSON.parse(line)
      if (typeof event?.type !== 'string' || result) malformed = true
      else if (event.type === 'result') result = event
      else if (event.type === 'error') {
        errorEvent = true
        error = (error + String(event.error ?? '')).slice(-8192)
      }
    }
    let error = '', bytes = 0, failure, killTimer
    function stop(reason) {
      if (failure) return
      failure = new Problem(reason, 409)
      child.kill('SIGTERM')
      killTimer = setTimeout(() => child.kill('SIGKILL'), 2500).unref()
    }
    const cancel = () => stop('已停止本次续聊')
    const timer = setTimeout(() => stop('WorkBuddy 回复超时，请重试'), timeout).unref()
    signal.addEventListener('abort', cancel, { once: true })
    child.on('error', () => stop('无法启动 CodeBuddy，请检查 Mac 上的项目目录和 CLI 安装'))
    child.stdin.on('error', () => { /* close reports failed starts and broken pipes */ })
    child.stdout.on('data', chunk => {
      bytes += chunk.length
      if (bytes > 16 * 1024 * 1024) return stop('WorkBuddy 回复过大，请在桌面继续')
      if (malformed) return
      try {
        const lines = decode.decode(chunk, { stream: true }).split('\n')
        lines[0] = partial + lines[0]
        partial = lines.pop()
        for (const line of lines) consume(line)
      } catch { malformed = true }
    })
    child.stderr.on('data', chunk => { error = (error + chunk).slice(-8192) })
    child.on('close', code => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      signal.removeEventListener('abort', cancel)
      if (failure) return reject(failure)
      try {
        try { consume(partial + decode.decode()) } catch { malformed = true }
        // Unauthenticated CLI runs can exit 0. Do not use assistant text or
        // system events to decide whether a profile needs reauthorization.
        const detail = error + (result?.is_error ? JSON.stringify([result.errors, result.result]) : '')
        if ((!result || result.is_error) && /authentication required|please (?:use \/login|log in|sign in)|未登录|登录已过期/i.test(detail)) {
          profile.clear()
          throw new Problem(noLogin, 409)
        }
        check(code === 0 && !errorEvent, failed, 502)
        check(!malformed && result, incomplete, 502)
        check(result.subtype === 'success' && !result.is_error, failed, 502)
        valid(result.session_id === id)
        check(typeof result.result === 'string' && result.result.trim(), incomplete, 502)
        resolve(result.result)
      } catch (e) { reject(e) }
    })
    if (signal.aborted) cancel()
    else child.stdin.end(text)
  })
}

function verifyDelta(bytes, id, text, result) {
  check(!isToolMarkup(result), toolOnly, 502)
  valid(bytes.length > 0 && bytes.length <= maxDelta)
  const rows = [...records(bytes, id)]
  valid(rows.every(row => ['message', 'session-meta', 'file-history-snapshot', 'reasoning',
    'context-usage', 'ai-title', 'acp-terminal-state'].includes(row.type)))
  const messages = rows.filter(row => row.type === 'message')
  valid(messages.length === 2 && messages[0].role === 'user' && messages[1].role === 'assistant')
  const [user, assistant] = messages
  valid(messages.every(m => !m.isMeta && !m.isSidechain && (!m.status || m.status === 'completed') &&
    Array.isArray(m.content) && m.content.every(c => typeof c?.text === 'string')))
  valid(user.content.length === 1 && user.content[0].type === 'input_text' && user.content[0].text.trim() === text)
  valid(assistant.content.every(c => c.type === 'output_text') &&
    assistant.content.map(x => x.text).join('\n').trim() === result.trim())
}

// The desktop doesn't participate in our locks. Let the official CLI work on
// one private snapshot with the SAME id. Only its verified append can reach
// the original. Cancellation, crashes or a concurrent edit discard the copy.
export async function resumeWorkBuddy({ home, profile, source, text, signal, authorized, run = runWorkBuddyCli }) {
  const { file, thread } = source
  const id = thread.id.slice(3)
  const projects = join(profile.config, 'projects')
  // CodeBuddy derives its project directory from process.cwd(), which resolves
  // aliases such as /var -> /private/var on macOS.
  const cwd = realpathSync.native(thread.cwd)
  valid(cwd.startsWith('/') && cwd !== '/')
  const folder = join(projects, cwd.slice(1).replaceAll('/', '-'))
  for (const path of [projects, folder]) privateDirectory(path)
  const stage = join(folder, basename(file))
  const { data, stat } = readFile(file, maxHistory)
  let lastRole
  for (const row of records(data, id)) {
    if (row.type === 'message' && !row.isMeta && !row.isSidechain) lastRole = row.role
  }
  check(lastRole === 'assistant', '上轮对话尚未完整结束，请先在 WorkBuddy 桌面确认', 409)

  function recheck() {
    check(!signal.aborted && authorized() && profile.ready(), '续聊已停止或授权已失效', 409)
    const current = workBuddySource(home, thread.id)
    check(current.file === file && current.thread.control === 'direct' &&
      current.thread.writeVersion === thread.writeVersion, conflict, 409)
  }
  recheck()
  // Exclusive creation also protects against another DevLauncher instance.
  let stageFd
  try { stageFd = openSync(stage, 'wx', 0o600) }
  catch (e) {
    if (e.code === 'EEXIST') throw new Problem('此会话已被另一任务占用，请在 Mac 检查远程服务', 409)
    throw e
  }
  try {
    try { writeFileSync(stageFd, data) } finally { closeSync(stageFd) }
    const result = await run({ profile, id, cwd, text, signal })
    const candidate = readFile(stage, data.length + maxDelta).data
    valid(candidate.subarray(0, data.length).equals(data))
    const delta = candidate.subarray(data.length)
    verifyDelta(delta, id, text, result)
    const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      recheck()
      const live = fstatSync(fd)
      check(live.isFile() && live.nlink === 1 && live.ino === stat.ino && live.dev === stat.dev &&
        live.size === data.length && live.mtimeMs === stat.mtimeMs && live.ctimeMs === stat.ctimeMs, conflict, 409)
      // One append, no truncation or replacement of the desktop's file.
      check(writeSync(fd, delta) === delta.length, '会话写入未完成，请在 Mac 检查磁盘和历史记录', 500)
      fsyncSync(fd)
    } finally { closeSync(fd) }
  } finally { unlinkSync(stage) }
}
