import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { Bridge } from '../server/bridge.mjs'
import { Gateway } from '../server/http.mjs'
import { WorkBuddy } from '../server/workbuddy.mjs'
import { FileTransfers } from '../server/file-transfers.mjs'
import { realpathSync } from 'node:fs'
import { fixture as workBuddyFixture, jsonl } from './workbuddy-fixture.mjs'

// Simulate the TLS-terminating reverse proxy. All connections are made to
// the fixture's ephemeral loopback port, regardless of Host and Origin.
const host = 'mobile.example.test'
const origin = 'https://' + host

function privateFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-remote-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'devices.json')
}

async function fixture(t, deviceFile, guestModel, workbuddy) {
  const rpc = new EventEmitter()
  const calls = []
  rpc.mode = 'shared'
  rpc.call = rpc.write = async method => { calls.push(method); throw Error('Unexpected RPC') }
  const bridge = new Bridge(rpc, () => ({
    projects: [{ name: 'One', cwd: '/one' }, { name: 'Two', cwd: '/two' }],
    threads: ['one', 'two'].map(id => ({
      id, title: id, cwd: '/' + id, projectCwd: '/' + id, updatedAt: 1, status: 'completed',
    })),
  }))
  const gateway = new Gateway(bridge, { origin, deviceFile, guestModel, workbuddy })
  gateway.server.listen(0, '127.0.0.1')
  t.after(() => gateway.close())
  await once(gateway.server, 'listening')
  const port = gateway.server.address().port

  function send(path, { data, cookie, headers, stream = false, signal = AbortSignal.timeout(3000) } = {}) {
    const post = data !== undefined
    const fields = {
      host,
      ...(cookie && { cookie }),
      ...(post && { origin, 'x-codex-remote': '1', 'content-type': 'application/json' }),
      ...headers,
    }
    for (const key of Object.keys(fields)) if (fields[key] === null) delete fields[key]
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, path: path.startsWith('/') ? path : '/api/' + path, agent: false,
        method: post ? 'POST' : 'GET', headers: fields, signal,
      }, res => {
        res.on('error', reject)
        if (stream) return resolve(res)
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { raw += chunk })
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(raw) })
          } catch (err) { reject(err) }
        })
      })
      req.on('error', reject)
      req.end(post ? JSON.stringify(data) : undefined)
    })
  }

  async function pair(readOnly = true, projects = []) {
    const { code } = gateway.issue(readOnly, projects)
    const response = await send('pair', { data: { code, name: 'Android' } })
    assert.equal(response.status, 200)
    return response.headers['set-cookie'][0].split(';')[0]
  }
  return { gateway, calls, send, pair, bridge }
}

test('WorkBuddy requires a separate local device grant, persisted independently from personal pairing', async t => {
  const file = privateFile(t)
  const { add, home } = workBuddyFixture(t)
  const { threadId } = add()
  const provider = () => new WorkBuddy({ home, profile: { ready: () => false } })
  const { gateway, pair, send, calls } = await fixture(t, file, guestModel(), provider())
  const phone = { cookie: await pair(false) }
  const viewer = { cookie: await pair(true) }
  const restricted = { cookie: await pair(false, ['/one']) }
  const guest = await scan(send, gateway.issueGuest().code)
  const path = 'thread?id=' + encodeURIComponent(threadId)
  const data = { threadId, text: 'hello' }
  const initial = (await send('state', phone)).data
  assert.equal(initial.workbuddy, undefined)
  assert.equal((await send('workbuddy', { ...phone, data: { id: initial.identity, enabled: true } })).status, 404)
  assert.equal((await send(path, phone)).status, 404)
  assert.equal((await send('send', { ...phone, data })).status, 404)
  for (const device of [restricted, guest]) {
    const state = (await send('state', device)).data
    assert.throws(() => gateway.setWorkBuddy(state.identity, true), { status: 403 })
    assert.equal(state.workbuddy, undefined)
    assert.equal((await send(path, device)).status, 404)
    assert.equal((await send('interrupt', { ...device, data })).status, 404)
  }
  gateway.setWorkBuddy(initial.identity, true)
  const state = (await send('state', phone)).data
  assert.equal(state.identity, initial.identity)
  assert.deepEqual(state.threads, initial.threads)
  assert.equal(state.workbuddy.ready, false)
  assert.equal(state.workbuddy.threads[0].id, threadId)
  assert.equal(state.workbuddy.threads[0].control, 'view')
  assert.equal((await send(path, phone)).data.items[0].text, 'Hello')
  assert.equal((await send('send', { ...phone, data })).status, 409)
  assert.equal((await send(path, viewer)).status, 404)
  gateway.setWorkBuddy((await send('state', viewer)).data.identity, true)
  assert.equal((await send('send', { ...viewer, data })).status, 403)
  assert.equal(calls.length, 0)
  const restored = await fixture(t, file, undefined, provider())
  const history = (await restored.send(path, phone)).data
  assert.equal(history.thread.id, threadId)
  const poll = restored.send(path + '&after=' + history.revision, phone)
  await delay(30)
  restored.gateway.setWorkBuddy(initial.identity, false)
  assert.equal((await poll).status, 404)
  assert.equal((await restored.send('state', phone)).data.workbuddy, undefined)
  assert.equal((await restored.send(path, viewer)).status, 200)
  const last = await fixture(t, file, undefined, provider())
  assert.equal((await last.send(path, phone)).status, 404)
  assert.equal((await last.send('state', phone)).data.identity, initial.identity)
})

