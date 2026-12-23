import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { Readable } from 'node:stream'
import { GroupClient } from '../server/group-client.mjs'

const device = { id: 'a'.repeat(22), name: 'Mac', expiresAt: Date.now() + 600000, pending: false }
const peer = 'b'.repeat(22)
const token = 't'.repeat(43)
const prompt = { id: 's'.repeat(22), target: device.id, source: peer, purpose: 'chat',
  expiresAt: Date.now() + 60000, approved: false }

// Keep timing/revocation tests independent of sockets. The Go integration
// test exercises the HTTPS and WSS transports with an actual coordinator.
function setup(t) {
  const calls = [], updates = []
  const replies = {
    heartbeat: [204], devices: [200, [device]], 'hosts/start': [201, { generation: 'g'.repeat(22) }],
    'sessions/inbox': [200, [prompt]], 'sessions/approve': [204],
  }
  t.mock.method(http, 'request', (url, options) => {
    const req = new EventEmitter()
    req.end = data => {
      const path = new URL(url).pathname.slice(4)
      calls.push({ url, options, path, data: data && JSON.parse(data) })
      const [statusCode, body] = replies[path]
      const reply = () => req.emit('response', Object.assign(
        Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { statusCode }))
      if (statusCode === 'wait') requests.push(reply)
      else reply()
    }
    return req
  })
  const requests = []
  const config = { lab: true, device, token, gateway: { refreshGroupPortal: (...args) => updates.push(args) } }
  const client = new GroupClient(config)
  t.after(() => client.stop())
  return { client, calls, updates, requests, replies, config }
}

test('lab only, explicit live device, no ambient destination or persisted credentials', async t => {
  const { client, calls, config } = setup(t)
  for (const opt of [{ lab: false }, { port: 17863 }, { port: '17864' }, { token: 'bad' },
    { device: { ...device, pending: true } }, { device: { ...device, expiresAt: 1 } }]) {
    assert.throws(() => new GroupClient({ ...config, ...opt }))
  }
  await client.start()
  assert.deepEqual(calls.map(c => c.path), ['heartbeat', 'devices', 'hosts/start'])
  for (const { url, path, options } of calls) {
    assert.equal(url, 'http://127.0.0.1:17864/v2/' + path)
    assert.equal(options.headers.Host, 'connect.example.invalid')
    assert.equal(options.headers.Authorization, 'Bearer ' + token)
    assert.equal(options.agent, false)
  }
  assert.equal(JSON.stringify(client), '{}')
  await assert.rejects(client.start(), { status: 409 })
})

test('renewal retains the host generation, coalesces refreshes and closes on revoked membership', async t => {
  const { client, calls, updates, replies } = setup(t)
  await client.start()
  await Promise.all([client.refresh(), client.refresh()])
  assert.equal(calls.filter(c => c.path === 'heartbeat').length, 2)
  assert.equal(calls.filter(c => c.path === 'hosts/start').length, 1)
  assert.equal(updates[0][1], updates[1][1])
  assert.ok(updates[0][0].expiresAt <= Date.now() + 45000)
  replies.heartbeat = [503]
  await assert.rejects(client.refresh(), { status: 503 })
  assert.equal(updates.length, 2)
  replies.heartbeat = [401]
  await assert.rejects(client.refresh(), { status: 401 })
  assert.deepEqual(updates.at(-1), [])
  await assert.rejects(client.devices(), { status: 403 })
})

test('local approval is explicit and bound to the current immutable inbox prompt', async t => {
  const { client, calls } = setup(t)
  await client.start()
  const [row] = await client.inbox()
  assert.ok(Object.isFrozen(row))
  await assert.rejects(client.approve({ ...row }), { status: 403 })
  assert.equal(calls.filter(c => c.path === 'sessions/approve').length, 0)
  await client.approve(row)
  assert.deepEqual(calls.at(-1).data, { id: row.id, purpose: row.purpose, generation: 'g'.repeat(22) })
  await assert.rejects(client.approve(row), { status: 403 })
  const [old] = await client.inbox()
  await client.reconnect()
  await assert.rejects(client.approve(old), { status: 403 })
})

test('rejects substituted requests, handoffs, redirects and oversized directory data', async t => {
  const { client, replies } = setup(t)
  await client.start()
  await assert.rejects(client.request(device.id, 'desktop'), { status: 400 })
  await assert.rejects(client.request(peer, 'other'), { status: 400 })
  replies.sessions = [201, { ...prompt, target: peer, source: device.id }]
  await assert.rejects(client.request(peer, 'files'), { status: 502 })
  replies['sessions/handoff'] = [201, { id: peer, code: token, expiresAt: prompt.expiresAt }]
  await assert.rejects(client.handoff(prompt.id), { status: 502 })
  replies['sessions/inbox'] = [200, [{ ...prompt, target: peer }]]
  await assert.rejects(client.inbox(), { status: 502 })
  replies.devices = [302]
  await assert.rejects(client.devices(), { status: 502 })
  replies.devices = [200, 'X'.repeat(65536)]
  await assert.rejects(client.devices(), { status: 502 })
})

test('stop aborts in-flight renewal so a stale reply cannot replace the new host', async t => {
  const { client, replies, requests, calls, updates } = setup(t)
  await client.start()
  replies.heartbeat = ['wait']
  const refreshing = client.refresh()
  const { signal } = calls.at(-1).options
  replies.heartbeat = [204]
  await client.reconnect()
  assert.equal(signal.aborted, true)
  requests[0]()
  await assert.rejects(refreshing)
  assert.equal(updates.length, 3)
  assert.equal(updates.at(-1)[0].id, device.id)
})
