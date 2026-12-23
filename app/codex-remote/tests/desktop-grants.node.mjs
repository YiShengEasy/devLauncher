import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import WebSocket, { WebSocketServer } from 'ws'
import { DesktopAccess } from '../server/desktop.mjs'

const origin = new URL('https://phone.example.invalid')
const device = () => ({ readOnly: false, projects: [], createdAt: Date.now() })
const tokenA = 'a'.repeat(32), tokenB = 'b'.repeat(32)
const instance = 'i'.repeat(32)

test('expiry, renewal and revocation affect only the exact pairing', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const access = new DesktopAccess(origin, () => {})
  t.after(() => access.close())
  const a = device(), b = device()
  access.set(a, true, 3001, tokenA, instance, 15)
  access.set(b, true, 3002, tokenB, instance, 60)
  const stale = access.handler(b)
  const before = access.until(b)
  assert.throws(() => access.set(b, true, 3002, tokenA, instance, 240), { status: 403 })
  assert.equal(access.until(b), before)
  assert.throws(() => access.invitation({ ...a }), { status: 403 })
  t.mock.timers.tick(15 * 60000)
  assert.equal(access.allowed(a), false)
  assert.equal(access.invitation(b), tokenB)
  access.set(b, true, 3002, tokenB, instance, 60)
  let rejected = false
  stale(b, {}, () => { rejected = true })
  assert.equal(rejected, true)
  t.mock.timers.tick(45 * 60000)
  assert.equal(access.allowed(b), true)
  access.revoke(b)
  assert.equal(access.allowed(b), false)
})

async function fixture(t) {
  const a = device(), b = device()
  const access = new DesktopAccess(origin, () => {})
  const logins = []
  const hosts = []
  const server = createServer()
  t.after(() => {
    access.close()
    for (const host of hosts) {
      for (const socket of host.clients) socket.terminate()
      host.close()
    }
    server.close()
  })
  for (const [owner, token] of [[a, tokenA], [b, tokenB]]) {
    const host = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/ws' })
    hosts.push(host)
    await once(host, 'listening')
    host.on('headers', h => h.push('X-DevLauncher-Desktop: ' + instance))
    host.on('connection', socket => socket.once('message', raw => {
      assert.deepEqual(JSON.parse(raw), { token })
      logins.push(owner)
      socket.send('{"type":"hello"}')
    }))
    access.set(owner, true, host.address().port, token, instance)
  }
  server.on('upgrade', (req, socket, head) => access.upgrade(req, socket, head, a))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const ws = () => new WebSocket('ws://127.0.0.1:' + server.address().port + '/desktop/ws', {
    headers: { host: origin.host, origin: origin.origin },
  })
  function rtc(owner, warm, turn = false) {
    const hello = Promise.withResolvers()
    const channel = {
      readyState: 'open', bufferedAmount: 0,
      send(packet) { if (packet !== 'ready') hello.resolve(JSON.parse(packet)) },
      login(token) {
        this.onmessage({ data: JSON.stringify({ token, standbyTurn: true }) })
        return hello.promise
      },
    }
    channel.dispose = access.handler(owner, turn)(owner, channel, () => {
      channel.readyState = 'closed'
      channel.dispose?.()
    }, undefined, warm)
    return channel
  }
  return { a, b, access, logins, rtc, ws }
}

test('WSS winner cancels pending LAN and TURN, busy lease ends on local revoke', { timeout: 5000 }, async t => {
  const { a, b, access, logins, rtc, ws } = await fixture(t)
  const pending = [rtc(b, false), rtc(b, true), rtc(b, true, true)]
  const stale = access.handler(b)
  const active = ws()
  await once(active, 'open')
  const hello = once(active, 'message')
  active.send(JSON.stringify({ token: tokenA }))
  assert.equal(JSON.parse((await hello)[0]).type, 'hello')
  assert.equal(access.connected(a), true)
  assert.equal(access.allowed(b), true)
  assert.equal(access.connected(b), false)
  for (const ch of pending) assert.equal(ch.readyState, 'closed')
  assert.throws(() => access.invitation(b), { status: 409 })
  assert.throws(() => access.handler(b), { status: 409 })
  let rejected = false
  stale(b, {}, () => { rejected = true }, undefined, true)
  assert.equal(rejected, true)
  assert.deepEqual(logins, [a])
  const closed = once(active, 'close')
  access.revoke(a)
  await closed
  assert.equal(access.invitation(b), tokenB)
  const second = rtc(b, true)
  assert.equal((await second.login(tokenB)).type, 'hello')
  assert.deepEqual(logins, [a, b])
})

test('RTC winner fences WSS warm race and permits handback only after disconnect', { timeout: 5000 }, async t => {
  const { a, b, access, logins, rtc, ws } = await fixture(t)
  const candidate = ws()
  await once(candidate, 'open')
  candidate.send('warm')
  assert.equal((await once(candidate, 'message'))[0].toString(), 'ready')
  const cancelled = once(candidate, 'close')
  const active = rtc(b, true)
  const ready = active.login(tokenB)
  assert.throws(() => access.invitation(a), { status: 409 })
  await cancelled
  assert.equal((await ready).type, 'hello')
  const refused = ws()
  refused.on('error', () => {})
  await new Promise(resolve => refused.once('close', resolve))
  assert.deepEqual(logins, [b])
  assert.equal(access.connected(b), true)
  active.dispose()
  assert.equal(access.allowed(b), true)
  assert.equal(access.busy(a), false)
  const next = rtc(a, false)
  await next.login(tokenA)
  access.revoke(b)
  assert.equal(access.connected(a), true)
  assert.deepEqual(logins, [b, a])
  access.close()
  assert.equal(next.readyState, 'closed')
  assert.equal(access.allowed(a), false)
})