// Read the wire bytes directly. fetch() would automatically decompress them.
async function wire(send, path, accept, expected, cookie) {
  const headers = accept ? { 'accept-encoding': accept } : {}
  const res = await send(path, { headers, cookie, stream: true })
  const bytes = await buffer(res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-encoding'], expected)
  if (expected) assert.match(res.headers.vary ?? '', /\baccept-encoding\b/i)
  const data = expected === 'gzip' ? gunzipSync(bytes) : expected === 'br' ? brotliDecompressSync(bytes) : bytes
  if (expected) assert.ok(bytes.length < data.length)
  return { cache: res.headers['cache-control'], data }
}

test('hashed assets negotiate Brotli and gzip with private immutable caching only for versioned files', async t => {
  const { gateway, send } = await fixture(t)
  const dist = mkdtempSync(join(tmpdir(), 'remote-assets-'))
  t.after(() => rmSync(dist, { recursive: true, force: true }))
  mkdirSync(join(dist, 'assets'))
  gateway.dist = dist
  const asset = '/assets/index-B7xk4qT9.js'
  const source = Buffer.from('console.log("正在同步会话");\n'.repeat(120))
  writeFileSync(join(dist, asset), source)
  for (const [accept, encoding] of [
    ['gzip, br', 'br'], ['gzip', 'gzip'], ['br;q=0, gzip', 'gzip'],
    ['gzip;q=0, br;q=0', undefined], [undefined, undefined],
  ]) {
    const { cache, data } = await wire(send, asset, accept, encoding)
    assert.deepEqual(data, source)
    assert.match(cache, /\bprivate\b/i)
    assert.match(cache, /\bimmutable\b/i)
    assert.ok(Number(cache.match(/max-age=(\d+)/i)?.[1]) >= 86400)
    assert.doesNotMatch(cache, /\b(public|no-store)\b/i)
  }
  for (const path of ['/index.html', '/sw.js', '/assets/index.js']) {
    writeFileSync(join(dist, path), 'small')
    const { cache, data } = await wire(send, path === '/index.html' ? '/' : path, 'br, gzip')
    assert.equal(cache, 'no-store')
    assert.equal(data.toString(), 'small')
  }
})

test('large state and thread replies gzip per request without sharing content between devices', async t => {
  const { bridge, pair, send } = await fixture(t)
  const a = await pair(true, ['/one']), b = await pair(true, ['/two'])
  const contents = device => device.projects[0] + ' 运行状态'.repeat(480)
  bridge.state = async device => ({ threads: [{ title: contents(device) }] })
  bridge.history = async (device, id) => ({ thread: { id }, items: [{ text: contents(device) }] })
  for (const path of ['state', 'thread?id=one']) {
    const plain = await wire(send, path, undefined, undefined, a)
    assert.equal(plain.cache, 'no-store')
    assert.ok(plain.data.length > 2048)
    for (const [accept, expected] of [['br, gzip', 'gzip'], ['gzip;q=0', undefined], ['br', undefined]]) {
      const { cache, data } = await wire(send, path, accept, expected, a)
      assert.equal(cache, 'no-store')
      assert.deepEqual(data, plain.data)
    }
    const other = await wire(send, path, 'gzip', 'gzip', b)
    assert.equal(other.cache, 'no-store')
    assert.ok(other.data.includes('/two') && !other.data.includes('/one'))
  }
})

test('pairing, access failures and small snapshots stay uncompressed and non-cacheable', async t => {
  const { gateway, send } = await fixture(t)
  const headers = { 'accept-encoding': 'br, gzip' }
  const denied = await send('state', { headers })
  const paired = await send('pair', { data: { code: gateway.issue(true).code }, headers })
  const cookie = paired.headers['set-cookie'][0].split(';')[0]
  const small = await send('state', { cookie, headers })
  assert.deepEqual([denied.status, paired.status, small.status], [401, 200, 200])
  for (const response of [denied, paired, small]) {
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.equal(response.headers['content-encoding'], undefined)
  }
})

test('unpaired clients cannot inspect state, read messages, subscribe or submit actions', async t => {
  const { send, calls } = await fixture(t)
  for (const path of ['state', 'thread?id=one', 'events']) {
    const result = await send(path)
    assert.equal(result.status, 401)
    assert.equal(result.headers['cache-control'], 'no-store')
  }
  for (const path of ['send', 'interrupt', 'respond', 'logout']) {
    assert.equal((await send(path, { data: {}, cookie: '__Host-codex-remote=invalid' })).status, 401)
  }
  assert.deepEqual(calls, [])
})

test('pairing rejects a mismatched Host, cross-origin request, missing Origin and non-JSON submission', async t => {
  const { gateway, send } = await fixture(t)
  const { code } = gateway.issue(true)
  for (const headers of [
    { host: 'other.example.test' }, { origin: 'https://other.example.test' }, { origin: null },
    { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
    { 'x-codex-remote': null }, { 'content-type': 'text/plain' },
  ]) {
    const result = await send('pair', { headers, data: { code } })
    assert.equal(result.status, 403)
    assert.equal(result.headers['set-cookie'], undefined)
  }
  assert.equal(gateway.devices.size, 0)
  const result = await send('pair', { data: { code }, headers: { 'sec-fetch-site': 'same-origin' } })
  assert.equal(result.status, 200)
  const cookie = result.headers['set-cookie'][0].split(';')[0]
  assert.equal((await send('state', { cookie, headers: { host: 'other.example.test' } })).status, 403)
  assert.equal((await send('logout', { cookie, data: {}, headers: { origin: null } })).status, 403)
  assert.equal((await send('state', { cookie })).status, 200)
})

test('two phones can scan one code and receive independent secure session cookies', async t => {
  const { gateway, send } = await fixture(t)
  const { code, url } = gateway.issue(true)
  assert.equal(url, origin + '/#pair=' + code)
  const results = await Promise.all([send('pair', { data: { code } }), send('pair', { data: { code } })])
  assert.deepEqual(results.map(r => r.status), [200, 200])
  const [success, second] = results
  assert.equal(success.data.ok, true)
  assert.notEqual(success.headers['set-cookie'][0], second.headers['set-cookie'][0])
  const [value, ...attrs] = success.headers['set-cookie'][0].split('; ')
  assert.equal(success.data.identity, (await send('state', { cookie: value })).data.identity)
  assert.notEqual(success.data.identity, second.data.identity)
  assert.match(value, /^__Host-codex-remote=[A-Za-z0-9_-]{43}$/)
  for (const attr of ['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=604800']) {
    assert.ok(attrs.includes(attr))
  }
  assert.ok(!attrs.some(a => a.toLowerCase().startsWith('domain=')))
  assert.equal(gateway.pair.code, code)
  assert.equal(gateway.devices.size, 2)
  assert.equal(JSON.stringify([...gateway.devices]).includes(value.split('=')[1]), false)
})

test('rescanning with the same scope preserves the session, changing scope replaces its cookie', async t => {
  const { gateway, pair, send } = await fixture(t)
  const cookie = await pair(false, ['/one', '/two'])
  const [original] = gateway.devices.values()
  const time = original.createdAt
  const again = await send('pair', { cookie, data: { code: gateway.pair.code } })
  assert.equal(again.status, 200)
  assert.equal(again.headers['set-cookie'], undefined)
  const same = gateway.issue(false, ['/two', '/one'])
  assert.equal((await send('pair', { cookie, data: { code: same.code } })).status, 200)
  assert.deepEqual([...gateway.devices.values()], [original])
  assert.equal(original.createdAt, time)
  const next = gateway.issue(true, ['/one'])
  const replacement = await send('pair', { cookie, data: { code: next.code } })
  assert.equal(replacement.status, 200)
  const current = replacement.headers['set-cookie'][0].split(';')[0]
  assert.notEqual(current, cookie)
  assert.equal((await send('state', { cookie })).status, 401)
  const state = await send('state', { cookie: current })
  assert.equal(state.data.readOnly, true)
  assert.deepEqual(state.data.projects.map(p => p.cwd), ['/one'])
  assert.equal(gateway.devices.size, 1)
  assert.equal(gateway.pair.code, next.code)
})

test('a personal code works up to seven days, fails on the boundary, and expiry keeps existing sessions', async t => {
  const { gateway, send } = await fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { code, expiresAt } = gateway.issue(true)
  assert.equal(expiresAt - now, 604800000)
  now = expiresAt - 1
  const accepted = await send('pair', { data: { code } })
  assert.equal(accepted.status, 200)
  const cookie = accepted.headers['set-cookie'][0].split(';')[0]
  now++
  assert.equal((await send('pair', { data: { code } })).status, 401)
  gateway.expire()
  assert.equal(gateway.pair, undefined)
  assert.equal((await send('state', { cookie })).status, 200)
})

test('automatic renewal rotates codes while retaining scope, explicit cancellation stops renewal', async t => {
  const { gateway, send } = await fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const old = gateway.issue(true, ['/two'], true)
  now = old.expiresAt + 1234
  gateway.expire()
  const next = gateway.pair
  assert.notEqual(next.code, old.code)
  assert.equal(next.expiresAt, now + 604800000)
  assert.equal((await send('pair', { data: { code: old.code } })).status, 401)
  now = next.expiresAt - 1
  const accepted = await send('pair', { data: { code: next.code } })
  const cookie = accepted.headers['set-cookie'][0].split(';')[0]
  const state = await send('state', { cookie })
  assert.equal(state.data.readOnly, true)
  assert.deepEqual(state.data.projects.map(p => p.cwd), ['/two'])
  gateway.cancelPair()
  assert.equal((await send('pair', { data: { code: next.code } })).status, 401)
  now = next.expiresAt + 5000
  gateway.expire()
  assert.equal(gateway.pair, undefined)
  assert.equal((await send('state', { cookie })).status, 200)
})

test('signing out leaves the QR reusable, revoking a device invalidates the shared code', async t => {
  const { gateway, send } = await fixture(t)
  const { code } = gateway.issue(false, [], true)
  const first = await send('pair', { data: { code } })
  const cookie = first.headers['set-cookie'][0].split(';')[0]
  assert.equal((await send('logout', { cookie, data: {} })).status, 200)
  assert.equal((await send('pair', { data: { code } })).status, 200)
  const [device] = gateway.devices.values()
  gateway.revoke(device.id)
  gateway.expire()
  assert.equal(gateway.pair, undefined)
  assert.equal((await send('pair', { data: { code } })).status, 401)
})

test('expired and superseded codes are invalid and repeated bad codes are throttled', async t => {
  const { gateway, send } = await fixture(t)
  const expired = gateway.issue(false)
  expired.expiresAt = Date.now() - 1
  assert.equal((await send('pair', { data: { code: expired.code } })).status, 401)
  const previous = gateway.issue(false)
  gateway.issue(true)
  assert.equal((await send('pair', { data: { code: previous.code } })).status, 401)
  // Two earlier failures count even after a manual change of pairing code.
  for (let i = 0; i < 8; i++) assert.equal((await send('pair', { data: { code: 'bad' } })).status, 401)
  const fresh = gateway.issue(true)
  assert.equal((await send('pair', { data: { code: fresh.code } })).status, 429)
  assert.equal((await send('pair', { data: { code: 'bad' } })).status, 429)
  assert.equal(gateway.devices.size, 0)
})

test('pair throttling survives auto renewal, covers guests and leaves paired devices usable', async t => {
  const { gateway, send, pair } = await fixture(t, undefined, guestModel())
  const existing = await pair(true)
  const grant = gateway.issue(true, ['/two'], true)
  const guest = gateway.issueGuest()
  const alerts = []
  gateway.audit = (...args) => alerts.push(args)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  grant.expiresAt = now + 1000
  assert.equal((await send('pair', { data: { code: [grant.code] } })).status, 401)
  assert.equal((await send('pair', { data: [] })).status, 400)
  const requests = Array.from({ length: 12 }, (_, i) => send('pair', {
    data: { code: 'bad' }, headers: { 'x-forwarded-for': '192.0.2.' + i },
  }))
  const results = await Promise.all(requests)
  assert.equal(results.filter(r => r.status === 401).length, 8)
  assert.equal(results.filter(r => r.status === 429).length, 4)
  now += 1000
  gateway.expire()
  assert.notEqual(gateway.pair.code, grant.code)
  for (const code of [guest.code, gateway.pair.code]) {
    const blocked = await send('pair', { data: { code } })
    assert.equal(blocked.status, 429)
    assert.equal(blocked.headers['retry-after'], '59')
    assert.equal(blocked.headers['set-cookie'], undefined)
  }
  assert.deepEqual(alerts, [['pair-throttled', {}]])
  assert.equal((await send('state', { cookie: existing })).status, 200)
  now += 59_000
  assert.equal((await send('pair', { data: { code: guest.code } })).status, 200)
  assert.equal((await send('pair', { data: { code: gateway.pair.code } })).status, 200)
})

test('read-only project scope comes from the desktop and is enforced for all mutation routes', async t => {
  const { gateway, calls, send } = await fixture(t)
  assert.throws(() => gateway.issue(false, ['/unknown']))
  const { code } = gateway.issue(true, ['/one'])
  const result = await send('pair', { data: { code, readOnly: false, projects: [] } })
  const cookie = result.headers['set-cookie'][0].split(';')[0]
  const { data } = await send('state', { cookie })
  assert.equal(data.readOnly, true)
  assert.deepEqual(data.projects.map(p => p.cwd), ['/one'])
  assert.deepEqual(data.threads.map(x => [x.id, x.control]), [['one', 'view']])
  assert.equal((await send('thread?id=two', { cookie })).status, 404)
  for (const path of ['send', 'interrupt', 'respond']) {
    const result = await send(path, { cookie, data: { threadId: 'one', text: 'hello', approve: true } })
    assert.equal(result.status, 403)
  }
  assert.deepEqual(calls, [])
})

test('a control device cannot access another project or expand its own scope', async t => {
  const { calls, send, pair } = await fixture(t)
  const cookie = await pair(false, ['/one'])
  assert.equal((await send('thread?id=two', { cookie })).status, 404)
  assert.equal((await send('send', { cookie, data: { text: 'hi', cwd: '/two' } })).status, 403)
  for (const path of ['send', 'interrupt']) {
    assert.equal((await send(path, { cookie, data: { threadId: 'two', cwd: '/one', text: 'hi' } })).status, 404)
  }
  assert.equal((await send('issue', { cookie, data: { projects: [] } })).status, 404)
  assert.deepEqual(calls, [])
})

test('SSE sends the first change immediately and coalesces subsequent changes for each authorized stream', async t => {
  const { gateway, bridge } = await fixture(t, undefined, guestModel())
  const messages = [[], [], []]
  const devices = [{ id: 'phone' }, { id: 'a', guest: true }, { id: 'b', guest: true }]
  for (const [index, device] of devices.entries()) {
    gateway.streams.set({ write: data => messages[index].push(data), end() {} }, device)
  }
  const counts = () => messages.map(list => list.length)
  bridge.emit('change')
  assert.deepEqual(counts(), [1, 0, 0])
  gateway.guests.notify('a')
  assert.deepEqual(counts(), [1, 1, 0])
  for (let i = 0; i < 10; i++) {
    bridge.emit('change')
    gateway.guests.notify('a')
  }
  assert.deepEqual(counts(), [1, 1, 0])
  await delay(150)
  assert.deepEqual(counts(), [2, 2, 0])
  assert.ok(messages.flat().every(data => data === 'data: {}\n\n'))
})

test('desktop revocation closes the event stream and leaves a second device independent', async t => {
  const { gateway, pair, send } = await fixture(t)
  const first = await pair()
  const [device] = gateway.devices.values()
  const second = await pair()
  const res = await send('events', { cookie: first, stream: true })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'text/event-stream')
  const ended = once(res, 'end', { signal: AbortSignal.timeout(2000) })
  res.resume()
  gateway.revoke(device.id)
  await ended
  assert.equal((await send('state', { cookie: first })).status, 401)
  assert.equal((await send('state', { cookie: second })).status, 200)
  const logout = await send('logout', { cookie: second, data: {} })
  assert.equal(logout.status, 200)
  assert.match(logout.headers['set-cookie'][0], /Max-Age=0/)
  assert.equal((await send('state', { cookie: second })).status, 401)
  assert.equal(gateway.devices.size, 0)
})

test('session lifetime is enforced on access even before the expiration timer runs', async t => {
  const { gateway, pair, send } = await fixture(t)
  const cookie = await pair()
  const [device] = gateway.devices.values()
  device.createdAt -= 7 * 86400 * 1000
  assert.equal((await send('state', { cookie })).status, 401)
  assert.equal((await send('send', { cookie, data: { threadId: 'one' } })).status, 401)
})

test('a grant expiring during history reads cannot return the conversation', async t => {
  const { gateway, bridge, pair, send } = await fixture(t)
  const cookie = await pair()
  const [device] = gateway.devices.values()
  bridge.rpc.call = async method => {
    if (method === 'thread/read') return { thread: {} }
    if (method === 'thread/queue/list') return { data: [] }
    assert.equal(method, 'thread/items/list')
    device.createdAt -= 7 * 86400 * 1000
    return { data: [{ item: { id: 'msg', type: 'agentMessage', text: 'protected' } }] }
  }
  const response = await send('thread?id=one', { cookie })
  assert.equal(response.status, 401)
  assert.ok(!response.data.items)
})

test('latest history revision covers status, queue and streamed text, including events during an RPC', async t => {
  const { bridge, pair, send } = await fixture(t)
  const cookie = await pair()
  const get = query => send('thread?id=one' + query, { cookie })
  const page = { thread: { id: 'one', status: 'completed', updatedAt: 1 }, items: [] }
  bridge.history = async () => page
  const { revision } = (await get('')).data
  assert.match(revision, /^[a-f0-9]{64}$/)
  assert.equal((await get('')).data.revision, revision)
  assert.deepEqual((await get('&cursor=older&after=' + revision)).data, page)
  page.items.push({ id: 'q', kind: 'info', text: 'queued' })
  const queued = (await get('&after=' + revision)).data
  assert.notEqual(queued.revision, revision)
  page.thread.status = 'active'
  const active = (await get('&after=' + queued.revision)).data
  assert.notEqual(active.revision, queued.revision)
  const read = Promise.withResolvers(), release = Promise.withResolvers()
  let reads = 0
  bridge.history = async () => {
    const result = structuredClone(page)
    if (++reads === 1) {
      read.resolve()
      await release.promise
    }
    return result
  }
  const pending = get('&after=' + active.revision)
  await read.promise
  page.items.push({ id: 'answer', kind: 'assistant', text: 'first' })
  for (let i = 0; i < 100; i++) bridge.emit('change')
  release.resolve()
  const { data } = await pending
  assert.equal(reads, 2)
  assert.equal(data.items.at(-1).text, 'first')
  assert.notEqual(data.revision, active.revision)
  page.items.at(-1).text += ' token'
  assert.notEqual((await get('&after=' + data.revision)).data.revision, data.revision)
})

test('silent transports get a final fresh read and unchanged pages omit message bodies', async t => {
  const { bridge, pair, send } = await fixture(t)
  const cookie = await pair()
  const reads = { one: 0, two: 0 }
  bridge.history = async (_, id) => {
    const changed = ++reads[id] === 3 && id === 'two'
    return { thread: { id }, items: [{ text: changed ? 'late projection' : 'same' }] }
  }
  const check = async id => {
    const path = 'thread?id=' + id
    const { revision } = (await send(path, { cookie })).data
    const { data } = await send(path + '&after=' + revision, { cookie })
    if (id === 'one') assert.deepEqual(data, { unchanged: true, revision })
    else assert.equal(data.items[0].text, 'late projection')
  }
  const started = performance.now()
  await Promise.all([check('one'), check('two')])
  assert.ok(performance.now() - started >= 1000)
  assert.deepEqual(reads, { one: 3, two: 3 })
})

test('only the owning guest can wake a pending preview read', async t => {
  const done = Promise.withResolvers()
  let append
  const { gateway, bridge, send } = await fixture(t, undefined, {
    reply(_, _signal, onText) { append = onText; return done.promise },
    close() { done.resolve('done') },
  })
  const { code } = gateway.issueGuest()
  const a = await scan(send, code), b = await scan(send, code)
  const { threadId } = (await send('send', { ...a, data: { text: 'hello' } })).data
  const path = 'thread?id=' + threadId
  const { revision } = (await send(path, a)).data
  assert.equal((await send(path + '&after=' + revision, b)).status, 404)
  const ready = Promise.withResolvers()
  const history = gateway.guests.history.bind(gateway.guests)
  let reads = 0
  gateway.guests.history = (...args) => {
    reads++
    ready.resolve()
    return history(...args)
  }
  const pending = send(path + '&after=' + revision, a)
  await ready.promise
  bridge.emit('change')
  gateway.guests.notify(b.id)
  await delay(45)
  assert.equal(reads, 1)
  const start = performance.now()
  append('preview')
  const { data } = await pending
  assert.ok(performance.now() - start < 900)
  assert.equal(data.items.at(-1).text, 'preview')
  assert.equal(reads, 2)
})

test('conditional reads are bounded by device and released by disconnect or revocation', async t => {
  const { gateway, bridge, pair, send } = await fixture(t)
  const cookie = await pair()
  const [device] = gateway.devices.values()
  const path = 'thread?id=one'
  const page = { thread: { id: 'one' }, items: [{ text: 'private' }] }
  bridge.history = async () => page
  const after = path + '&after=' + (await send(path, { cookie })).data.revision
  const wait = async signal => {
    const ready = Promise.withResolvers()
    bridge.history = async () => { ready.resolve(); return page }
    const response = send(after, { cookie, signal })
    await ready.promise
    return { response }
  }
  const controller = new AbortController(), closed = Promise.withResolvers()
  gateway.server.once('request', (_, res) => res.once('close', closed.resolve))
  const aborted = await wait(controller.signal)
  const others = [await wait(), await wait(), await wait()]
  assert.equal((await send(after, { cookie })).status, 429)
  controller.abort()
  await assert.rejects(aborted.response, { name: 'AbortError' })
  await closed.promise
  others.push(await wait())
  const start = performance.now()
  gateway.revoke(device.id)
  for (const { response } of others) {
    const { status, data } = await response
    assert.equal(status, 401)
    assert.equal(data.items, undefined)
  }
  assert.ok(performance.now() - start < 900)
})

test('shutdown cancels a suspended history read without a final RPC or lingering deadline', async t => {
  const { gateway, bridge, pair, send } = await fixture(t)
  const cookie = await pair()
  const path = 'thread?id=one'
  const ready = Promise.withResolvers()
  let reads = 0
  bridge.history = async () => {
    if (++reads === 2) ready.resolve()
    return { thread: { id: 'one' }, items: [] }
  }
  const { revision } = (await send(path, { cookie })).data
  const stopped = assert.rejects(send(path + '&after=' + revision, { cookie }), { code: 'ECONNRESET' })
  await ready.promise
  gateway.close()
  await stopped
  assert.equal(reads, 2)
})

test('restores device hashes, original scope and creation time without persisting the QR or cookie', async t => {
  const file = privateFile(t)
  const first = await fixture(t, file)
  const cookie = await first.pair(true, ['/one'])
  const [device] = first.gateway.devices.values()
  const code = first.gateway.pair.code
  const data = readFileSync(file, 'utf8')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(join(file, '..')), ['devices.json'])
  assert.ok(!data.includes(cookie.split('=')[1]) && !data.includes(code))
  assert.match(JSON.parse(data).devices[0].hash, /^[a-f0-9]{64}$/)
  first.gateway.close()
  const next = await fixture(t, file)
  assert.equal(next.gateway.pair, undefined)
  assert.deepEqual([...next.gateway.devices.values()], [device])
  assert.equal((await next.send('pair', { data: { code } })).status, 401)
  const { data: state } = await next.send('state', { cookie })
  assert.equal(state.readOnly, true)
  assert.deepEqual(state.projects.map(p => p.cwd), ['/one'])
  assert.equal((await next.send('send', { cookie, data: {} })).status, 403)
  assert.equal((await next.send('thread?id=two', { cookie })).status, 404)
  assert.equal((await next.send('state', { cookie: '__Host-codex-remote=' + JSON.parse(data).devices[0].hash })).status, 401)
  const other = new Gateway(next.bridge, { origin: origin + ':8443', deviceFile: file })
  assert.equal(other.devices.size, 0)
  other.close()
  assert.throws(() => new Gateway(next.bridge, { origin: 'http://' + host, deviceFile: file }))
})

