import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { Connect } from '../server/connect.mjs'
import { GroupClient } from '../server/group-client.mjs'
import { GroupRoutes } from '../server/group-routes.mjs'

const token = 't'.repeat(43), code = 'h'.repeat(43), generation = 'g'.repeat(22)
const user = { id: 'a'.repeat(22), pending: false, name: 'Mac', online: true, expiresAt: Date.now() + 600000 }
const target = { ...user, id: 'b'.repeat(22) }
const phone = { ...user, id: 'c'.repeat(22) }
const device = { id: 'local', projects: [] }
const inbound = { id: 'i'.repeat(22), source: target.id, target: user.id, purpose: 'desktop',
  approved: false, redeemed: false, expiresAt: Date.now() + 60000 }
const outbound = { ...inbound, id: 'o'.repeat(22), source: user.id, target: target.id, purpose: 'pair', approved: true }
const approve = { operation: 'routeApprove', id: inbound.id }
const open = { operation: 'routeOpen', id: outbound.id }

function fixture(t, enabled = true) {
  const requests = [], portals = []
  const gateway = { refreshGroupPortal: (...args) => portals.push(args) }
  const devices = [user, target, phone]
  const listing = { targets: [target.id], incoming: [{ ...inbound, ticket: token }], outgoing: [outbound] }
  const replies = {
    heartbeat: [200, { turnAvailable: true }], devices: [200, devices],
    'hosts/start': [201, { generation }], 'sessions/list': [200, listing],
    'sessions/handoff': [201, { id: outbound.id, code, expiresAt: outbound.expiresAt }],
    'sessions/approve': [204], 'sessions/close': [204],
    sessions: [201, { ...outbound, purpose: 'desktop', approved: false, id: 'n'.repeat(22) }],
  }
  t.mock.method(https, 'request', (url, options) => {
    const req = new EventEmitter()
    req.end = data => {
      const path = new URL(url).pathname.slice(4)
      requests.push({ url, options, path, payload: data && JSON.parse(data) })
      const [statusCode, result] = replies[path]
      req.emit('response', Object.assign(Readable.from(
        result === undefined ? [] : [Buffer.from(JSON.stringify(result))]), { statusCode }))
    }
    return req
  })
  const store = { load: () => ({ host: { ...user, token }, phones: [[device.id, { ...phone, token }]] }), save() {} }
  const call = async path => path === 'devices' ? devices : undefined
  const connect = new Connect(store, () => [device], () => {}, () => {}, call, undefined,
    { gateway, enableGroupRoutes: enabled })
  t.after(() => connect.close())
  return { connect, requests, listing, replies, portals, gateway }
}

test('disabled by default and production transport never accepts the loopback override', async t => {
  const { connect, requests, gateway } = fixture(t, false)
  await tick()
  assert.equal(requests.length, 0)
  assert.equal(connect.status().routes, undefined)
  await assert.rejects(connect.run(open), { status: 403 })
  const production = { production: true, gateway, device: user, token }
  for (const opt of [{ lab: true }, { port: 17864 }, { ca: 'custom' }]) {
    assert.throws(() => new GroupClient({ ...production, ...opt }))
  }
})

