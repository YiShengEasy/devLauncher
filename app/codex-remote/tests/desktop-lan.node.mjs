import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { WebSocketServer } from 'ws'
import { DesktopAccess } from '../server/desktop.mjs'
import { lifetime } from '../server/devices.mjs'

const token = 't'.repeat(32)
const instance = 'i'.repeat(32)
function setup(t) {
  const access = new DesktopAccess(new URL('https://phone.example.invalid'), () => {})
  t.after(() => access.close())
  return { access, device: { readOnly: false, projects: [], createdAt: Date.now() } }
}

test('desktop durations are bounded by device expiry and invalid renewals keep the old grant', t => {
  const { access, device } = setup(t)
  const enable = minutes => access.set(device, true, 12345, token, instance, minutes)
  for (const minutes of [undefined, 15, 60, 240]) {
    const start = Date.now()
    enable(minutes)
    const base = access.until(device) - (minutes ?? 15) * 60000
    assert.ok(start <= base && base <= Date.now())
  }
  const until = access.until(device)
  for (const minutes of [null, 0, 30, '60', 241]) assert.throws(() => enable(minutes))
  assert.equal(access.until(device), until)
  device.createdAt = Date.now() - lifetime * 1000 + 30000
  enable(60)
  assert.equal(access.until(device), device.createdAt + lifetime * 1000)
  access.revoke(device)
  assert.equal(access.until(device), undefined)
})

test('trusted desktop access lasts only for the remainder of the same pairing', t => {
  const { access, device } = setup(t)
  device.createdAt -= 2 * 86400 * 1000
  const deadline = device.createdAt + lifetime * 1000
  const enable = (phone, minutes = 10080) => access.set(phone, true, 12345, token, instance, minutes)
  enable(device)
  assert.equal(access.until(device), deadline)
  assert.equal(access.allowed({ ...device }), false)
  assert.throws(() => enable(device, 10081))
  assert.throws(() => enable(device, '10080'))
  for (const changes of [{ readOnly: true }, { guest: true }, { projects: ['p'] }, { revoked: true }]) {
    assert.throws(() => enable({ ...device, ...changes }))
  }
  assert.equal(access.until(device), deadline)
  access.set(device, false)
  assert.equal(access.allowed(device), false)
  enable(device)
  assert.equal(access.until(device), deadline)
  device.createdAt = Date.now() - lifetime * 1000
  assert.equal(access.allowed(device), false)
  assert.throws(() => enable(device))
})

test('desktop data channel binds one grant, preserves frames, and releases the viewer', { timeout: 5000 }, async t => {
  const { access, device } = setup(t)
  const local = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/ws' })
  t.after(() => {
    for (const client of local.clients) client.terminate()
    local.close()
  })
  local.on('headers', headers => headers.push('X-DevLauncher-Desktop: ' + instance))
  await once(local, 'listening')
  const enable = () => access.set(device, true, local.address().port, token, instance)
  assert.throws(() => access.handler(device))
  enable()
  const stale = access.handler(device)
  enable()
  let closed = 0
  const close = () => { closed++ }
  stale(device, {}, close)
  assert.equal(closed, 1)
  const received = []
  const done = Promise.withResolvers()
  const channel = { readyState: 'open', bufferedAmount: 0, send(chunk) {
    received.push(chunk)
    if (received.length === 5) done.resolve()
  } }
  const attach = access.handler(device, true)
  const dispose = attach(device, channel, close)
  attach(device, {}, close)
  assert.equal(closed, 2)
  const connected = once(local, 'connection')
  channel.onmessage({ data: JSON.stringify({ token }) })
  const [host] = await connected
  const [login] = await once(host, 'message')
  assert.equal(JSON.parse(login).token, token)
  assert.equal(access.connected(device), false)
  const frame = Buffer.alloc(39999, 199)
  host.send('{"type":"hello"}')
  host.send(frame)
  await done.promise
  assert.equal(access.connected(device), true)
  assert.deepEqual(received.slice(0, 2), ['{"type":"hello"}', 'frame:39999'])
  assert.deepEqual(Buffer.concat(received.slice(2)), frame)
  const control = once(host, 'message')
  channel.onmessage({ data: '{"type":"ping"}' })
  assert.equal((await control)[0].toString(), '{"type":"ping"}')
  for (const route of ['lan', 'p2p', 'off']) {
    const incoming = once(host, 'message')
    channel.onmessage({ data: JSON.stringify({ type: 'video', route }) })
    assert.equal(JSON.parse((await incoming)[0]).route, route === 'off' ? 'off' : 'turn')
  }
  dispose()
  assert.equal(access.connected(device), false)
  assert.equal(access.allowed(device), true)
  assert.equal(channel.onmessage, null)
  assert.equal(closed, 3)
  attach(device, channel, close)
  assert.equal(closed, 3)
  access.revoke(device)
  assert.equal(closed, 4)
})