test('scope replacement, revoking, signing out and explicit shutdown survive restarts', async t => {
  const file = privateFile(t)
  const first = await fixture(t, file)
  const cookie = await first.pair(false)
  const { code } = first.gateway.issue(true, ['/two'])
  const updated = await first.send('pair', { cookie, data: { code } })
  const replacement = updated.headers['set-cookie'][0].split(';')[0]
  const [restricted] = first.gateway.devices.values()
  const another = await first.pair(false, ['/one'])
  first.gateway.close()
  const next = await fixture(t, file)
  assert.equal((await next.send('state', { cookie })).status, 401)
  assert.equal((await next.send('state', { cookie: replacement })).data.readOnly, true)
  next.gateway.revoke(restricted.id)
  assert.equal((await next.send('logout', { cookie: another, data: {} })).status, 200)
  next.gateway.close()
  const final = await fixture(t, file)
  assert.equal(final.gateway.devices.size, 0)
  const third = await final.pair(false)
  const stream = await final.send('events', { cookie: third, stream: true })
  const ended = once(stream, 'end', { signal: AbortSignal.timeout(2000) })
  stream.resume()
  final.gateway.clearDevices()
  await ended
  assert.equal(final.gateway.pair, undefined)
  assert.equal(final.gateway.devices.size, 0)
  final.gateway.close()
  assert.equal((await (await fixture(t, file)).send('state', { cookie: third })).status, 401)
})