test('authenticated desktop only, immutable participant projection and single caller handoff', async t => {
  const { connect, requests, portals } = fixture(t)
  await tick()
  assert.equal(portals.length, 1)
  assert.equal(portals[0][1], generation)
  const state = connect.status().routes
  assert.deepEqual(state, { targets: [target.id], incoming: [inbound], outgoing: [outbound] })
  assert.ok(Object.isFrozen(state.incoming[0]))
  assert.equal(connect.status(device).online, true)
  assert.equal(connect.status(device).routes, undefined)
  const request = { operation: 'routeRequest', purpose: 'desktop', id: target.id }
  for (const q of [request, open, approve, { operation: 'routeClose', id: inbound.id }]) {
    await assert.rejects(connect.run(q, device), { status: 403 })
  }
  for (const q of [{ ...approve, id: outbound.id }, { ...open, id: inbound.id },
    { ...request, id: phone.id }, { ...request, purpose: 'files' }]) {
    await assert.rejects(connect.run(q), { status: 403 })
    await tick()
  }
  assert.equal(requests.filter(r => r.path.startsWith('sessions') && r.path !== 'sessions/list').length, 0)
  await connect.run({ ...approve, purpose: 'pair', generation: 'untrusted' })
  assert.equal(connect.status().routes.incoming[0].approved, true)
  await assert.rejects(connect.run(approve), { status: 403 })
  assert.deepEqual(requests.find(r => r.path === 'sessions/approve').payload,
    { id: inbound.id, purpose: 'desktop', generation })
  const result = await connect.run({ ...open, target: phone.id })
  assert.deepEqual(result, { routeHandoff: { id: outbound.id, code, target: target.id, purpose: 'pair' } })
  for (const secret of [token, code, generation]) assert.ok(!JSON.stringify(connect.status()).includes(secret))
  await connect.run(request)
  await assert.rejects(connect.run(request), { status: 409 })
  assert.deepEqual(requests.find(r => r.path === 'sessions').payload, { id: target.id, purpose: 'desktop' })
  await connect.run({ operation: 'routeClose', id: inbound.id })
  assert.equal(connect.status().routes.incoming.length, 0)
  assert.deepEqual(requests.find(r => r.path === 'sessions/close').payload, { id: inbound.id })
  for (const { url, path, options } of requests) {
    assert.equal(url, 'https://connect.example.invalid/v2/' + path)
    assert.equal(options.rejectUnauthorized, true)
    assert.equal(options.headers.Authorization, 'Bearer ' + token)
  }
  await connect.run({ operation: 'leave' })
  await tick()
  assert.equal(connect.status().routes, undefined)
  assert.deepEqual(portals.at(-1), [])
})

test('a poll started before a decision cannot re-open a closed prompt', async t => {
  const pending = Promise.withResolvers()
  const current = { incoming: [inbound], outgoing: [], targets: [target.id] }
  let stale = false
  const routes = new GroupRoutes({ sessions: async () => stale ? pending.promise : current,
    async closeSession() {}, stop() {} })
  t.after(() => routes.close())
  await routes.refresh()
  stale = true
  const poll = routes.refresh()
  await routes.run({ operation: 'routeClose', id: inbound.id })
  pending.resolve(current)
  await poll
  assert.equal(routes.status().incoming.length, 0)
})

test('rejects corrupted, cross-participant and duplicate projections', async t => {
  const { gateway, replies } = fixture(t, false)
  const client = new GroupClient({ production: true, gateway, token, device: user })
  t.after(() => client.stop())
  await client.start()
  for (const row of [{ ...inbound, target: phone.id }, { ...inbound, approved: 'yes' },
    { ...inbound, redeemed: true }, { ...inbound, purpose: 'chat' }, null]) {
    replies['sessions/list'] = [200, { incoming: [row], outgoing: [], targets: [] }]
    await assert.rejects(client.sessions(), { status: 502 })
  }
  replies['sessions/list'] = [200, { incoming: [inbound, inbound], outgoing: [], targets: [] }]
  await assert.rejects(client.sessions(), { status: 502 })
})

test('expired snapshot, concurrent decisions and stale handoff after shutdown fail closed', async t => {
  const pending = Promise.withResolvers()
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const routes = new GroupRoutes({
    sessions: async () => ({ targets: [], incoming: [], outgoing: [outbound] }),
    handoff: () => pending.promise, stop() {},
  })
  t.after(() => routes.close())
  await routes.refresh()
  Date.now.mock.mockImplementation(() => now + 11000)
  await assert.rejects(routes.run(open), { status: 403 })
  await routes.refresh()
  const result = routes.run(open)
  await assert.rejects(routes.run(open), { status: 409 })
  routes.close()
  pending.resolve({ id: outbound.id, code })
  await assert.rejects(result, { status: 403 })
  assert.equal(routes.status(), undefined)
})