test('warm desktop verifies login before handoff and keeps frame data off control', { timeout: 5000 }, async t => {
  const { access, device } = setup(t)
  const local = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/ws' })
  t.after(() => {
    for (const client of local.clients) client.terminate()
    local.close()
  })
  local.on('headers', headers => headers.push('X-DevLauncher-Desktop: ' + instance))
  await once(local, 'listening')
  access.set(device, true, local.address().port, token, instance)
  const attach = access.handler(device)
  const channel = () => ({
    readyState: 'open', bufferedAmount: 0, messages: [], closed: false,
    send(data) { this.messages.push(data); this.received?.(data) },
    login(value = token) { this.onmessage({ data: JSON.stringify({ token: value }) }) },
  })
  function bind(control, frames, warm = true) {
    let dispose
    dispose = attach(device, control, () => {
      control.closed = true
      dispose?.()
    }, frames, warm)
    return dispose
  }
  async function login(control) {
    const connection = once(local, 'connection')
    control.login()
    const [host] = await connection
    const [data] = await once(host, 'message')
    assert.equal(JSON.parse(data).token, token)
    const hello = Promise.withResolvers()
    control.received = hello.resolve
    host.send('{"type":"hello"}')
    assert.equal(await hello.promise, '{"type":"hello"}')
    return host
  }
  const old = channel()
  bind(old, undefined, false)
  const source = await login(old)
  const invalid = channel()
  bind(invalid)
  invalid.login('x'.repeat(32))
  assert.equal(invalid.closed, true)
  assert.equal(old.closed, false)
  assert.equal(access.connected(device), true)
  const dropped = channel()
  bind(dropped)()
  assert.equal(old.closed, false)
  const next = channel(), frames = channel(), stale = channel()
  bind(stale)
  frames.readyState = 'connecting'
  bind(next, frames)
  assert.deepEqual(next.messages, [])
  frames.readyState = 'open'
  frames.onopen()
  assert.deepEqual(next.messages, ['ready'])
  assert.equal(old.closed, false)
  const request = once(source, 'message')
  old.onmessage({ data: '{"type":"ping"}' })
  assert.equal((await request)[0].toString(), '{"type":"ping"}')
  const target = await login(next)
  assert.equal(old.closed, true)
  stale.login()
  assert.equal(stale.closed, true)
  assert.equal(next.closed, false)
  assert.equal(access.connected(device), true)
  const frame = Buffer.alloc(20000, 1)
  const done = Promise.withResolvers()
  frames.received = () => { if (frames.messages.length === 3) done.resolve() }
  target.send(frame)
  await done.promise
  assert.deepEqual(next.messages, ['ready', '{"type":"hello"}'])
  assert.equal(frames.messages[0], 'frame:20000')
  assert.deepEqual(Buffer.concat(frames.messages.slice(1)), frame)
  const pending = channel()
  bind(pending)
  access.revoke(device)
  assert.equal(next.closed, true)
  assert.equal(pending.closed, true)
})

async function standbyFixture(t) {
  const { access, device } = setup(t)
  const local = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/ws' })
  t.after(() => {
    for (const client of local.clients) client.terminate()
    local.close()
  })
  local.on('headers', headers => headers.push('X-DevLauncher-Desktop: ' + instance))
  local.on('connection', host => host.once('message', message => {
    assert.deepEqual(JSON.parse(message), { token })
    host.send('{"type":"hello"}')
  }))
  await once(local, 'listening')
  access.set(device, true, local.address().port, token, instance)
  const open = (turn = true, warm = true, frames) => {
    const hello = Promise.withResolvers()
    const ch = {
      readyState: 'open', bufferedAmount: 0, echoes: 0, closed: false,
      send(data) {
        if (data === 'latency') this.echoes++
        else if (data !== 'ready') hello.resolve(JSON.parse(data))
      },
      receive(data) { this.onmessage({ data }) },
      measure() {
        const count = this.echoes
        for (let i = 0; i < 3; i++) this.receive('latency')
        assert.equal(this.echoes, count + 3)
      },
      bind(handoff) { this.receive(JSON.stringify({ type: 'standby', handoff })) },
      async login(handoff) {
        this.receive(JSON.stringify({ token, standbyTurn: true, handoff }))
        const reply = await hello.promise
        assert.equal(reply.type, 'hello')
        assert.match(reply.handoff, /^[\w-]{32}$/)
        return reply.handoff
      },
    }
    ch.dispose = access.handler(device, turn)(device, ch, () => {
      ch.closed = true
      ch.dispose?.()
    }, frames, warm)
    return ch
  }
  return { access, device, open, local }
}