test('a restart does not extend the original seven-day validity window', async t => {
  const file = privateFile(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const first = await fixture(t, file)
  const cookie = await first.pair()
  first.gateway.close()
  now += 7 * 86400 * 1000 - 1
  const second = await fixture(t, file)
  assert.equal((await second.send('state', { cookie })).status, 200)
  second.gateway.close()
  now++
  const third = await fixture(t, file)
  assert.equal((await third.send('state', { cookie })).status, 401)
  assert.equal(third.gateway.devices.size, 0)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).devices, [])
})

test('never restores unsafe or malformed device data and does not follow symlinks', async t => {
  const file = privateFile(t)
  const { bridge } = await fixture(t)
  const open = (deviceFile = file) => new Gateway(bridge, { origin, deviceFile })
  assert.throws(() => open('relative-device-file'))
  writeFileSync(file, 'garbage', { mode: 0o600 })
  const malformed = open()
  assert.equal(malformed.devices.size, 0)
  malformed.close()
  const session = await fixture(t, file)
  await session.pair(false)
  session.gateway.close()
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  stored.devices[0].readOnly = 'false'
  writeFileSync(file, JSON.stringify(stored))
  const badScope = open()
  assert.equal(badScope.devices.size, 0)
  badScope.close()
  const link = file + '.link'
  symlinkSync(file, link)
  assert.throws(() => open(link))
  chmodSync(file, 0o644)
  assert.throws(() => open())
  chmodSync(file, 0o600)
  chmodSync(join(file, '..'), 0o755)
  assert.throws(() => open())
})

function guestModel() {
  return {
    inputs: [],
    async reply(messages) {
      this.inputs.push(messages)
      return 'reply to ' + messages.at(-1).text
    },
    close() {},
  }
}

async function scan(send, code, cookie) {
  // Only the QR code controls authorization. Ignore all browser-supplied roles.
  const result = await send('pair', { cookie, data: { code, guest: false, readOnly: false, projects: ['/one'] } })
  assert.equal(result.status, 200)
  assert.ok(result.data.identity)
  return { cookie: result.headers['set-cookie']?.[0].split(';')[0] ?? cookie, id: result.data.identity }
}

test('a send receipt reports server processing time and audits the delivery route without message data', async t => {
  const { gateway, bridge, send, pair } = await fixture(t)
  const cookie = await pair(false)
  const audit = []
  gateway.audit = (action, device, timing) => audit.push({ action, ...timing })
  for (const queued of [false, true]) {
    bridge.act = async () => {
      await delay(25)
      return { threadId: 'one', queued, userMessageId: 'local' }
    }
    const { data, status } = await send('send', { cookie, data: { text: 'private' } })
    assert.equal(status, 200)
    assert.equal(data.userMessageId, 'local')
    assert.ok(Number.isInteger(data.serverMs) && data.serverMs >= 15)
    assert.deepEqual(audit.pop(), { action: 'send', route: queued ? 'queue' : 'direct', serverMs: data.serverMs })
  }
})

test('each browser scanning one guest QR gets only its own threads and conversation context', async t => {
  const model = guestModel()
  const { gateway, send, calls, bridge } = await fixture(t, undefined, model)
  const personal = gateway.issue(false)
  const { code, url } = gateway.issueGuest()
  assert.equal(url, origin + '/#pair=' + code)
  assert.notEqual(code, personal.code)
  const [a, b, owner] = await Promise.all([scan(send, code), scan(send, code), scan(send, personal.code)])
  assert.notEqual(a.id, b.id)
  assert.notEqual(a.cookie, b.cookie)
  assert.deepEqual(await scan(send, code, a.cookie), a)

  const { threadId, userMessageId, serverMs } = (await send('send', { ...a, data: { text: 'only A' } })).data
  assert.ok(threadId)
  assert.ok(Number.isInteger(serverMs) && serverMs >= 0)
  assert.ok(userMessageId)
  assert.equal((await send('thread?id=' + threadId, a)).data.items[0].id, userMessageId)
  const state = (await send('state', { ...a, headers: { 'x-codex-identity': a.id } })).data
  assert.equal(state.guest, true)
  assert.equal(state.identity, a.id)
  assert.deepEqual([state.projects, state.requests, state.models], [[], [], []])
  assert.deepEqual(state.threads.map(row => [row.id, row.cwd, row.projectCwd]), [[threadId, '', '']])
  assert.deepEqual((await send('state', b)).data.threads, [])
  assert.deepEqual((await send('state', owner)).data.threads.map(x => x.id), ['one', 'two'])
  assert.equal((await send('thread?id=' + threadId, owner)).status, 404)
  for (const id of [threadId, 'one', 'two']) {
    assert.equal((await send('thread?id=' + id + '&cursor=any', b)).status, 404)
    assert.equal((await send('send', { ...b, data: { threadId: id, text: 'hello' } })).status, 404)
    assert.equal((await send('interrupt', { ...b, data: { threadId: id, turnId: 'x' } })).status, 404)
  }
  assert.equal((await send('respond', { ...b, data: { id: 'approval', approve: true } })).status, 403)
  for (const extra of [{ cwd: '/one' }, { files: [{ name: 'file' }] }, { model: 'x' }, { queue: true }, { owner: a.id }]) {
    assert.equal((await send('send', { ...b, data: { text: 'bad', ...extra } })).status, 403)
  }
  assert.equal((await send('send', { ...b, data: { text: 'only B' } })).status, 200)
  assert.equal((await send('send', { ...a, data: { text: 'follow up', threadId } })).status, 200)
  assert.deepEqual(model.inputs.map(input => input.map(m => m.text)), [
    ['only A'], ['only B'], ['only A', 'reply to only A', 'follow up'],
  ])
  assert.equal((await send('thread?id=' + threadId, a)).data.items.length, 4)
  assert.deepEqual((await send('state', b)).data.threads.map(row => row.title), ['only B'])
  assert.deepEqual(calls, [])
  await assert.rejects(bridge.state({ guest: true, projects: [] }), /游客/)
})

