import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

export class Problem extends Error {
  constructor(message, status = 400) { super(message); this.status = status }
}
export function check(condition, message, status) {
  if (!condition) throw new Problem(message, status)
}

export function changeText(changes = []) {
  return changes.map(c => [c.path, c.diff].join('\n')).join('\n\n')
}

function clip(text = '', max = 65536) {
  return text.length > max ? text.slice(0, max) + '\n…（内容过长，已截断）' : text
}

// Keep a positive list. Raw rollout records can include system instructions,
// private reasoning, tool plumbing and binary data that don't belong in chat.
export function present(item) {
  const { type, id, status } = item
  const row = (kind, text, detail) => ({ id, kind, text: clip(text), detail: detail ? clip(detail) : undefined, status })
  switch (type) {
    case 'userMessage': {
      const user = row('user', item.content.map(c => c.type === 'text' ? c.text :
        c.type === 'image' || c.type === 'localImage' ? '[图片]' : c.name || '[附件]').join('\n'))
      if (typeof item.clientId === 'string' && item.clientId) user.userMessageId = item.clientId
      return user
    }
    case 'agentMessage': return row('assistant', item.text)
    case 'plan': return row('info', item.text)
    case 'commandExecution': return row('command', item.command, item.aggregatedOutput)
    case 'fileChange': return row('file', item.changes.map(c => c.path).join('\n'), changeText(item.changes))
    case 'webSearch': return row('tool', '搜索网页')
    case 'mcpToolCall':
    case 'dynamicToolCall':
    case 'collabAgentToolCall':
      return row('tool', [item.server, item.tool].filter(Boolean).join(' · ') || '工具调用')
    default: return null
  }
}

export function makePrompt({ method, id, params: p }, item) {
  const prompt = { id: randomUUID(), threadId: p.threadId, kind: 'approval', title: '', detail: '' }
  const details = [p.reason, p.cwd]
  switch (method) {
    case 'item/commandExecution/requestApproval':
      prompt.title = p.networkApprovalContext ? '允许本次网络访问？' :
        p.kind === 'writeStdin' ? '允许向正在运行的命令写入内容？' : '允许执行这条命令？'
      prompt.blocked = !(p.command || item?.command || p.networkApprovalContext) ||
        !!(p.availableDecisions && !p.availableDecisions.includes('accept'))
      details.push(p.command || item?.command, p.networkApprovalContext, p.additionalPermissions)
      break
    case 'item/fileChange/requestApproval':
      prompt.title = p.grantRoot ? '允许在本会话期间写入此目录？' : '允许修改文件？'
      prompt.blocked = !(p.grantRoot || item?.changes?.length)
      prompt.session = !!p.grantRoot
      details.push(p.grantRoot, changeText(item?.changes))
      break
    case 'item/permissions/requestApproval':
      prompt.title = '允许本轮使用这些权限？'
      details.push(p.permissions)
      break
    case 'item/tool/requestUserInput':
      prompt.kind = 'input'
      prompt.title = '需要你的答复'
      prompt.questions = p.questions
      break
    default: return null
  }
  prompt.detail = details.filter(Boolean).map(x => typeof x === 'string' ? x : JSON.stringify(x, null, 2)).join('\n')
  return { prompt, id, method, params: p }
}

export function answer({ prompt, method, params }, body) {
  if (prompt.kind === 'input') {
    const answers = Object.create(null)
    for (const { id } of prompt.questions) {
      const values = body.answers?.[id]
      check(Array.isArray(values) && values.length > 0 && values.length <= 20 &&
        values.every(s => typeof s === 'string' && s.trim().length && s.length <= 12000), '请回答全部问题')
      answers[id] = { answers: values }
    }
    return { answers }
  }
  check(typeof body.approve === 'boolean', '请选择允许或拒绝')
  check(!body.approve || !prompt.blocked, '无法核对完整操作，请在电脑处理', 409)
  if (method === 'item/permissions/requestApproval') {
    return { permissions: body.approve ? params.permissions : {}, scope: 'turn' }
  }
  const choices = params.availableDecisions
  const decision = body.approve ? 'accept' : (choices && !choices.includes('decline') ? 'cancel' : 'decline')
  check(!choices || choices.includes(decision), '该操作需在电脑上确认', 409)
  return { decision }
}

export function userInput({ text = '', files = [] }, { imagesOnly = false } = {}) {
  check(typeof text === 'string' && text.length <= 64000, '消息过长')
  check(Array.isArray(files) && files.length <= 10, '一次最多上传 10 个附件')
  check(text.trim() || files.length, '消息不能为空')
  let total = 0
  const decoded = files.map(f => {
    check(typeof f?.name === 'string' && typeof f.data === 'string', '附件格式无效')
    const m = /^data:([a-zA-Z0-9.+/-]*);base64,/.exec(f.data)
    check(m, '请使用 Base64 附件')
    const bytes = Buffer.from(f.data.slice(m[0].length), 'base64')
    total += bytes.length
    check(bytes.length && total <= 8 * 1024 * 1024, '附件为空或总大小超过 8 MB')
    const name = basename(f.name).replace(/[^\p{Letter}\p{Number}_.-]/gu, '_').slice(-72)
    return { name, bytes, image: /^image\/(png|jpeg|webp|gif)$/i.test(m[1]) ? f.data : null }
  })
  // Temporary file paths can expire before a desktop writer drains its queue.
  if (imagesOnly) check(decoded.every(f => f.image), '排队时仅支持 PNG、JPEG、WebP 和 GIF 图片。', 409)
  const input = []
  let folder
  for (const [i, f] of decoded.entries()) {
    if (f.image) {
      input.push({ type: 'image', url: f.image })
      continue
    }
    // Private temporary files, no caller-supplied paths, never in a repository.
    if (!folder) {
      folder = mkdtempSync(join(tmpdir(), 'codex-remote-'))
      setTimeout(() => {
        try { rmSync(folder, { recursive: true, force: true }) } catch { /* OS temp cleanup */ }
      }, 3600_000).unref()
    }
    const path = join(folder, i + '-' + f.name)
    writeFileSync(path, f.bytes, { mode: 0o600, flag: 'wx' })
    text += '\n手机附件（临时文件） ' + path
  }
  if (text.trim()) input.unshift({ type: 'text', text: text.trim(), text_elements: [] })
  return input
}