test('active TURN echoes bypass a busy media channel without reordering frame fragments', { timeout: 5000 }, async t => {
  const { open, local } = await standbyFixture(t)
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const first = Promise.withResolvers(), done = Promise.withResolvers()
  const chunks = []
  const frames = {
    readyState: 'open', bufferedAmount: 0,
    send(data) {
      chunks.push(data)
      if (chunks.length === 2) {
        this.bufferedAmount = 65536
        first.resolve()
      }
      if (chunks.length === 7) done.resolve()
    },
  }
  const active = open(true, true, frames)
  active.measure()
  await active.login()
  const [host] = local.clients
  const a = Buffer.alloc(40001, 1), b = Buffer.alloc(18997, 2)
  host.send(a)
  host.send(b)
  await first.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(chunks.length, 2)
  active.measure()
  now += 1999
  active.receive('latency')
  assert.equal(active.echoes, 6)
  now++
  active.measure()
  assert.equal(chunks.length, 2)
  frames.bufferedAmount = 0
  frames.onbufferedamountlow()
  await done.promise
  assert.equal(chunks[0], 'frame:40001')
  assert.equal(chunks[4], 'frame:18997')
  assert.deepEqual(Buffer.concat(chunks.slice(1, 4)), a)
  assert.deepEqual(Buffer.concat(chunks.slice(5)), b)
  active.dispose()
  assert.equal(frames.onbufferedamountlow, null)
})

test('a blocked media queue cannot grow past the encoder ACK window', { timeout: 5000 }, async t => {
  const { open, local } = await standbyFixture(t)
  const frames = {
    readyState: 'open', bufferedAmount: 65536,
    send() { assert.fail('blocked queue should not accept another fragment') },
  }
  const active = open(true, false, frames)
  await active.login()
  const [host] = local.clients
  const closed = once(host, 'close')
  for (let i = 0; i < 4; i++) host.send(Buffer.alloc(20480))
  await closed
  assert.equal(active.closed, true)
  assert.equal(frames.onbufferedamountlow, null)
})

test('a measured cold-race TURN sibling can wait, remeasure and take over the original session', { timeout: 5000 }, async t => {
  const { access, device, open } = await standbyFixture(t)
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const first = open(false), standby = open(), loser = open(false)
  standby.measure()
  const proof = await first.login()
  standby.bind(proof)
  assert.equal(standby.closed, false)
  for (let i = 0; i < 3; i++) {
    now += 5000
    standby.measure()
    assert.equal(access.connected(device), true)
  }
  // On different transports, the departing socket may close before login.
  first.dispose()
  const replacement = await standby.login(proof)
  assert.notEqual(replacement, proof)
  assert.equal(access.connected(device), true)
  loser.receive(JSON.stringify({ token, handoff: replacement }))
  assert.equal(loser.closed, true)
  assert.equal(standby.closed, false)
})

test('standby requires a current proof, a completed three-echo group and a warm TURN channel', { timeout: 5000 }, async t => {
  const { access, device, open } = await standbyFixture(t)
  const active = open(false, false)
  const proof = await active.login()
  const early = open()
  early.bind(proof)
  assert.equal(early.closed, true)
  for (const [turn, value] of [[false, proof], [true, undefined], [true, token]]) {
    const invalid = open(turn)
    invalid.measure()
    invalid.bind(value)
    assert.equal(invalid.closed, true)
  }
  const limited = open()
  limited.measure()
  limited.bind(proof)
  const duplicate = open()
  duplicate.measure()
  duplicate.bind(proof)
  assert.equal(duplicate.closed, true)
  limited.receive('latency')
  assert.equal(limited.echoes, 3)
  assert.equal(limited.closed, true)
  const wrong = open()
  wrong.measure()
  wrong.bind(proof)
  wrong.receive(JSON.stringify({ token }))
  assert.equal(wrong.closed, true)
  assert.equal(active.closed, false)
  const pending = open()
  pending.measure()
  pending.bind(proof)
  access.revoke(device)
  assert.equal(pending.closed, true)
  assert.equal(active.closed, true)
})

test('late direct winner rotates the proof, cancels standby and invalidates older warm channels', { timeout: 5000 }, async t => {
  const { open } = await standbyFixture(t)
  const active = open(false), direct = open(false)
  const proof = await active.login()
  const standby = open(), stale = open()
  standby.measure()
  standby.bind(proof)
  const fresh = await direct.login(proof)
  assert.equal(standby.closed, true)
  assert.equal(active.closed, true)
  assert.notEqual(fresh, proof)
  stale.receive(JSON.stringify({ token, handoff: fresh }))
  assert.equal(stale.closed, true)
  const replay = open()
  replay.receive(JSON.stringify({ token, handoff: proof }))
  assert.equal(replay.closed, true)
  assert.equal(direct.closed, false)
})

test('an idle standby and a detached controller both expire without disturbing other viewers', { timeout: 5000 }, async t => {
  const { open } = await standbyFixture(t)
  const active = open(false)
  const proof = await active.login()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const idle = open()
  idle.measure()
  idle.bind(proof)
  t.mock.timers.tick(59999)
  assert.equal(idle.closed, false)
  t.mock.timers.tick(1)
  assert.equal(idle.closed, true)
  assert.equal(active.closed, false)
  const detached = open()
  detached.measure()
  detached.bind(proof)
  active.dispose()
  t.mock.timers.tick(2000)
  assert.equal(detached.closed, true)
})