test('switching to guest rejects stale tabs and requires explicit logout before switching back', async t => {
  const { gateway, send, calls } = await fixture(t, undefined, guestModel())
  const owner = gateway.issue(false)
  const guest = gateway.issueGuest()
  const previous = await scan(send, owner.code)
  const next = await scan(send, guest.code, previous.cookie)
  assert.notEqual(next.id, previous.id)
  assert.notEqual(next.cookie, previous.cookie)
  assert.equal((await send('state', previous)).status, 401)
  const headers = { 'x-codex-identity': previous.id }
  for (const path of ['state', 'thread?id=one', 'events', 'send', 'respond', 'interrupt', 'logout']) {
    const data = ['send', 'respond', 'interrupt', 'logout'].includes(path) ? { text: 'old draft' } : undefined
    assert.equal((await send(path, { ...next, data, headers })).status, 401)
  }
  const { threadId } = (await send('send', { ...next, data: { text: 'keep' } })).data
  const denied = await send('pair', { ...next, data: { code: owner.code } })
  assert.equal(denied.status, 409)
  assert.equal(denied.headers['set-cookie'], undefined)
  assert.equal((await send('thread?id=' + threadId, next)).data.items[0].text, 'keep')
  assert.equal((await send('logout', { ...next, data: {} })).status, 200)
  const again = await scan(send, owner.code)
  assert.equal((await send('state', again)).data.projects.length, 2)
  assert.equal((await send('send', { ...again, headers: { 'x-codex-identity': next.id },
    data: { text: 'old guest draft', cwd: '/one' } })).status, 401)
  assert.deepEqual(calls, [])
})

test('guest QR rotation, cancellation, expiry and revocation leave personal grants independent', async t => {
  const { gateway, send } = await fixture(t, undefined, guestModel())
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const guest = gateway.issueGuest()
  const a = await scan(send, guest.code)
  assert.equal(guest.expiresAt, now + 3600000)
  gateway.issue(true)
  gateway.cancelPair()
  assert.equal(gateway.guestPair.code, guest.code)
  const personal = gateway.issue(true, ['/one'], true)
  const owner = await scan(send, personal.code)
  const current = gateway.issueGuest()
  assert.equal((await send('pair', { data: { code: guest.code } })).status, 401)
  gateway.cancelGuestPair()
  assert.equal((await send('pair', { data: { code: current.code } })).status, 401)
  assert.equal(gateway.pair.code, personal.code)
  const expired = gateway.issueGuest()
  now = expired.expiresAt
  assert.equal((await send('pair', { data: { code: expired.code } })).status, 401)
  gateway.expire()
  assert.equal(gateway.guestPair, undefined)
  assert.equal(gateway.pair.code, personal.code)
  const b = await scan(send, gateway.issueGuest().code)
  gateway.revoke(a.id)
  assert.equal(gateway.guestPair, undefined)
  assert.equal(gateway.pair.code, personal.code)
  assert.equal((await send('state', a)).status, 401)
  assert.equal((await send('state', b)).data.guest, true)
  assert.equal((await send('state', owner)).data.readOnly, true)
  const next = gateway.issueGuest()
  gateway.revoke(owner.id)
  assert.equal(gateway.guestPair.code, next.code)
  assert.equal(gateway.pair, undefined)
})

test('guest identities and private history survive a restart and disappear on logout or expiry', async t => {
  const file = privateFile(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const first = await fixture(t, file, guestModel())
  const { code } = first.gateway.issueGuest()
  const a = await scan(first.send, code), b = await scan(first.send, code)
  const post = browser => ({ ...browser, data: { text: 'private history' } })
  const { threadId } = (await first.send('send', post(a))).data
  const secondId = (await first.send('send', post(b))).data.threadId
  const data = readFileSync(file, 'utf8')
  assert.deepEqual(JSON.parse(data).devices, [])
  assert.ok(!data.includes(a.cookie.split('=')[1]) && !data.includes(code) && !data.includes('private history'))
  assert.equal(statSync(join(file, '..', 'guest-chats.sqlite')).mode & 0o777, 0o600)
  first.gateway.close()
  now += 7 * 86400 * 1000 - 1
  const { gateway, send } = await fixture(t, file, guestModel())
  assert.equal(gateway.guestPair, undefined)
  assert.equal((await send('state', a)).data.guest, true)
  assert.equal((await send('thread?id=' + threadId, a)).data.items[0].text, 'private history')
  assert.equal((await send('thread?id=' + threadId, b)).status, 404)
  assert.equal((await send('thread?id=one', a)).status, 404)
  assert.deepEqual(await scan(send, gateway.issueGuest().code, b.cookie), b)
  assert.equal((await send('logout', { ...a, data: {} })).status, 200)
  assert.equal((await send('state', a)).status, 401)
  assert.throws(() => gateway.guests.history(a, threadId), /未授权/)
  assert.equal((await send('thread?id=' + secondId, b)).status, 200)
  now++
  assert.equal((await send('state', b)).status, 401)
  gateway.expire()
  assert.throws(() => gateway.guests.history(b, secondId), /未授权/)
  gateway.close()
  const restarted = await fixture(t, file, guestModel())
  assert.equal(restarted.gateway.devices.size, 0)
})

test('an invalid grant file locks guests out without deleting their unexpired history', async t => {
  const file = privateFile(t)
  const first = await fixture(t, file, guestModel())
  const guest = await scan(first.send, first.gateway.issueGuest().code)
  const { threadId } = (await first.send('send', { ...guest, data: { text: 'preserve me' } })).data
  first.gateway.close()
  const saved = readFileSync(file)
  const misplaced = JSON.parse(saved)
  misplaced.devices = misplaced.guests
  misplaced.guests = []
  for (const damaged of ['{"version":', JSON.stringify(misplaced)]) {
    writeFileSync(file, damaged)
    const locked = await fixture(t, file, guestModel())
    assert.equal((await locked.send('state', guest)).status, 401)
    assert.equal((await locked.send('thread?id=' + threadId, guest)).status, 401)
    locked.gateway.close()
  }
  writeFileSync(file, saved)
  const restored = await fixture(t, file, guestModel())
  assert.equal((await restored.send('state', guest)).data.guest, true)
  const { items } = (await restored.send('thread?id=' + threadId, guest)).data
  assert.deepEqual(items.map(item => item.text), ['preserve me', 'reply to preserve me'])
})

test('only the guest who started a reply can stop it, and late replies never survive revocation', async t => {
  const pending = []
  const model = { close() {}, reply(input, signal) {
    const p = Promise.withResolvers()
    pending.push({ ...p, signal })
    return p.promise
  } }
  const { gateway, send } = await fixture(t, undefined, model)
  const { code } = gateway.issueGuest()
  const a = await scan(send, code), b = await scan(send, code)
  const post = { ...a, data: { text: 'slow' } }
  const { threadId } = (await send('send', post)).data
  const { turnId } = (await send('state', a)).data.threads[0]
  assert.ok(turnId)
  assert.equal((await send('send', post)).status, 409)
  assert.equal((await send('interrupt', { ...b, data: { threadId, turnId } })).status, 404)
  assert.equal(pending[0].signal.aborted, false)
  assert.equal((await send('interrupt', { ...a, data: { threadId, turnId } })).status, 200)
  assert.equal(pending[0].signal.aborted, true)
  assert.equal((await send('interrupt', { ...a, data: { threadId, turnId } })).status, 409)
  pending[0].resolve('ignored answer')
  const history = (await send('thread?id=' + threadId, a)).data
  assert.equal(history.items.length, 1)
  assert.equal(history.thread.status, 'interrupted')
  const next = (await send('send', post)).data.threadId
  const stream = await send('events', { ...a, stream: true })
  const ended = once(stream, 'end', { signal: AbortSignal.timeout(2000) })
  stream.resume()
  gateway.revoke(a.id)
  assert.equal(pending[1].signal.aborted, true)
  pending[1].resolve('discard')
  await ended
  assert.equal(gateway.guests.pending, 0)
  assert.throws(() => gateway.guests.history(a, next), /未授权/)
  assert.deepEqual((await send('state', b)).data.threads, [])
})

test('a guest sees a generic failure without provider diagnostics or tool output', async t => {
  const model = guestModel()
  model.reply = async () => { throw Error('local details: /private/account/config.json') }
  const { gateway, send, calls } = await fixture(t, undefined, model)
  const guest = await scan(send, gateway.issueGuest().code)
  const { threadId } = (await send('send', { ...guest, data: { text: 'hello' } })).data
  const history = (await send('thread?id=' + threadId, guest)).data
  assert.equal(history.thread.status, 'failed')
  assert.deepEqual(history.items.map(row => row.kind), ['user', 'error'])
  assert.doesNotMatch(JSON.stringify(history), /local details|private|account|config\.json/)
  assert.deepEqual(calls, [])
})

test('only a full personal device can query the sanitized Codex quota, including after a cache hit', async t => {
  const { gateway, send, pair, bridge, calls } = await fixture(t, undefined, guestModel())
  const full = { cookie: await pair(false) }
  const viewer = { cookie: await pair(true) }
  const restricted = { cookie: await pair(false, ['/one']) }
  const guest = await scan(send, gateway.issueGuest().code)
  const resetsAt = Math.floor(Date.now() / 1000) + 3600
  bridge.rpc.call = async method => {
    calls.push(method)
    return {
      accountId: 'do-not-expose', rateLimits: { limitId: 'another-model' },
      rateLimitsByLimitId: { codex: {
        limitId: 'codex', credits: { balance: 'private' }, planType: 'private',
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt },
        secondary: { usedPercent: 63, windowDurationMins: 10080 },
      } },
    }
  }
  assert.equal((await send('state', full)).data.canReadQuota, true)
  const response = await send('quota', full)
  assert.equal(response.status, 200)
  assert.deepEqual(response.data, { windows: [
    { minutes: 300, remaining: 0, resetAt: resetsAt * 1000 }, { minutes: 10080, remaining: 37 },
  ] })
  assert.deepEqual((await send('quota', full)).data, response.data)
  for (const device of [guest, viewer, restricted]) {
    assert.equal((await send('state', device)).data.canReadQuota, undefined)
    assert.equal((await send('quota', device)).status, 403)
  }
  assert.equal((await send('quota')).status, 401)
  assert.equal((await send('quota', { ...full, headers: { 'x-codex-identity': 'other' } })).status, 401)
  assert.deepEqual(calls, ['account/rateLimits/read'])
})

