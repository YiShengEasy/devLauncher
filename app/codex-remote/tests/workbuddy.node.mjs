import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { WorkBuddy } from '../server/workbuddy.mjs'
import { runWorkBuddyCli } from '../server/workbuddy-cli.mjs'
import { cliVersion, workBuddyRuntime } from '../server/workbuddy-runtime.mjs'
import { fixture, jsonl, question } from './workbuddy-fixture.mjs'

// Exercise the production spawn/stdio boundary with a disposable, offline CLI.
// It has only the private test profile and the same working directory as its thread.
const fakeCli = String.raw`
  const fs = require('node:fs')
  const { join } = require('node:path')
  const args = process.argv.slice(2)
  const text = fs.readFileSync(0, 'utf8')
  const id = args[args.indexOf('--resume') + 1]
  const projects = join(process.env.CODEBUDDY_CONFIG_DIR, 'projects')
  const dir = join(projects, process.cwd().slice(1).replaceAll('/', '-'))
  const file = join(dir, id + '.jsonl')
  const info = fs.lstatSync(file)
  fs.writeFileSync(join(process.env.TMPDIR, 'call.json'), JSON.stringify({
    args, text, cwd: process.cwd(), files: fs.readdirSync(dir), regular: info.isFile(),
    inode: info.ino, mode: info.mode & 0o777, before: fs.readFileSync(file,'utf8')
  }))
  const rows = [
    { type: 'message', role: 'user', sessionId: id, content: [{ type: 'input_text', text }] },
    { type: 'file-history-snapshot' }, { type: 'session-meta', sessionId: id },
    { type: 'reasoning', sessionId: id, content: 'PRIVATE' },
    { type: 'message', role: 'assistant', status: 'completed', sessionId: id, content: [{ type: 'output_text', text: '已收到' }] }
  ]
  fs.appendFileSync(file, rows.map(row => JSON.stringify(row) + '\n').join(''))
  const result = { type: 'result', subtype: 'success', is_error: false, session_id: id, result: '已收到' }
  console.log(JSON.stringify({ type: 'system', text: 'PRIVATE' }))
  console.log(JSON.stringify({ type: 'assistant', text: 'PRIVATE' }))
  switch (process.env.SCENARIO) {
    case 'expired': console.error('Authentication required. Please use /login. PRIVATE'); process.exit(0)
    case 'failed': console.error('PRIVATE'); process.exit(1)
    case 'hang': setTimeout(() => {}, 5000); break
    case 'wrong': result.session_id = 'other'; break
    case 'truncated': process.stdout.write(JSON.stringify(result).slice(0, -2)); return
    case 'duplicate': console.log(JSON.stringify(result)); break
    case 'missing': return
    case 'stream-error': console.log(JSON.stringify({ type: 'error', error: 'PRIVATE' })); break
    case 'rejected': result.is_error = true; result.errors = ['PRIVATE']; break
    case 'large': {
      // Simulate the old CLI exiting with only a pipe buffer of the history.
      if (args[args.indexOf('--output-format') + 1] !== 'stream-json') {
        process.stdout.write('[' + ' '.repeat(131071))
        return
      }
      const bytes = Buffer.from(JSON.stringify(result))
      const cut = bytes.indexOf('已') + 1
      process.stdout.write(bytes.subarray(0, cut))
      setTimeout(() => process.stdout.write(bytes.subarray(cut)), 5)
      return
    }
  }
  console.log(JSON.stringify(result))
`

function answer(sessionId, text = 'OK') {
  return { type: 'message', sessionId, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }
}

