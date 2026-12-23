import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { Bridge } from '../server/bridge.mjs'
import { workspace } from '../server/workspace.mjs'
import { codexEnvironment } from '../server/protocol.mjs'
import { userInput, present } from '../server/messages.mjs'

const device = { projects: [process.cwd()], readOnly: false }
const catalog = () => ({
  projects: [{ cwd: process.cwd(), name: 'A', projectId: 'p' }, { cwd: '/other', name: 'B' }],
  threads: [{ projectCwd: '/other', cwd: '/other', id: 'outside', updatedAt: 2, status: 'active' },
    ...['desktop', 'idle'].map(id => ({ id, cwd: process.cwd(), projectCwd: process.cwd(), updatedAt: 1,
      status: id === 'idle' ? 'completed' : 'active', turnId: id === 'idle' ? undefined : 'live' }))],
})
class Fake extends EventEmitter {
  mode = 'local'
  sent = []
  write(packet) { this.sent.push(packet) }
  async call(method, p) {
    this.sent.push({ method, p })
    switch (method) {
      case 'model/list': return { data: [{ model: 'm', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] }
      case 'thread/loaded/list': return { data: ['desktop'] }
      case 'thread/read': return { thread: {} }
      case 'thread/start':
      case 'thread/resume': return { thread: { id: p.threadId ?? 'new', cwd: process.cwd(), canAcceptDirectInput: true,
        status: { type: p.threadId === 'desktop' ? 'active' : 'idle' } } }
      case 'thread/turns/list': return { data: [{ id: 'live', status: 'inProgress' }] }
      case 'turn/start': return { turn: { id: 'turn1' } }
      case 'thread/queue/list':
      case 'thread/items/list': return { data: [] }
      case 'thread/queue/add': return { queuedSubmission: { id: 'q' } }
      case 'turn/steer':
      case 'thread/unsubscribe':
      case 'turn/interrupt': return {}
      default: throw Error('unexpected ' + method)
    }
  }
}
const setup = async () => new Bridge(new Fake(), catalog).init()

test('tool events are distinct from prose, plans, and approvals on mobile', () => {
  for (const type of ['webSearch', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall']) {
    assert.equal(present({ type, id: 'a', tool: 'check' }).kind, 'tool')
  }
  assert.equal(present({ type: 'commandExecution', id: 'b', command: 'pwd' }).kind, 'command')
  assert.equal(present({ type: 'plan', id: 'c', text: 'plan' }).kind, 'info')
  assert.equal(present({ type: 'agentMessage', id: 'd', text: 'ok' }).kind, 'assistant')
})

test('device scope covers listing, reading, submitting, approving and new session paths', async () => {
  const b = await setup()
  b.rpc.emit('request', { method: 'item/fileChange/requestApproval', id: 1, params: { threadId: 'outside' } })
  const { projects, threads, requests } = await b.state(device)
  assert.deepEqual([projects.length, threads.length, requests.length], [1, 2, 0])
  await assert.rejects(b.history(device, 'outside'), { status: 404 })
  await assert.rejects(b.act(device, 'respond', { id: [...b.pending.keys()][0], approve: true }), { status: 409 })
  await assert.rejects(b.act(device, 'send', { cwd: '/other', text: 'x' }), { status: 403 })
  await assert.rejects(b.act(device, 'send', { threadId: 'outside', text: 'x' }), { status: 404 })
  for (const action of ['respond', 'interrupt', 'send']) {
    await assert.rejects(b.act({ ...device, readOnly: true }, action, {}), { status: 403 })
  }
  assert.equal(b.rpc.sent.length, 1)
})

test('foreign live turns cannot be interrupted, resumed, steered or queued implicitly', async () => {
  const b = await setup()
  const payload = { threadId: 'desktop', text: 'note' }
  for (const action of ['send', 'interrupt']) await assert.rejects(b.act(device, action, payload), { status: 409 })
  assert.equal((await b.act(device, 'send', { ...payload, queue: true })).queued, true)
  await assert.rejects(b.act(device, 'send', { ...payload, threadId: 'idle', queue: true }), { status: 409 })
  assert.deepEqual(b.rpc.sent.map(x => x.method), ['model/list', 'thread/queue/add'])
})

test('history reads one current scope, starts independent RPCs together and keeps queue and paging semantics', async () => {
  const scopes = []
  const b = new Bridge(new Fake(), scope => {
    scopes.push(scope)
    return catalog()
  })
  const waiting = new Map()
  b.rpc.call = (method, params) => new Promise(resolve => waiting.set(method, { params, resolve }))
  const page = b.history(device, 'idle')
  await Promise.resolve()
  assert.deepEqual([...waiting.keys()].sort(), ['thread/items/list', 'thread/queue/list', 'thread/read'])
  waiting.get('thread/queue/list').resolve({ data: [
    { id: 'q1', input: [{ type: 'text', text: 'next' }] },
    { id: 'q2', input: [{ type: 'image', url: 'data:image/png;base64,AAAA' }] },
  ] })
  waiting.get('thread/read').resolve({ thread: { model: 'm', reasoningEffort: 'high' } })
  waiting.get('thread/items/list').resolve({ data: [{ item: { id: 'a', type: 'agentMessage', text: 'yes' } }], nextCursor: 'prev' })
  const result = await page
  assert.deepEqual([result.model, result.effort, result.nextCursor], ['m', 'high', 'prev'])
  assert.deepEqual(result.items.map(i => i.text), ['yes', '排队中 · next', '排队中 · [图片]'])
  waiting.clear()
  const earlier = b.history(device, 'idle', 'prev')
  await Promise.resolve()
  assert.deepEqual([...waiting.keys()], ['thread/items/list'])
  assert.equal(waiting.get('thread/items/list').params.cursor, 'prev')
  waiting.get('thread/items/list').resolve({ data: [] })
  assert.deepEqual((await earlier).items, [])
  assert.deepEqual(scopes, [{ threadId: 'idle' }, { threadId: 'idle' }])
})

test('fresh chats cannot bypass a reassignment and sending rechecks the current index', async () => {
  const scopes = []
  let moved = false
  const b = new Bridge(new Fake(), scope => {
    scopes.push(scope)
    const raw = catalog()
    if (moved) raw.threads.push({ ...raw.threads[0], id: 'new' })
    return raw
  })
  await b.act(device, 'send', { cwd: process.cwd(), text: 'start' })
  await b.history(device, 'new')
  moved = true
  const prior = b.rpc.sent.length
  await assert.rejects(b.history(device, 'new'), { status: 404 })
  await assert.rejects(b.act(device, 'send', { threadId: 'new', turnId: 'turn1', text: 'follow up' }), { status: 404 })
  assert.equal(b.rpc.sent.length, prior)
  assert.deepEqual(scopes, [{ projectsOnly: true }, ...Array(3).fill({ threadId: 'new' })])
})

test('an agent delta during a queue lookup is included in the same response', async () => {
  const b = await setup()
  await b.act(device, 'send', { threadId: 'idle', text: 'hello' })
  const params = { threadId: 'idle', turnId: 'turn1', itemId: 'm' }
  b.onEvent({ method: 'item/started', params: { ...params, item: { id: 'm', type: 'agentMessage', text: 'A' } } })
  const call = b.rpc.call.bind(b.rpc)
  let release
  b.rpc.call = (method, params) => method === 'thread/queue/list'
    ? new Promise(resolve => { release = resolve }) : call(method, params)
  const page = b.history(device, 'idle')
  await Promise.resolve()
  b.onEvent({ method: 'item/agentMessage/delta', params: { ...params, delta: 'B' } })
  release({ data: [] })
  assert.equal((await page).items[0].text, 'AB')
  assert.ok(!b.rpc.sent.some(m => m.method === 'thread/read'))
})

test('an idle foreign writer takes text via the existing queue, without exposing locks or taking control', async () => {
  const locked = new Set(['idle', 'outside'])
  const b = new Bridge(new Fake(), () => ({ ...catalog(), locked }))
  const state = await b.state(device)
  const idle = state.threads.find(t => t.id === 'idle')
  assert.equal(idle.status, 'completed')
  assert.equal(idle.control, 'queue')
  assert(!('locked' in state))
  const message = { threadId: 'idle', text: 'follow up', queue: true }
  await assert.rejects(b.act({ ...device, readOnly: true }, 'send', message), { status: 403 })
  await assert.rejects(b.act({ ...device, guest: true }, 'send', message), { status: 403 })
  await assert.rejects(b.act(device, 'send', { ...message, threadId: 'outside' }), { status: 404 })
  await assert.rejects(b.act(device, 'send', { ...message, files: [{}] }), { status: 400 })
  await assert.rejects(b.act(device, 'interrupt', { threadId: 'idle', turnId: 'fake' }), { status: 409 })
  const result = await b.act(device, 'send', message)
  assert.deepEqual(result, { threadId: 'idle', queued: true, queueId: 'q', userMessageId: b.rpc.sent[0].p.clientUserMessageId })
  assert.ok(result.userMessageId)
  assert.deepEqual(b.rpc.sent.map(m => m.method), ['thread/queue/add'])
  assert.equal(b.rpc.sent[0].p.input[0].text, message.text)
  locked.clear()
  assert.equal((await b.state(device)).threads.find(t => t.id === 'idle').control, 'direct')
  await assert.rejects(b.act(device, 'send', message), { status: 409 })
  assert.equal(b.rpc.sent.length, 1)
})

test('identical direct and follow-up sends acknowledge distinct client ids from user history', async () => {
  const b = await setup()
  const sent = await b.act(device, 'send', { threadId: 'idle', text: 'same' })
  const follow = await b.act(device, 'send', { threadId: 'idle', text: 'same', turnId: 'turn1' })
  assert.notEqual(sent.userMessageId, follow.userMessageId)
  for (const [result, method] of [[sent, 'turn/start'], [follow, 'turn/steer']]) {
    const clientId = b.rpc.sent.find(m => m.method === method).p.clientUserMessageId
    assert.ok(clientId)
    assert.equal(result.userMessageId, clientId)
    const item = { id: 'server-id', type: 'userMessage', content: [{ type: 'text', text: 'same' }], clientId }
    assert.equal(present(item).userMessageId, result.userMessageId)
    assert.equal(present(item).id, item.id)
  }
})

test('queue accepts inline images alone or with text but never temporary file references', async () => {
  const b = new Bridge(new Fake(), () => ({ ...catalog(), locked: new Set(['idle']) }))
  const image = { name: 'shot.png', data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
  const post = { threadId: 'idle', queue: true, files: [image] }
  for (const restricted of [{ readOnly: true }, { guest: true }]) {
    await assert.rejects(b.act({ ...device, ...restricted }, 'send', post), { status: 403 })
  }
  await assert.rejects(b.act(device, 'send', { ...post, files: [image, { name: 'x', data: 'data:text/plain;base64,eA==' }] }), { status: 409 })
  await assert.rejects(b.act(device, 'send', { ...post, files: Array(11).fill(image) }), { status: 400 })
  await assert.rejects(b.act(device, 'send', { ...post, files: [{ ...image, data: 'file:///tmp/shot.png' }] }), { status: 400 })
  assert.equal(b.rpc.sent.length, 0)
  assert.equal((await b.act(device, 'send', post)).queueId, 'q')
  const input = { type: 'image', url: image.data }
  assert.deepEqual(b.rpc.sent[0].p.input, [input])
  await b.act(device, 'send', { threadId: 'idle', text: 'look', queueIfLocked: true, files: [image] })
  assert.deepEqual(b.rpc.sent[1].p.input, [{ type: 'text', text: 'look', text_elements: [] }, input])
})

test('only opt-in sends can fall back on a known writer conflict before turn/start', async () => {
  for (const scenario of ['race', 'revoked', 'uncertain', 'database', 'model', 'effort', 'no opt-in', 'no ack']) {
    const b = await setup()
    const d = { ...device }
    const call = b.rpc.call.bind(b.rpc)
    b.rpc.call = async (method, params) => {
      const result = await call(method, params)
      if (method === 'thread/resume' && scenario !== 'uncertain') {
        if (scenario === 'revoked') d.revoked = true
        throw Error(scenario === 'database' ? 'database is locked' : 'thread idle already has an active writer')
      }
      if (method === 'turn/start') throw Error('already has an active writer')
      if (method === 'thread/queue/add' && scenario === 'no ack') return {}
      return result
    }
    const body = { threadId: 'idle', text: 'text', queueIfLocked: scenario !== 'no opt-in' }
    if (scenario === 'model') body.model = 'm'
    if (scenario === 'effort') body.effort = 'high'
    const send = b.act(d, 'send', body)
    if (scenario === 'race') assert.equal((await send).queueId, 'q')
    else await assert.rejects(send)
    assert.equal(b.rpc.sent.filter(m => m.method === 'thread/queue/add').length,
      ['race', 'no ack'].includes(scenario) ? 1 : 0, scenario)
  }
})

test('a local mobile writer and a shared app server keep direct control despite their lock file', async () => {
  const locked = new Set()
  const b = new Bridge(new Fake(), () => ({ ...catalog(), locked }))
  await b.act(device, 'send', { threadId: 'idle', text: 'start', queueIfLocked: true })
  locked.add('idle')
  await b.act(device, 'send', { threadId: 'idle', turnId: 'turn1', text: 'more' })
  assert.equal(b.rpc.sent.at(-1).method, 'turn/steer')
  const shared = new Bridge(new Fake(), () => ({ ...catalog(), locked }))
  shared.rpc.mode = 'shared'
  await shared.act(device, 'send', { threadId: 'idle', text: 'start', queueIfLocked: true })
  assert.equal(shared.rpc.sent.at(-1).method, 'turn/start')
})

test('plan counts follow only the authorized live turn, without step text', async () => {
  const b = await setup()
  b.rpc.mode = 'shared'
  await b.state(device, true)
  const count = async () => (await b.history({ ...device, readOnly: true }, 'desktop')).thread.progress
  const update = (turnId, plan) => b.onEvent({ method: 'turn/plan/updated', params: { threadId: 'desktop', turnId, plan } })
  const plan = [{ step: 'private', status: 'completed' }, { status: 'inProgress' }]
  update('live', plan)
  update('old', [])
  assert.deepEqual(await count(), { done: 1, total: 2 })
  assert.equal((await b.history(device, 'idle')).thread.progress, undefined)
  await assert.rejects(b.history({ ...device, guest: true }, 'desktop'), { status: 403 })
  await assert.rejects(b.history({ ...device, projects: ['/other'] }, 'desktop'), { status: 404 })
  update('live', [])
  assert.equal(await count(), undefined)
  update('live', plan)
  b.onEvent({ method: 'turn/completed', params: { threadId: 'desktop', turn: { id: 'live', status: 'completed' } } })
  update('live', plan)
  assert.equal(await count(), undefined)
})

test('joining a waiting turn preserves its ID and blocks queued replies until resumed', async () => {
  const b = await setup()
  b.rpc.mode = 'shared'
  const call = b.rpc.call.bind(b.rpc)
  b.rpc.call = async (method, params) => {
    const result = await call(method, params)
    if (method === 'thread/resume') {
      result.thread.status.activeFlags = ['waitingOnUserInput']
      result.thread.canAcceptDirectInput = false
    }
    return result
  }
  const thread = (await b.state(device, true)).threads.find(t => t.id === 'desktop')
  assert.deepEqual([thread.status, thread.turnId], ['waiting', 'live'])
  const body = { threadId: 'desktop', text: 'reply', queue: true }
  await assert.rejects(b.act(device, 'send', body), { status: 409 })
  assert.ok(!b.rpc.sent.some(m => m.method === 'thread/queue/add'))
  b.rpc.emit('notification', { method: 'thread/status/changed', params: {
    threadId: 'desktop', status: { type: 'active', activeFlags: [] }
  } })
  assert.equal((await b.act(device, 'send', body)).queued, true)
})

test('shared server joins loaded thread and enforces turn preconditions', async () => {
  const b = await setup()
  b.rpc.mode = 'shared'
  await b.state(device, true)
  assert.equal(b.rpc.sent.filter(e => e.method === 'thread/resume').length, 1)
  for (const action of ['send', 'interrupt']) {
    const payload = { threadId: 'desktop', text: 'note', turnId: 'stale' }
    await assert.rejects(b.act(device, action, payload), { status: 409 })
    await b.act(device, action, { ...payload, turnId: 'live' })
  }
  assert.equal(b.rpc.sent.at(-2).p.expectedTurnId, 'live')
  assert.equal(b.rpc.sent.at(-1).method, 'turn/interrupt')
})

test('new turn, model choice, streamed items, approvals, questions and completion', async () => {
  const b = await setup()
  const result = await b.act(device, 'send', { cwd: process.cwd(), text: 'hello', model: 'm', effort: 'high' })
  assert.equal(result.threadId, 'new')
  assert.equal(b.rpc.sent.at(-2).p.projectId, 'p')
  assert.equal(b.rpc.sent.at(-1).p.effort, 'high')
  const params = { threadId: 'new', turnId: 'turn1', itemId: 'msg' }
  const notify = (method, fields) => b.rpc.emit('notification', { method, params: { ...params, ...fields } })
  notify('item/started', { item: { id: 'msg', type: 'agentMessage', text: 'hi' } })
  notify('item/agentMessage/delta', { delta: '!' })
  assert.equal((await b.history(device, 'new')).items[0].text, 'hi!')
  b.rpc.emit('request', { method: 'item/commandExecution/requestApproval', id: 10, params: { ...params, command: 'npm test' } })
  const { requests } = await b.state(device)
  assert.match(requests[0].detail, /npm test/)
  const approve = { id: requests[0].id, approve: true }
  const local = workspace(b, () => {})
  assert.deepEqual((await local({ path: 'state' })).data.requests, requests)
  const [mac, phone] = await Promise.all([
    local({ path: 'respond', body: approve }),
    b.act(device, 'respond', approve).catch(e => e),
  ])
  assert.equal(mac.status, 200)
  assert.equal(phone.status, 409)
  assert.equal(b.rpc.sent.filter(msg => msg.id === 10).length, 1)
  await assert.rejects(b.act(device, 'respond', approve), { status: 409 })
  assert.deepEqual(b.rpc.sent.at(-1), { id: 10, result: { decision: 'accept' } })
  b.rpc.emit('request', { method: 'item/tool/requestUserInput', id: 11, params: { ...params, questions: [{ id: 'q' }] } })
  const q = (await b.state(device)).requests[0]
  await b.act(device, 'respond', { id: q.id, answers: { q: ['A'] } })
  assert.equal((await local({ path: 'respond', body: { id: q.id, answers: {} } })).status, 409)
  assert.deepEqual(b.rpc.sent.at(-1).result.answers.q, { answers: ['A'] })
  notify('turn/completed', { turn: { id: 'turn1', status: 'completed' } })
  assert.equal((await b.state(device)).threads[0].status, 'completed')
})

test('idle resume targets original thread and unsupported input fails closed', async () => {
  const b = await setup()
  await b.act(device, 'send', { threadId: 'idle', text: 'hello' })
  assert.equal(b.rpc.sent.at(-2).method, 'thread/resume')
  assert.equal(b.rpc.sent.at(-1).p.threadId, 'idle')
  assert.throws(() => userInput({ text: 'x', files: [{ name: 'p', data: 'file:///etc/passwd' }] }))
  assert.equal(present({ type: 'reasoning', content: ['private'] }), null)
  assert.equal(present({ type: 'hookPrompt' }), null)
})

const releaseCount = b => b.rpc.sent.filter(m => m.method === 'thread/unsubscribe').length
const complete = (b, threadId, id, status = 'completed') =>
  b.onEvent({ method: 'turn/completed', params: { threadId, turn: { id, status } } })

test('release survives completion during start, keeps the new chat visible, and retries transport errors', async () => {
  const b = await setup()
  const call = b.rpc.call.bind(b.rpc)
  b.rpc.call = async (method, params) => {
    const result = await call(method, params)
    if (method === 'turn/start') {
      assert(b.changing.has('new'))
      complete(b, 'new', 'turn1')
    }
    if (method === 'thread/unsubscribe' && releaseCount(b) === 1) throw Error('transient')
    return result
  }
  await b.act(device, 'send', { cwd: process.cwd(), text: 'hello' })
  await delay(250)
  assert.equal(releaseCount(b), 2)
  assert.equal(b.sessions.size, 0)
  assert.equal(b.changing.size, 0)
  assert.equal((await b.state(device)).threads.find(t => t.id === 'new').status, 'completed')
})

test('shared interrupt automatically detaches once and stale catalog cannot reopen it', async () => {
  const b = await setup()
  b.rpc.mode = 'shared'
  await b.state(device, true)
  complete(b, 'desktop', 'live', 'interrupted')
  await delay(15)
  const t = (await b.state(device, true)).threads.find(t => t.id === 'desktop')
  assert.equal(t.status, 'interrupted')
  assert.equal(releaseCount(b), 1)
  assert.equal(b.sessions.size, 0)
  assert.equal(b.rpc.sent.filter(m => m.method === 'thread/resume').length, 1)
})

test('failed or unauthorized sends release a resumed conversation', async () => {
  for (const failure of ['revoked', 'busy', 'cwd', 'turn/start', 'turns/list']) {
    const b = await setup()
    const call = b.rpc.call.bind(b.rpc)
    b.rpc.call = async (method, params) => {
      const r = await call(method, params)
      if (method === 'thread/resume') {
        if (failure === 'busy') r.thread.canAcceptDirectInput = false
        if (failure === 'cwd') r.thread.cwd = '/other'
        if (failure === 'turns/list') r.thread.status.type = 'active'
      }
      if (method === 'turn/start' || method === 'thread/turns/list') throw Error(failure)
      return r
    }
    await assert.rejects(b.act({ ...device, revoked: failure === 'revoked' }, 'send', { threadId: 'idle', text: 'hello' }))
    await delay(10)
    assert.equal(releaseCount(b), 1, failure)
    assert.equal(b.sessions.size, 0, failure)
  }
})

test('late completion cannot release a newer turn and idle waits for unresolved approval', async () => {
  const b = await setup()
  await b.act(device, 'send', { threadId: 'idle', text: 'hello' })
  complete(b, 'idle', 'turn1')
  b.onEvent({ method: 'turn/started', params: { threadId: 'idle', turn: { id: 'turn2' } } })
  complete(b, 'idle', 'turn1')
  await delay(10)
  assert.equal(releaseCount(b), 0)
  b.rpc.emit('request', { method: 'item/fileChange/requestApproval', id: 1, params: { threadId: 'idle', turnId: 'turn2' } })
  b.onEvent({ method: 'thread/status/changed', params: { threadId: 'idle', status: { type: 'idle' } } })
  await delay(10)
  assert.equal(releaseCount(b), 0)
  b.onEvent({ method: 'serverRequest/resolved', params: { threadId: 'idle', requestId: 1 } })
  await delay(200)
  assert.equal(releaseCount(b), 1)
})

test('a finished writer cannot post late approvals, but its diff and error survive handoff', async () => {
  const b = await setup()
  const writer = new Fake()
  writer.initialize = async () => {}
  writer.finish = async () => {
    writer.finishing = true
    writer.emit('request', { method: 'item/fileChange/requestApproval', id: 3, params: { threadId: 'idle' } })
    writer.closed = true
    writer.emit('close')
  }
  b.rpc.createWriter = () => writer
  await b.act(device, 'send', { threadId: 'idle', text: 'test' })
  b.onEvent({ method: 'turn/diff/updated', params: { threadId: 'idle', turnId: 'turn1', diff: '+ change' } })
  b.onEvent({ method: 'turn/completed', params: { threadId: 'idle',
    turn: { id: 'turn1', status: 'failed', error: { message: 'retry later' } } } })
  await delay(15)
  writer.emit('request', { method: 'item/fileChange/requestApproval', id: 4, params: { threadId: 'idle' } })
  assert.equal(b.pending.size, 0)
  assert.equal(b.writers.size, 0)
  assert.equal(b.sessions.size, 0)
  const history = await b.history(device, 'idle')
  assert.deepEqual(history.items.map(item => item.kind), ['file', 'error'])
  assert.equal((await b.history(device, 'idle', 'previous')).items.length, 0)
  b.recent.get('idle').expires = 1
  assert.equal((await b.history(device, 'idle')).items.length, 0)
})

test('only adopt an enabled macOS loopback or private LAN proxy for child HTTPS without an explicit proxy', () => {
  const source = { no_proxy: 'internal' }
  const settings = '  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 1234\n'
  const child = codexEnvironment(source, settings)
  assert.equal(child.HTTPS_PROXY, 'http://127.0.0.1:1234')
  assert.equal(child.NO_PROXY, 'internal,127.0.0.1,localhost,::1')
  assert(!source.HTTPS_PROXY)
  for (const host of ['10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.4', '::1']) {
    const lan = codexEnvironment(source, settings.replace('127.0.0.1', host))
    assert.equal(lan.HTTPS_PROXY, 'http://' + (host === '::1' ? '[::1]' : host) + ':1234')
    assert.equal(lan.NO_PROXY, child.NO_PROXY)
  }
  for (const host of ['8.8.8.8', '169.254.1.1', '172.15.1.2', '172.32.1.1', '192.168.1.2@bad', '10.2.3.999']) {
    assert.equal(codexEnvironment(source, settings.replace('127.0.0.1', host)), source)
  }
  for (const custom of [{ https_proxy: 'custom' }, { ALL_PROXY: 'custom' }, { HTTP_PROXY: 'custom' }]) {
    assert.equal(codexEnvironment(custom, settings), custom)
  }
  for (const other of ['', settings.replace('Enable : 1', 'Enable : 0'),
    settings.replace('127.0.0.1', 'example.org'), settings.replace('1234', '70000')]) {
    assert.equal(codexEnvironment(source, other), source)
  }
})

test('quota reads coalesce and stale account responses never cross a login change', async () => {
  const b = await setup()
  const reply = Promise.withResolvers()
  let reads = 0
  b.rpc.call = () => { reads++; return reply.promise }
  const first = b.quota(), second = b.quota()
  assert.equal(reads, 1)
  b.rpc.emit('notification', { method: 'account/updated', params: {} })
  reply.resolve({ rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300 } } })
  assert.deepEqual(await Promise.all([first, second]), [[], []])
  assert.equal((await b.quota())[0].remaining, 80)
  assert.equal(reads, 2)
})

test('unavailable, expired, invalid and model-specific limits do not invent remaining quota', async () => {
  const b = await setup()
  const primary = { usedPercent: 0, windowDurationMins: 10080 }
  for (const rateLimits of [
    { primary: { ...primary, resetsAt: 1 } }, { primary: { ...primary, usedPercent: null } },
    { primary: { ...primary, windowDurationMins: null } }, { limitId: 'other', primary }, undefined,
  ]) {
    b.rpc.emit('notification', { method: 'account/rateLimits/updated', params: {} })
    b.rpc.call = async () => {
      if (!rateLimits) throw Error('account RPC unavailable')
      return { rateLimits }
    }
    assert.deepEqual(await b.quota(), [])
  }
})