test('revoking a phone while the account RPC is pending suppresses quota delivery', async t => {
  const { gateway, send, pair, bridge } = await fixture(t)
  const phone = { cookie: await pair(false) }
  const { identity } = (await send('state', phone)).data
  const started = Promise.withResolvers()
  const reply = Promise.withResolvers()
  bridge.rpc.call = () => { started.resolve(); return reply.promise }
  const pending = send('quota', phone)
  await started.promise
  gateway.revoke(identity)
  reply.resolve({ rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300 } } })
  assert.equal((await pending).status, 401)
})

test('phone previews only raster images linked by an authorized assistant reply', async t => {
  const { bridge, gateway, send, pair } = await fixture(t, undefined, guestModel())
  const root = mkdtempSync(join(tmpdir(), 'phone-images-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bytes = readFileSync(new URL('../public/icon-192.png', import.meta.url))
  writeFileSync(join(root, '手机 1.png'), bytes)
  writeFileSync(join(root, 'fake.png'), '<svg></svg>')
  symlinkSync(join(root, '手机 1.png'), join(root, 'link.png'))
  const screenshot = '[效果图](手机%201.png)'
  const text = [
    '[说明](README.md) ' + screenshot + ' ![重复](<手机 1.png>) ![假图](fake.png) ![链接](link.png)',
    '![远程](https://example.com/test.png) ![上层](..%2Ftest.png) ![私有](.git/file.png)',
    '![其他](/etc/wrong.png) [脚本](example.svg) ![网络](//host/pic.jpg)',
    '```md', '![示例](example.png)', '```',
  ].join('\n')
  const items = ['user', 'command', 'assistant'].map(kind => ({ id: kind, kind, text }))
  const page = { thread: { id: 'one', cwd: root, projectCwd: root }, items }
  bridge.history = async (device, id, cursor) => {
    assert.equal(id, 'one')
    assert.equal(cursor, 'past')
    return page
  }
  const phone = { cookie: await pair(false) }
  const other = { cookie: await pair(false) }
  const history = 'thread?id=one&cursor=past'
  const rows = (await send(history, phone)).data.items
  assert.ok(!rows[0].images && !rows[1].images)
  const images = rows[2].images
  assert.deepEqual(images.map(i => i.alt), ['效果图', '假图', '链接'])
  const url = 'image?ref=' + images[0].ref
  assert.match(images[0].ref, /^[A-Za-z0-9_-]{43}$/)
  assert.deepEqual((await send(history, phone)).data.items[2].images, images)
  const res = await send(url, { ...phone, stream: true })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'image/png')
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.deepEqual(await buffer(res), bytes)
  for (const image of images.slice(1)) assert.equal((await send('image?ref=' + image.ref, phone)).status, 404)
  assert.equal((await send('image?path=' + encodeURIComponent(join(root, '手机 1.png')), phone)).status, 404)
  assert.equal((await send(url, other)).status, 404)
  assert.equal((await send(url)).status, 401)
  for (const viewer of [{ cookie: await pair(true) }, { cookie: await pair(false, ['/one']) }]) {
    assert.equal((await send(history, viewer)).data.items[2].images, undefined)
    assert.equal((await send(url, viewer)).status, 404)
  }
  const guest = await scan(send, gateway.issueGuest().code)
  assert.equal((await send(url, guest)).status, 404)
  items[2].text = '已移除图片引用'
  assert.equal((await send(url, phone)).status, 404)
  items[2].text = screenshot
  gateway.revoke((await send('state', phone)).data.identity)
  assert.equal((await send(url, phone)).status, 401)
})

test('WorkBuddy preview rechecks the separate device grant on every image read', async t => {
  const { add, workspace, home } = workBuddyFixture(t)
  const { id, threadId, file } = add()
  const bytes = readFileSync(new URL('../public/icon-192.png', import.meta.url))
  writeFileSync(join(workspace, 'preview.png'), bytes)
  writeFileSync(file, jsonl([{ type: 'message', role: 'assistant', sessionId: id,
    content: [{ type: 'output_text', text: '![预览](preview.png)' }] }]))
  const wb = new WorkBuddy({ home, profile: { ready: () => false } })
  const { gateway, send, pair } = await fixture(t, undefined, undefined, wb)
  const phone = { cookie: await pair(false) }
  const identity = (await send('state', phone)).data.identity
  gateway.setWorkBuddy(identity, true)
  const history = await send('thread?id=' + encodeURIComponent(threadId), phone)
  const url = 'image?ref=' + history.data.items[0].images[0].ref
  const res = await send(url, { ...phone, stream: true })
  assert.deepEqual(await buffer(res), bytes)
  gateway.setWorkBuddy(identity, false)
  assert.equal((await send(url, phone)).status, 404)
})

test('only an authenticated personal device with its matching identity may negotiate a direct channel', async t => {
  const { gateway, send } = await fixture(t, undefined, guestModel())
  const personal = await scan(send, gateway.issue(true, ['/one']).code)
  const guest = await scan(send, gateway.issueGuest().code)
  const call = (cookie, id) => send('direct', {
    data: {}, cookie, headers: { 'x-codex-identity': id },
  })
  const calls = []
  gateway.peers.answer = async device => {
    calls.push(device)
    return { sdp: 'test answer' }
  }
  assert.equal((await send('ping')).status, 401)
  gateway.peers.available = () => false
  assert.deepEqual((await send('ping', personal)).data, { route: 'public', directAvailable: false })
  assert.equal((await call(personal.cookie, personal.id)).status, 503)
  assert.equal(calls.length, 0)
  gateway.peers.available = () => true
  assert.deepEqual((await send('ping', personal)).data, { route: 'public', directAvailable: true })
  assert.deepEqual((await send('ping', guest)).data, { route: 'public', directAvailable: false })
  assert.equal((await send('state', personal)).data.transport, 'public')
  assert.equal((await call(undefined, personal.id)).status, 401)
  assert.equal((await send('direct', { cookie: personal.cookie, data: {} })).status, 403)
  assert.equal((await call(personal.cookie, guest.id)).status, 401)
  assert.equal((await call(guest.cookie, guest.id)).status, 403)
  assert.equal((await call(personal.cookie, personal.id)).status, 200)
  assert.equal(calls[0].readOnly, true)
  assert.deepEqual(calls[0].projects, ['/one'])
  gateway.revoke(personal.id)
  assert.equal((await call(personal.cookie, personal.id)).status, 401)
  assert.equal(calls.length, 1)
})

test('file access requires a separate local grant, with identity binding, persistence and immediate revocation', async t => {
  const file = privateFile(t)
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mobile-docs-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, '文档.txt'), 'local file')
  const storage = () => new FileTransfers({ db: join(dir, 'absent.sqlite'), inbox: join(dir, 'inbox') })
  const { gateway, send } = await fixture(t, file, guestModel())
  gateway.files = storage()
  const phone = await scan(send, gateway.issue(true, []).code)
  const other = await scan(send, gateway.issue(false, []).code)
  const guest = await scan(send, gateway.issueGuest().code)
  const limited = await scan(send, gateway.issue(true, ['/one']).code)
  const scope = { library: true, upload: false, folders: [dir] }
  const request = { ...phone, headers: { 'x-codex-identity': phone.id } }
  const list = 'files?view=folders'
  assert.equal((await send('state', request)).data.files, undefined)
  assert.equal((await send(list, request)).status, 403)
  assert.notEqual((await send('files', { ...request, data: scope })).status, 200)
  for (const d of [guest, limited]) assert.throws(() => gateway.setFiles(d.id, scope), { status: 403 })
  assert.throws(() => gateway.setFiles(phone.id, { ...scope, upload: true }))
  assert.throws(() => gateway.setFiles(phone.id, { ...scope, folders: ['/'] }))
  gateway.setFiles(phone.id, scope)
  const state = (await send('state', request)).data.files
  assert(state.library && state.folders && !state.upload && state.version)
  assert(!JSON.stringify(state).includes(dir))
  assert.equal((await send(list, phone)).status, 403)
  assert.equal((await send(list, { ...request, cookie: other.cookie })).status, 401)
  const root = (await send(list, request)).data.items[0]
  assert(root.folder)
  const entry = (await send(list + '&folder=' + root.ref, request)).data.items[0]
  assert.equal(entry.name, '文档.txt')
  const get = 'file?ref=' + entry.ref + '&offset=0'
  const raw = await send(get, { ...request, stream: true })
  assert.equal(raw.statusCode, 200)
  assert.equal(raw.headers['content-disposition'], 'attachment')
  assert.equal((await buffer(raw)).toString(), 'local file')
  assert.equal((await send('upload', { ...request, data: {} })).status, 403)
  gateway.setFiles(other.id, scope)
  assert.equal((await send(get, { ...other, headers: { 'x-codex-identity': other.id } })).status, 404)
  const next = await fixture(t, file, guestModel())
  next.gateway.files = storage()
  assert((await next.send('state', request)).data.files.library)
  assert.equal((await next.send(get, request)).status, 404)
  next.gateway.setFiles(phone.id, { library: false, folders: [], upload: false })
  assert.equal((await next.send(list, request)).status, 403)
  assert.equal((await next.send('state', request)).data.files, undefined)
})