function setup(t, run) {
  const data = fixture(t)
  const target = data.add()
  appendFileSync(target.file, jsonl([answer(target.id)]))
  const before = readFileSync(target.file, 'utf8')
  const profile = workBuddyRuntime(data.home)
  profile.prepare()
  const pkg = dirname(dirname(profile.script))
  for (const dir of ['dist', 'bin']) mkdirSync(join(pkg, dir), { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@tencent-ai/codebuddy-code', version: cliVersion }))
  for (const file of ['codebuddy.js', 'codebuddy-headless.js']) writeFileSync(join(pkg, 'dist', file), '')
  writeFileSync(profile.script, fakeCli)
  profile.confirm()
  const bridge = new WorkBuddy({ home: data.home, profile, run })
  const device = { id: 'test', createdAt: Date.now(), projects: [], workbuddy: true, readOnly: false }
  const history = (d = device) => bridge.history(d, target.threadId)
  const body = { threadId: target.threadId, writeVersion: history().thread.writeVersion, text: '后台续聊' }
  const send = (overrides, d = device) => bridge.act(d, 'send', { ...body, ...overrides })
  const staged = join(profile.config, 'projects', realpathSync.native(data.workspace).slice(1).replaceAll('/', '-'), basename(target.file))
  const unchanged = () => {
    assert.equal(readFileSync(target.file, 'utf8'), before)
    assert.ok(!existsSync(staged))
  }
  t.after(() => bridge.close())
  return { ...data, ...target, bridge, device, before, profile, body, history, send, staged, unchanged }
}

async function settled(bridge) {
  const signal = AbortSignal.timeout(5000)
  while (bridge.pending) await once(bridge, 'change', { signal })
}

test('CLI receives one private snapshot and a stdin prompt, appends only a verified turn to the same file', async t => {
  const { add, file, id, threadId, workspace, profile, before, bridge, body, history, send, staged } = setup(t)
  const sibling = add()
  const other = readFileSync(sibling.file)
  const original = statSync(file)
  const text = '检查 --resume 参数与引号 "中文"\n换一行'
  assert.equal(send({ text }).threadId, threadId)
  assert.equal(bridge.pending, 1)
  assert.equal(history().thread.status, 'active')
  await settled(bridge)
  const call = JSON.parse(readFileSync(join(profile.env.TMPDIR, 'call.json'), 'utf8'))
  assert.deepEqual(call.args.slice(0, -1), ['--print', '--output-format', 'stream-json', '--resume', id, '--tools', '',
    '--strict-mcp-config', '--setting-sources', 'user', '--permission-mode', 'dontAsk', '--append-system-prompt'])
  assert.match(call.args.at(-1), /最终答复/)
  assert.equal(call.text, text)
  assert.equal(statSync(call.cwd).ino, statSync(workspace).ino)
  assert.equal(call.before, before)
  assert.equal(call.regular, true)
  assert.equal(call.mode, 0o600)
  assert.notEqual(call.inode, original.ino)
  assert.deepEqual(call.files, [basename(file)])
  assert.equal(statSync(file).ino, original.ino)
  assert.ok(readFileSync(file, 'utf8').startsWith(before))
  assert.deepEqual(readFileSync(sibling.file), other)
  assert.ok(!existsSync(staged))
  const page = history()
  assert.equal(page.thread.id, threadId)
  assert.notEqual(page.thread.writeVersion, body.writeVersion)
  assert.deepEqual(page.items.map(i => i.text), ['Hello', 'OK', text, '已收到'])
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE/)
  assert.throws(() => send(), { status: 409 })
})

test('requires a current, unrestricted personal grant, direct thread, matching version and plain text', t => {
  const { device, bridge, send, history, profile, db, source, unchanged } = setup(t)
  for (const invalid of [{ workbuddy: false }, { guest: true }, { projects: ['/one'] }, { revoked: true }, { createdAt: 0 }]) {
    const other = { ...device, ...invalid }
    assert.throws(() => bridge.state(other), { status: 404 })
    assert.throws(() => history(other), { status: 404 })
    assert.throws(() => send({}, other), { status: 404 })
  }
  const view = { ...device, readOnly: true }
  assert.equal(history(view).thread.control, 'view')
  assert.throws(() => send({}, view), { status: 403 })
  for (const text of [' /login', '!whoami', '<system-reminder>', '看 @./file', '读 @~/file', '@/private/file',
    '引用 @folder/file', '请看 @README.md', 'a\0b', ' ', 'a'.repeat(8001), {}]) assert.throws(() => send({ text }), { status: 400 })
  for (const extra of [{ files: [] }, { cwd: '/tmp' }, { model: 'other' }, { turnId: 'other' }]) {
    assert.throws(() => send(extra), { status: 400 })
  }
  assert.throws(() => send({ threadId: 'wb:../file' }), { status: 404 })
  assert.throws(() => send({ writeVersion: undefined }), { status: 409 })
  db.exec("UPDATE sessions SET status='running'")
  assert.throws(() => send({ writeVersion: source().thread.writeVersion }), { status: 409 })
  profile.clear()
  assert.equal(bridge.state(device).ready, false)
  assert.throws(() => send(), { status: 409 })
  unchanged()
})

// These injected runners complete after a yield, even if a cancellation or
// a desktop edit raced the final response. No sleeps or real credentials.
function stageReply({ id, text }, file) {
  appendFileSync(file, jsonl([question(id, text), answer(id)]))
  return 'OK'
}

test('concurrent sends and a second service instance cannot take the writer or remove its lock', async t => {
  const f = setup(t, args => stageReply(args, f.staged))
  const { bridge, home, profile, send, device, body, staged, history } = f
  const another = new WorkBuddy({ home, profile })
  t.after(() => another.close())
  send()
  assert.throws(() => send(), { status: 409 })
  another.act(device, 'send', body)
  assert.ok(existsSync(staged))
  await Promise.all([settled(another), settled(bridge)])
  assert.equal(another.pending, 0)
  assert.equal(history().thread.status, 'completed')
  assert.deepEqual(history().items.map(i => i.text), ['Hello', 'OK', body.text, 'OK'])
  assert.ok(!existsSync(staged))
})

test('a concurrent desktop write wins, and a private error never becomes a transcript entry', async t => {
  const f = setup(t, args => stageReply(args, f.staged))
  const { bridge, send, file, before, id, staged, history, device } = f
  send()
  const desktop = jsonl([question(id, '桌面提问'), answer(id, '桌面回复')])
  appendFileSync(file, desktop)
  await settled(bridge)
  assert.equal(readFileSync(file, 'utf8'), before + desktop)
  assert.ok(!existsSync(staged))
  assert.equal(history().thread.status, 'failed')
  assert.equal(history().items.at(-1).kind, 'error')
  assert.equal(history({ ...device, id: 'another' }).items.at(-1).text, '桌面回复')
})

test('a desktop task becoming active without a new message also invalidates a pending write', async t => {
  const f = setup(t, args => stageReply(args, f.staged))
  f.send()
  f.db.exec("UPDATE sessions SET status='running'")
  await settled(f.bridge)
  assert.equal(f.history().thread.control, 'view')
  assert.equal(f.history().thread.status, 'active')
  f.unchanged()
})

test('incomplete and mixed-session histories are rejected before starting the CLI', async t => {
  let calls = 0
  const { id, file, before, bridge, source, send, staged } = setup(t, () => { calls++ })
  for (const suffix of [jsonl([question(id, 'waiting')]), jsonl([answer('another'), answer(id)]), '{"partial":']) {
    writeFileSync(file, before + suffix)
    send({ writeVersion: source().thread.writeVersion })
    await settled(bridge)
    assert.equal(calls, 0)
    assert.ok(!existsSync(staged))
    assert.equal(readFileSync(file, 'utf8'), before + suffix)
  }
})

test('interrupt is bound to the originating device and exact turn, even after CLI output is ready', async t => {
  const f = setup(t, args => stageReply(args, f.staged))
  const { bridge, send, history, device, threadId, unchanged } = f
  send()
  const other = { ...device, id: 'other' }
  const turnId = history().thread.turnId
  assert.ok(turnId)
  assert.equal(history(other).thread.turnId, undefined)
  assert.throws(() => bridge.act(other, 'interrupt', { threadId, turnId }), { status: 409 })
  assert.throws(() => bridge.act(device, 'interrupt', { threadId, turnId: 'old' }), { status: 409 })
  bridge.act(device, 'interrupt', { threadId, turnId })
  await settled(bridge)
  assert.equal(history().thread.status, 'interrupted')
  unchanged()
})

test('revocation and permission changes are checked again just before appending', async t => {
  const f = setup(t, args => stageReply(args, f.staged))
  const { bridge, send, device, unchanged } = f
  send()
  device.readOnly = true
  await settled(bridge)
  unchanged()
  device.readOnly = false
  send()
  device.revoked = true
  bridge.revoke(device)
  await settled(bridge)
  unchanged()
})

test('rejects edits to the snapshot, mismatched IDs, hidden messages, extra records and diverging results', async t => {
  const { staged, device, bridge, history, send, unchanged } = setup(t)
  const changes = [
    rows => { rows[1].sessionId = 'other' },
    rows => { rows[0].content[0].text = 'other' },
    rows => { rows[1].content[0].text = 'other' },
    rows => { rows[1].content.push({ type: 'tool_call', text: 'unexpected' }) },
    rows => { rows[0].isMeta = true },
    rows => { rows[1].isSidechain = true },
    rows => { rows[1].status = 'failed' },
    rows => rows.push({ type: 'function_call' }),
    rows => rows.push({ type: 'session-meta', sessionId: 'other' }),
    rows => rows.push(rows[1]),
    () => writeFileSync(staged, 'rewritten\n'),
  ]
  for (const mutate of changes) {
    bridge.run = ({ id, text }) => {
      const rows = [question(id, text), answer(id)]
      mutate(rows)
      appendFileSync(staged, jsonl(rows))
      return 'OK'
    }
    send()
    await settled(bridge)
    assert.equal(history().thread.status, 'failed', String(mutate))
    unchanged()
  }
  bridge.revoke(device)
  assert.equal(history().items.length, 2)
})

const rawCall = '<tool_calls:6124c78e><tool_call:6124c78e>Read<arg_key:6124c78e>file_path</arg_key:6124c78e>' +
  '<arg_value:6124c78e>PRIVATE</arg_value:6124c78e></tool_call:6124c78e></tool_calls:6124c78e>'

test('a successful CLI result containing only a tool request never commits or reports completion', async t => {
  const f = setup(t, ({ id, text }) => {
    appendFileSync(f.staged, jsonl([question(id, text), answer(id, rawCall)]))
    return rawCall
  })
  f.send()
  await settled(f.bridge)
  const page = f.history()
  assert.equal(page.thread.status, 'failed')
  assert.equal(page.items.at(-1).kind, 'error')
  assert.match(page.items.at(-1).text, /没有生成最终答复/)
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE/)
  f.unchanged()
})

