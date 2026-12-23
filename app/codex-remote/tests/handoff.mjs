// Two independent stdio app-servers share only a temporary Codex home.
// The phone must release its writer automatically, even while the service stays up.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const home = mkdtempSync(join(realpathSync(tmpdir()), 'codex-handoff-'))
const cwd = join(home, 'workspace')
process.env.CODEX_HOME = home
const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, TMPDIR: home, NO_PROXY: '127.0.0.1,localhost', no_proxy: '*' }
const clients = []
let replies = 0
let lastInputs
let hold = false
let streaming = 0
let deferred
const server = createServer(async (req, res) => {
  if (!req.url.endsWith('/responses')) { res.writeHead(404); res.end(); return }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  lastInputs = JSON.parse(Buffer.concat(chunks).toString()).input
  const id = 'reply' + ++replies
  const item = { type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  if (hold) {
    res.write(': streaming\n\n')
    streaming++
    res.on('close', () => { streaming-- })
    return
  }
  if (deferred) {
    res.write(': waiting\n\n')
    await deferred.promise
  }
  for (const payload of [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, output: [item], status: 'completed' } },
  ]) res.write('data: ' + JSON.stringify(payload) + '\n\n')
  res.end()
})

async function until(fn, hint) {
  const deadline = performance.now() + 16000
  do {
    if (await fn()) return
    await delay(30)
  } while (performance.now() < deadline)
  assert.fail(hint)
}

function finishedTurns(rpc) {
  const turns = []
  rpc.on('notification', ({ method, params }) => {
    if (method === 'turn/completed') turns.push({ ...params, at: performance.now() })
  })
  return async threadId => {
    await until(() => turns.length, 'turn did not finish against the mock model')
    const { threadId: id, turn, at } = turns.shift()
    assert.equal(id, threadId)
    assert.equal(turn.status, 'completed', turn.error?.message)
    return at
  }
}