test('chunked uploads are bound to their owner, cancellable, isolated and never overwrite existing files', async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mobile-upload-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const inbox = join(dir, 'inbox')
  const { gateway, send } = await fixture(t)
  gateway.files = new FileTransfers({ db: join(dir, 'absent.sqlite'), inbox })
  const grant = { library: false, folders: [], upload: true }
  const phone = await scan(send, gateway.issue(false, []).code)
  const other = await scan(send, gateway.issue(false, []).code)
  for (const d of [phone, other]) gateway.setFiles(d.id, grant)
  const post = (data, d = phone) => send('upload', { data, cookie: d.cookie, headers: { 'x-codex-identity': d.id } })
  const find = async (d, view) => (await send('files?view=' + view + '&query=' + encodeURIComponent('测试文件'),
    { cookie: d.cookie, headers: { 'x-codex-identity': d.id } })).data.items
  gateway.setFiles(other.id, { ...grant, library: true })
  const first = Buffer.alloc(512 * 1024, 81)
  const name = '测试文件.txt'
  const start = { name, size: first.length + 1, offset: 0, data: first.toString('base64') }
  const end = token => ({ token, name, size: start.size, offset: first.length, data: 'QQ==' })
  for (const invalid of ['../escape', '.hidden', '/tmp/absolute', 'private_key.pem', 'foo/bar', 'bad:stream']) {
    assert.equal((await post({ name: invalid, data: '', size: 0, offset: 0 })).status, 400)
  }
  const { token } = (await post(start)).data
  assert(token)
  assert(!readdirSync(inbox).includes(name))
  assert.deepEqual(await find(other, 'recent'), [])
  assert.equal((await post(end(token), other)).status, 409)
  assert.equal((await post({ ...end(token), offset: 1 })).status, 409)
  assert.equal((await post(end(token))).data.done, true)
  assert.deepEqual((await find(phone, 'folders')).map(f => f.name), [name])
  assert.deepEqual((await find(other, 'recent')).map(f => f.name), [name])
  const expected = Buffer.concat([first, Buffer.from('A')])
  assert.deepEqual(readFileSync(join(inbox, name)), expected)
  assert.equal((await post(start)).status, 409)
  assert.deepEqual(readFileSync(join(inbox, name)), expected)
  const another = { ...start, name: 'second.txt' }
  const cancel = await post(another)
  assert((await post({ cancel: true, token: cancel.data.token })).data.cancelled)
  assert.deepEqual(readdirSync(inbox), [name])
  const pending = await post(another)
  assert(pending.data.token)
  gateway.setFiles(phone.id, { ...grant, upload: false })
  assert.deepEqual(readdirSync(inbox), [name])
  assert.equal((await post(end(pending.data.token))).status, 403)
  assert.equal((await post({ name: '空文件.txt', data: '', size: 0, offset: 0 }, other)).data.done, true)
})

test('temporary FileHub delivery grants a single version only to the selected personal phone', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mobile-delivery-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'manifest.txt')
  const index = join(dir, 'index.sqlite')
  writeFileSync(path, 'hello')
  const db = new DatabaseSync(index)
  t.after(() => db.close())
  db.exec('CREATE TABLE files(id INTEGER PRIMARY KEY, path TEXT UNIQUE, meta TEXT NOT NULL)')
  db.prepare('INSERT INTO files VALUES (?,?,?)').run(1, path, JSON.stringify({ id: 1, path, sensitive: false }))
  const { gateway, send } = await fixture(t, privateFile(t), guestModel())
  gateway.files = new FileTransfers({ db: index, inbox: join(dir, 'inbox') })
  const phone = await scan(send, gateway.issue(true, []).code)
  const other = await scan(send, gateway.issue(false, []).code)
  const guest = await scan(send, gateway.issueGuest().code)
  const limited = await scan(send, gateway.issue(true, ['/one']).code)
  const request = { ...phone, headers: { 'x-codex-identity': phone.id } }
  const offer = { id: phone.id, fileId: 1, path }
  for (const d of [guest, limited]) assert.throws(() => gateway.dropFile({ ...offer, id: d.id }), { status: 403 })
  assert.throws(() => gateway.dropFile({ ...offer, fileId: 2 }))
  gateway.dropFile(offer)
  const { data } = await send('state', request)
  assert.equal(data.drop.name, 'manifest.txt')
  assert(!JSON.stringify(data.drop).includes(dir))
  assert.equal(data.files, undefined)
  assert.equal((await send('files', request)).status, 403)
  const device = [...gateway.devices.values()].find(d => d.id === phone.id)
  const delivery = () => gateway.phoneStatus(device).delivery
  assert(gateway.phoneStatus(device).lastSeen > 0)
  assert.equal(delivery().status, 'waiting')
  assert.equal(delivery().fileId, 1)
  const receipt = (ref, target = request) => send('drop/received', { ...target, data: { ref } })
  assert.equal((await receipt(data.drop.ref)).status, 409)
  const get = 'file?ref=' + data.drop.ref
  const peer = { ...other, headers: { 'x-codex-identity': other.id } }
  assert.equal((await send(get, peer)).status, 403)
  const response = await send(get, { ...request, stream: true })
  assert.equal((await buffer(response)).toString(), 'hello')
  assert.equal(delivery().status, 'sent')
  assert.equal(delivery().sent, 5)
  assert.equal((await receipt(data.drop.ref, peer)).status, 409)
  assert.equal((await receipt(data.drop.ref)).status, 200)
  assert.equal(delivery().status, 'received')
  assert.equal((await send(get, request)).status, 403)
  gateway.dropFile(offer)
  const pending = delivery().ref
  assert.throws(() => gateway.cancelDrop({ id: phone.id, reference: data.drop.ref }))
  gateway.cancelDrop({ id: phone.id, reference: pending })
  assert.equal(delivery().status, 'revoked')
  assert.equal((await send('file?ref=' + pending, request)).status, 403)
  assert.equal((await receipt(pending)).status, 409)
  gateway.dropFile(offer)
  const current = 'file?ref=' + (await send('state', request)).data.drop.ref
  db.exec("UPDATE files SET meta=json_set(meta,'$.sensitive',1)")
  assert.equal((await send(current, request)).status, 404)
  assert.throws(() => gateway.dropFile(offer))
  gateway.revoke(phone.id)
  assert.equal((await send(current, request)).status, 401)
})