test('old tool-only replies mark the open thread and dashboard failed until a real new answer arrives', async t => {
  const f = setup(t, args => stageReply(args, f.staged))
  appendFileSync(f.file, jsonl([question(f.id, 'read'), answer(f.id, rawCall)]))
  const prior = readFileSync(f.file, 'utf8')
  const view = f.history()
  assert.equal(view.thread.status, 'failed')
  assert.equal(view.items.at(-1).kind, 'info')
  assert.equal(f.bridge.state(f.device).threads[0].status, 'failed')
  f.send({ writeVersion: view.thread.writeVersion })
  assert.equal(f.history().thread.status, 'active')
  await settled(f.bridge)
  assert.equal(f.bridge.state(f.device).threads[0].status, 'completed')
  assert.equal(f.history().items.at(-1).text, 'OK')
  assert.ok(readFileSync(f.file, 'utf8').startsWith(prior))
})

test('long WorkBuddy history accepts only the new streamed result across a split UTF-8 character', async t => {
  const { file, id, before, bridge, profile, history, send, staged } = setup(t)
  profile.env.SCENARIO = 'large'
  const prior = before + jsonl(Array.from({ length: 5 }, () => ({
    type: 'file-history-snapshot', sessionId: id, extra: 'x'.repeat(900000),
  })))
  writeFileSync(file, prior)
  send({ writeVersion: history().thread.writeVersion })
  await settled(bridge)
  assert.equal(history().thread.status, 'completed')
  assert.deepEqual(history().items.map(i => i.text), ['Hello', 'OK', '后台续聊', '已收到'])
  assert.ok(readFileSync(file, 'utf8').startsWith(prior))
  assert.ok(!existsSync(staged))
})

for (const scenario of ['wrong', 'failed', 'expired', 'hang', 'truncated', 'duplicate', 'missing', 'stream-error', 'rejected']) {
  test('CLI failure leaves original intact and cleans staged data: ' + scenario, async t => {
    const { bridge, profile, send, unchanged, history } = setup(t)
    profile.env.SCENARIO = scenario
    if (scenario === 'hang') bridge.run = args => runWorkBuddyCli({ ...args, timeout: 120 })
    send()
    await settled(bridge)
    const page = history()
    assert.equal(page.thread.status, 'failed')
    assert.equal(page.items.at(-1).kind, 'error')
    assert.doesNotMatch(JSON.stringify(page), /PRIVATE/)
    assert.equal(profile.ready(), scenario !== 'expired')
    if (scenario === 'expired') assert.match(page.items.at(-1).text, /重新登录/)
    if (scenario === 'hang') assert.match(page.items.at(-1).text, /超时/)
    if (['truncated', 'duplicate', 'missing'].includes(scenario)) assert.match(page.items.at(-1).text, /结果不完整/)
    unchanged()
  })
}