try {
  mkdirSync(cwd)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  writeFileSync(join(home, 'config.toml'), [
    'model_provider="handoff_mock"', 'model="gpt-5.4"', 'cli_auth_credentials_store="file"',
    'features.plugins=false', 'features.apps=false', 'features.hooks=false',
    'skills.bundled.enabled=false', 'web_search="disabled"',
    '[model_providers.handoff_mock]', 'name="handoff_mock"',
    'base_url="http://127.0.0.1:' + server.address().port + '/v1"',
    'wire_api="responses"', 'supports_websockets=false', 'request_max_retries=0', 'stream_max_retries=0',
  ].join('\n'))
  const { findCli, Rpc } = await import('../server/protocol.mjs')
  const { Bridge } = await import('../server/bridge.mjs')
  const { workspace } = await import('../server/workspace.mjs')
  const { writerLocks } = await import('../server/catalog.mjs')
  const bin = findCli()
  const phone = new Rpc(bin, null, { cwd, env })
  clients.push(phone)
  await phone.initialize()
  let phoneDone
  const createWriter = phone.createWriter
  phone.createWriter = () => {
    const writer = createWriter()
    const call = writer.call.bind(writer)
    writer.call = async (method, ...args) => {
      const r = await call(method, ...args)
      if (method === 'thread/start' || method === 'thread/resume') assert.equal(r.modelProvider, 'handoff_mock')
      return r
    }
    clients.push(writer)
    phoneDone = finishedTurns(writer)
    return writer
  }
  const device = { readOnly: false, projects: [cwd] }
  const threads = []
  let detectLocks = true
  const bridge = new Bridge(phone, () => ({
    projects: [{ cwd, name: 'test' }], threads: structuredClone(threads),
    locked: detectLocks ? writerLocks(home) : new Set(),
  }))
  const { threadId, userMessageId } = await bridge.act(device, 'send', { cwd, text: 'phone creates' })
  assert.ok(userMessageId)
  const unloaded = async rpc => !(await rpc.call('thread/loaded/list', {}, 1000)).data.includes(threadId)
  threads.push({ id: threadId, cwd, projectCwd: cwd, status: 'completed', updatedAt: Date.now() })
  const elapsed = []
  for (const text of ['phone creates', 'phone resumes']) {
    if (elapsed.length) {
      const sent = await bridge.act(device, 'send', { threadId, text })
      assert.equal(sent.threadId, threadId)
    }
    const finished = await phoneDone(threadId)
    await until(() => !bridge.sessions.has(threadId) && !bridge.changing.has(threadId), 'phone did not unsubscribe')
    const history = await bridge.history(device, threadId)
    assert(history.items.some(item => item.kind === 'user' && item.text === text))
    if (!elapsed.length) assert.equal(history.items.find(item => item.kind === 'user').userMessageId, userMessageId)
    assert(await unloaded(phone), 'reading history reacquired the thread')
    assert.equal(bridge.writers.size, 0)
    const desktop = new Rpc(bin, null, { cwd, env })
    clients.push(desktop)
    await desktop.initialize()
    const desktopDone = finishedTurns(desktop)
    const { thread } = await desktop.call('thread/resume', { threadId, excludeTurns: true })
    assert.equal(thread.id, threadId)
    assert.equal(thread.canAcceptDirectInput, true)
    elapsed.push(Math.round(performance.now() - finished))
    await desktop.call('turn/start', { threadId, input: [{ type: 'text', text: 'desktop', text_elements: [] }] })
    await desktopDone(threadId)
    await desktop.finish()
  }
  assert(replies >= 4)
  assert(elapsed.every(ms => ms <= 3000), 'Desktop handoff exceeded 3s (ms): ' + elapsed.join(', '))
  console.log('PASS stdio handoff: create / history / desktop send / resume / repeat (ms):', elapsed)

  // Two simultaneous shared turns, started and controlled from opposite sides.
  const local = workspace(bridge, () => {})
  const shared = async (path, body) => {
    const result = await local({ path, body, controlId: 1 })
    assert.equal(result.status, 200, result.error)
    return result.data
  }
  hold = true
  const a = await bridge.act(device, 'send', { threadId, text: 'stop only this turn' })
  const b = await shared('send', { cwd, text: 'keep running' })
  await until(() => streaming === 2, 'both tasks should reach the mock model')
  const first = bridge.sessions.get(a.threadId)
  const second = bridge.sessions.get(b.threadId)
  assert.notEqual(first.rpc, second.rpc)
  const onMac = (await shared('state')).threads.find(t => t.id === a.threadId)
  const onPhone = (await bridge.state(device)).threads.find(t => t.id === b.threadId)
  assert.equal(onMac.control, 'direct')
  assert.equal(onPhone.control, 'direct')
  assert.equal(onMac.turnId, first.turnId)
  assert.equal(onPhone.turnId, second.turnId)
  assert((await shared('thread?id=' + a.threadId)).items.some(item => item.text === 'stop only this turn'))
  await shared('send', { threadId: a.threadId, turnId: onMac.turnId, text: 'from local window' })
  await shared('interrupt', { threadId: a.threadId, turnId: onMac.turnId })
  await until(() => bridge.writers.size === 1 && !bridge.changing.has(a.threadId), 'stopped task kept writer')
  assert.equal(bridge.sessions.get(b.threadId), second)
  const desktop = new Rpc(bin, null, { cwd, env })
  clients.push(desktop)
  await desktop.initialize()
  const resumed = await desktop.call('thread/resume', { threadId: a.threadId, excludeTurns: true })
  assert.equal(resumed.thread.canAcceptDirectInput, true)
  assert.equal(resumed.thread.id, a.threadId)
  await desktop.finish()
  assert.equal(second.status, 'active')
  await bridge.act(device, 'send', { threadId: b.threadId, turnId: onPhone.turnId, text: 'additional instruction' })
  await bridge.act(device, 'interrupt', { threadId: b.threadId, turnId: onPhone.turnId })
  await until(() => !bridge.writers.size && !bridge.changing.size, 'second task kept writer')
  console.log('PASS live steering and stop both ways, independent native resume')

  hold = false
  const owner = new Rpc(bin, null, { cwd, env })
  clients.push(owner)
  await owner.initialize()
  const ownerDone = finishedTurns(owner)
  const existing = await owner.call('thread/resume', { threadId, excludeTurns: true })
  assert(existing.thread.canAcceptDirectInput)
  await owner.call('turn/start', { threadId, input: [{ type: 'text', text: 'desktop stays open', text_elements: [] }] })
  await ownerDone(threadId)
  const before = replies
  const control = async () => (await bridge.state(device)).threads.find(t => t.id === threadId).control
  assert.equal(await control(), 'queue')
  const queued = await bridge.act(device, 'send', { threadId, text: 'phone while desktop open', queue: true })
  assert(queued.queueId)
  await ownerDone(threadId)
  assert.equal(replies, before + 1)
  assert.equal(bridge.writers.size, 0)

  deferred = Promise.withResolvers()
  const active = await owner.call('turn/start', { threadId, input: [{ type: 'text', text: 'desktop is busy', text_elements: [] }] })
  await until(() => replies === before + 2, 'desktop did not start its next turn')
  Object.assign(threads[0], { status: 'active', turnId: active.turn.id })
  const data = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const next = await bridge.act(device, 'send', { threadId, text: 'phone during desktop task', queue: true,
    files: [{ name: 'shot.png', data }] })
  assert.equal((await bridge.history(device, threadId)).items.find(item => item.id === next.queueId)?.text,
    '排队中 · phone during desktop task\n[图片]')
  const pending = (await owner.call('thread/queue/list', { threadId })).data.find(q => q.id === next.queueId)
  assert.equal(pending.input[1].url, data)
  assert.equal(replies, before + 2)
  deferred.resolve()
  deferred = undefined
  await ownerDone(threadId)
  await ownerDone(threadId)
  assert.equal(replies, before + 3)
  assert(lastInputs.findLast(item => item.role === 'user').content.some(c => c.type === 'input_image' && c.image_url === data))

  // A stale snapshot shows an idle unlocked conversation. Resume now fails
  // with Codex's actual writer conflict, before any turn has been submitted.
  Object.assign(threads[0], { status: 'completed', turnId: undefined })
  detectLocks = false
  assert.equal(await control(), 'direct')
  const raced = await bridge.act(device, 'send', { threadId, text: 'phone after race', queueIfLocked: true })
  assert(raced.queueId)
  await ownerDone(threadId)
  assert.equal(replies, before + 4)
  assert.equal((await owner.call('thread/queue/list', { threadId })).data.length, 0)
  const history = await bridge.history(device, threadId)
  assert.ok(queued.userMessageId)
  assert.equal(history.items.find(item => item.text === 'phone while desktop open')?.userMessageId, queued.userMessageId)
  for (const text of ['phone while desktop open', 'phone during desktop task\n[图片]', 'phone after race']) {
    assert.equal(history.items.filter(item => item.kind === 'user' && item.text === text).length, 1)
  }
  detectLocks = true
  assert.equal(await control(), 'queue')
  await owner.finish()
  assert.equal(await control(), 'direct')
  console.log('PASS desktop stays open: idle / busy / writer race, original thread, one turn per message')
} finally {
  deferred?.resolve()
  server.close()
  server.closeAllConnections()
  await Promise.all(clients.map(async rpc => {
    const child = rpc.child
    const exit = child.pid && child.exitCode == null && !child.signalCode ? once(child, 'exit') : null
    rpc.close()
    await exit
  }))
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
}