test('Connect membership is bound to one local personal device, never an implicit remote grant', async t => {
  const { Connect } = await import('../server/connect.mjs')
  const { connectStore } = await import('../server/connect-store.mjs')
  const { dirname } = await import('node:path')
  const dir = dirname(privateFile(t))
  const store = connectStore(dir, origin, () => Buffer.alloc(32, 12))
  const { gateway:g, send } = await fixture(t, undefined, guestModel())
  const personal = await scan(send, g.issue(false).code)
  const second = await scan(send, g.issue(false).code)
  const guest = await scan(send, g.issueGuest().code)
  const opt = ({cookie,id},data) => ({cookie, headers:{'x-codex-identity':id},data})
  const admin = {id:'a'.repeat(22),owner:true,name:'Mac',expiresAt:Date.now()+500000}
  const member = {...admin,id:'b'.repeat(22),owner:false,pending:true,name:'phone'}
  const token = 's'.repeat(43)
  const members = [admin]
  const cloud = async (path,key,q) => {
    if (path === 'enroll') {
      if (q.id) { assert.equal(q.id,admin.id);members.push(member) }
      return {token,device:q.id ? member : admin}
    }
    assert.equal(key,token)
    if (path === 'heartbeat') return { turnAvailable: true }
    if (path === 'relay') {
      assert.equal(q.id, member.id)
      assert.equal(q.purpose, 'data')
      const end = Math.floor(Date.now()/1000) + 240
      const fixture = x => ({ username:end+':'+x.repeat(32), credential:x.repeat(27)+'=', expiresAt:end*1000 })
      return { phone:fixture('a'), host:fixture('b') }
    }
    if (path === 'devices') return structuredClone(members)
    if (path === 'approve') member.pending = false
    if (path === 'revoke') members.pop()
  }
  const dropped = []
  g.connect = new Connect(store,()=>g.devices.values(),()=>{},id=>dropped.push(id),cloud)
  const join = {operation:'join',code:'C'.repeat(22),name:'phone'}
  await g.connect.run(join)
  assert.equal((await send('connect',opt(guest,join))).status,403)
  assert.equal((await send('connect',opt(personal,{operation:'invite'}))).status,403)
  const pending = await send('connect',opt(personal,join))
  assert.equal(pending.data.pending,true)
  assert.deepEqual(pending.data.devices,[])
  assert.equal((await send('connect',opt(second))).data.id,undefined)
  g.peers.available = ()=>true
  g.peers.answer = async (d,offer,handler,publicMode) => ({publicMode})
  const attempt = who => send('direct',opt(who,{p2p:true}))
  assert.equal((await attempt(personal)).status,403)
  await g.connect.run({operation:'approve',id:member.id})
  assert.equal((await send('ping',opt(personal))).data.p2pAvailable,true)
  assert.equal((await attempt(personal)).data.publicMode,true)
  assert.equal((await send('turn',opt(second,{}))).status,403)
  assert.equal((await send('turn',opt(personal,{purpose:'desktop'}))).status,403)
  assert.equal((await send('turn',opt(personal,{purpose:'other'}))).status,403)
  const relayOffer = () => send('direct',opt(personal,{p2p:true,turn:true,relayPorts:[49160]}))
  assert.equal((await relayOffer()).status,403)
  const managed = async () => (await send('turn',opt(personal,{managed:true}))).data.leaseId
  const cancel = async releaseTurn => (await send('turn',opt(personal,{releaseTurn}))).data.released
  const older = await managed()
  assert.match(older,/^[\w-]{32}$/)
  assert.equal((await relayOffer()).status,403)
  assert.equal(await cancel(older),true)
  const newer = await managed()
  assert.notEqual(newer,older)
  assert.equal(await cancel(older),false)
  assert.equal(await cancel(newer),true)
  const {data:lease}=await send('turn',opt(personal,{}))
  assert.equal((await send('turn',opt(personal,{}))).status,429)
  assert.equal(lease.ice.credential,'a'.repeat(27)+'=')
  assert.ok(!JSON.stringify(lease).includes('b'.repeat(27)))
  assert.equal((await relayOffer()).status,200)
  assert.equal((await relayOffer()).status,403)
  assert.equal((await send('turn',opt(personal,{}))).status,200)
  assert.equal((await attempt(second)).status,403)
  assert.equal((await send('desktop',opt(personal,{}))).status,403)
  assert.equal(g.connect.status().devices[1].localId,personal.id)
  assert.ok(!JSON.stringify((await send('connect',opt(personal))).data).includes(personal.id))
  assert.ok(!JSON.stringify(g.connect.status()).includes(token))
  assert.ok(!readFileSync(joinPath()).includes(token))
  function joinPath(){return dir+'/'+readdirSync(dir).find(x=>x.endsWith('.bin'))}
  assert.equal(store.load().phones.length,1)
  await g.connect.run({operation:'revoke',id:member.id})
  assert.ok(dropped.includes(personal.id))
  assert.equal((await relayOffer()).status,403)
  assert.equal((await attempt(personal)).status,403)
  assert.equal((await send('direct',opt(personal,{}))).status,200)
})

test('owner can link a previously paired phone, restore it, and revoke without granting any other access', async t => {
  const { Connect } = await import('../server/connect.mjs')
  const host = { id:'a'.repeat(22), token:'s'.repeat(43), owner:true, expiresAt:Date.now()+600000 }
  const phone = { name:'Android', id:'old-phone', readOnly:true, projects:[], createdAt:Date.now()-3600000 }
  const phones = [phone, {...phone,id:'guest',guest:true}, {...phone,id:'limited',projects:['/one']},
    {...phone,id:'expired',createdAt:0}]
  let saved = { host, phones:[] }, links = 0, failSave = false
  const store = { load:()=>structuredClone(saved), save:s=>{ if(failSave) throw Error(); saved=structuredClone(s) } }
  const list = [host]
  const cloud = async (path,key,q) => {
    if (path === 'heartbeat') return {turnAvailable:true}
    if (path === 'devices') return structuredClone(list)
    if (path === 'link') {
      links++
      const device = { id:'b'.repeat(22), owner:false, pending:false, name:q.name, expiresAt:host.expiresAt }
      list.push(device)
      return {device,token:'p'.repeat(43)}
    }
    if (path === 'revoke') list.pop()
  }
  async function restore() {
    const {promise,resolve} = Promise.withResolvers()
    const group = new Connect(store,()=>phones,resolve,()=>{},cloud)
    t.after(()=>group.close())
    await promise
    return group
  }
  const group = await restore()
  const link = {operation:'link',id:phone.id}
  for(const d of phones.slice(1)) await assert.rejects(group.run({...link,id:d.id}))
  await assert.rejects(group.run(link,phone))
  assert.equal(links,0)
  failSave = true
  await assert.rejects(group.run(link))
  assert.equal(list.length,1)
  assert.equal(group.allowed(phone),false)
  failSave = false
  await group.run(link)
  await group.run(link)
  assert.equal(links,2)
  assert.equal(phone.readOnly,true)
  assert.equal(group.canRelay(phone),true)
  group.close()
  const restored = await restore()
  assert.equal(restored.allowed(phone),true)
  await restored.run({operation:'revoke',id:list[1].id})
  assert.equal(restored.allowed(phone),false)
  assert.equal(saved.phones.length,0)
})

test('one-time desktop pairing consumes the code only once and keeps the claim off the wire and disk', async t => {
  const file = privateFile(t)
  const { gateway, send } = await fixture(t, file, guestModel())
  gateway.files = new FileTransfers({ inbox: join(realpathSync(join(file, '..')), 'inbox') })
  const ticket = 'a'.repeat(32)
  assert.throws(() => gateway.issueAnytime('bad'))
  const before = Date.now()
  const pair = gateway.issueAnytime(ticket)
  assert.equal(pair.anytime, true)
  assert.ok(pair.expiresAt >= before + 120000 && pair.expiresAt <= Date.now() + 120000)
  assert.ok(!JSON.stringify(pair).includes(ticket))
  await scan(send, gateway.issueGuest().code)
  assert.equal([...gateway.devices.values()][0].files, undefined)
  assert.equal(gateway.anytimeClaim, undefined)
  assert.equal(gateway.pair, pair)
  const redeem = () => send('pair', { data:{code:pair.code} })
  const both = await Promise.all([redeem(),redeem()])
  assert.deepEqual(both.map(r => r.status).sort(), [200,401])
  const success = both.find(r => r.status === 200)
  const d = [...gateway.devices.values()].find(d => d.id === success.data.identity)
  assert.deepEqual(gateway.anytimeClaim, {ticket,id:d.id,createdAt:d.createdAt})
  const inboxOnly = { library:false, folders:[], upload:true }
  const scope = ({ library, folders, upload }) => ({ library, folders, upload })
  assert.deepEqual(scope(d.files), inboxOnly)
  const restored = await fixture(t, file, guestModel())
  assert.deepEqual(scope([...restored.gateway.devices.values()].find(x => x.id === d.id).files), inboxOnly)
  assert.equal(gateway.pair, undefined)
  assert.equal(gateway.desktop.allowed(d), false)
  const cookie = success.headers['set-cookie'][0].split(';')[0]
  const state = await send('state',{cookie})
  assert.equal(state.status,200)
  for (const s of [JSON.stringify(success),JSON.stringify(state),readFileSync(file,'utf8')]) {
    assert.ok(!s.includes(ticket))
    assert.ok(!s.includes('anytimeClaim'))
  }
  gateway.revoke(d.id)
  assert.equal(gateway.anytimeClaim, undefined)
})

test('anytime code works on an existing personal pairing, never renews or transfers to regular codes', async t => {
  const { gateway, send } = await fixture(t)
  gateway.files = new FileTransfers({ inbox: join(realpathSync(join(privateFile(t), '..')), 'inbox') })
  const ticket = 'b'.repeat(32)
  const phone = await scan(send,gateway.issue(false,[],true).code)
  const device = [...gateway.devices.values()][0]
  assert.equal(device.files, undefined)
  const same = await scan(send,gateway.issueAnytime(ticket).code,phone.cookie)
  assert.deepEqual(same,phone)
  assert.equal(device.files.upload, true)
  gateway.setFiles(phone.id, { library:true, folders:[], upload:false })
  const custom = device.files
  await scan(send,gateway.issueAnytime(ticket).code,phone.cookie)
  assert.equal(device.files, custom)
  gateway.setFiles(phone.id, { library:false, folders:[], upload:false })
  await scan(send,gateway.issue(false).code,phone.cookie)
  assert.equal(device.files, undefined)
  gateway.files.prepareInbox = () => { throw Error('unavailable') }
  await scan(send,gateway.issueAnytime(ticket).code,phone.cookie)
  assert.equal(device.files, undefined)
  assert.equal(gateway.anytimeClaim.id,phone.id)
  gateway.cancelPair()
  assert.equal(gateway.anytimeClaim,undefined)
  const expiring = gateway.issueAnytime(ticket)
  expiring.expiresAt = Date.now()-1
  gateway.expire()
  assert.equal(gateway.pair,undefined)
  assert.equal((await send('pair',{data:{code:expiring.code}})).status,401)
  const prior = gateway.issueAnytime(ticket)
  const normal = gateway.issue(false)
  assert.equal((await send('pair',{data:{code:prior.code}})).status,401)
  await scan(send,normal.code)
  assert.equal(gateway.anytimeClaim,undefined)
  assert.equal(gateway.pair,normal)
})
