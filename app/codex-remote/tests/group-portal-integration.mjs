// Run with go test -tags portalintegration -run TestScopedNodePortals in connect/.
// Each simulated computer has its own Gateway, directory identity and pairings.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EventEmitter, once } from 'node:events'
import { randomBytes } from 'node:crypto'
import https from 'node:https'
import wrtc from '@roamhq/wrtc'
import { createInterface } from 'node:readline'
import WebSocket, { WebSocketServer } from 'ws'
import { Gateway } from '../server/http.mjs'
import { GroupClient } from '../server/group-client.mjs'
import { GroupRoutes } from '../server/group-routes.mjs'

const { members, ca, address } = JSON.parse(readFileSync(0, 'utf8'))
assert.match(address, /^127\.0\.0\.1:\d+$/)
const tls = { ca, servername: 'example.com' }
const host = 'remote.example.invalid', origin = 'https://' + host
const [a, b, c, d, e] = members
const cookies = new Map()
const savedCookies = () => [...cookies].map(([key, value]) => key + '=' + value).join('; ')
const timeout = () => AbortSignal.timeout(4500)

async function send(path, data, member, want = 200, identity) {
  const headers = member
    ? { Host: 'connect.example.invalid', Authorization: 'Bearer ' + member.token }
    : { Host: host, Origin: origin, Cookie: savedCookies(), 'X-Codex-Remote': '1' }
  if (identity) headers['X-Codex-Identity'] = identity
  headers['Content-Type'] = 'application/json'
  const req = https.request('https://' + address + path, {
    ...tls, headers, method: data ? 'POST' : 'GET', signal: timeout(),
  })
  const response = once(req, 'response')
  req.end(data && JSON.stringify(data))
  const [res] = await response
  let text = ''
  for await (const part of res) text += part
  assert.equal(res.statusCode, want, path + ' unexpected status ' + res.statusCode)
  for (const line of res.headers['set-cookie'] ?? []) {
    assert.match(line, /HttpOnly/)
    assert.match(line, /Secure/)
    assert.match(line, /SameSite=Strict/)
    const [key, value] = line.split(';')[0].split('=')
    cookies.set(key, value)
  }
  return text && JSON.parse(text)
}

async function start(member) {
  const bridge = Object.assign(new EventEmitter(), { catalog: () => ({ threads: [], projects: [] }) })
  const gateway = member.gateway = new Gateway(bridge, { origin: 'https://fixture.invalid' })
  const client = member.client = new GroupClient({
    lab: true, port: Number(address.split(':')[1]), ca, gateway, device: member.device, token: member.token,
  })
  const idle = once(gateway, 'state', { signal: timeout() })
  await client.start()
  await idle
  member.routes = new GroupRoutes(client)
  assert.equal(gateway.portalOrigin, undefined)
}

async function approvedTicket(from, to, purpose) {
    await from.routes.refresh()
    const { id } = await from.routes.run({ operation: 'routeRequest', id: to.device.id, purpose })
    await to.routes.refresh()
    assert.ok(to.routes.status().incoming.some(r => r.id === id && r.source === from.device.id && !r.approved))
    await to.routes.run({ operation: 'routeApprove', id })
    await from.routes.refresh()
    const { routeHandoff: ticket } = await from.routes.run({ operation: 'routeOpen', id })
    assert.equal(ticket.target, to.device.id)
    assert.equal(ticket.purpose, purpose)
    return ticket
}

async function session(from, to, purpose) {
  if (purpose === 'desktop' || purpose === 'pair') {
    const ticket = await approvedTicket(from, to, purpose)
    const { id } = ticket
    const input = { id, code: ticket.code }
    const result = await send('/v2/handoff', input)
    assert.equal(result.base, '/s/' + id)
    assert.equal(result.target, to.device.id)
    assert.equal(result.purpose, purpose)
    await send('/v2/handoff', input, null, 403)
    await to.routes.refresh()
    assert.ok(to.routes.status().incoming.some(r => r.id === id && r.redeemed))
    return result.base
  }
  const { id } = await from.client.request(to.device.id, purpose)
  const pending = (await to.client.inbox()).find(p => p.id === id)
  assert.equal(pending.source, from.device.id)
  assert.equal(pending.purpose, purpose)
  await to.client.approve(pending)
  const { base } = await send('/v2/handoff', await from.client.handoff(id))
  assert.equal(base, '/s/' + id)
  return base
}

async function pair(from, to) {
  const base = await session(from, to, 'pair')
  const restricted = to.gateway.issue(true)
  await send(base + '/api/pair', { code: restricted.code }, null, 403)
  const { code } = to.gateway.issue(false)
  const { identity } = await send(base + '/api/pair', { code })
  assert.ok(identity)
  await from.routes.run({ operation: 'routeClose', id: base.slice(3) })
  for (const m of members) {
    assert.equal([...m.gateway.devices.values()].some(device => device.id === identity), m === to)
  }
  await send(base + '/api/ping', undefined, null, 403)
  const chat = await session(from, to, 'chat')
  await send(chat + '/api/ping', undefined, null, 200, identity)
  await send(chat + '/api/desktop', {}, null, 403, identity)
  await send(chat + '/api/files', undefined, null, 403, identity)
  return { chat, identity }
}

// No STUN or relay in this fixture. Keep the control stream open until
// the target cancels and verify the data channel actually closes.
async function direct(chat, identity, to) {
  const pc = new wrtc.RTCPeerConnection({ iceServers: [] })
  let res, lines
  try {
    const ch = pc.createDataChannel('devlauncher', { ordered: true })
    const ping = Promise.withResolvers(), closed = Promise.withResolvers()
    ch.onopen = () => ch.send(JSON.stringify([1, 'ping', 0]))
    ch.onclose = () => closed.resolve()
    ch.onmessage = ({ data }) => {
      if (typeof data !== 'string') ping.resolve(JSON.parse(Buffer.from(data).subarray(4).toString()))
    }
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    const req = https.request('https://' + address + chat + '/api/rtc', {
      ...tls, method: 'POST', signal: AbortSignal.timeout(12000),
      headers: { Host: host, Origin: origin, Cookie: savedCookies(), 'X-Codex-Remote': '1',
        'X-Codex-Identity': identity, 'Content-Type': 'application/json' },
    })
    const response = once(req, 'response')
    req.end(JSON.stringify({
      ufrag: /^a=ice-ufrag:(\S+)/m.exec(offer.sdp)[1],
      pwd: /^a=ice-pwd:(\S+)/m.exec(offer.sdp)[1],
      fingerprint: /^a=fingerprint:sha-256 (\S+)/mi.exec(offer.sdp)[1],
    }))
    ;[res] = await response
    assert.equal(res.statusCode, 200)
    res.on('error', () => {})
    lines = createInterface({ input: res })
    lines.on('error', () => {})
    const [answer] = await once(lines, 'line', { signal: timeout() })
    await pc.setRemoteDescription({ type: 'answer', sdp: JSON.parse(answer).sdp })
    const deadline = new Promise((_, reject) => {
      AbortSignal.timeout(8000).onabort = () => reject(Error('RTC ping or close timeout: ' + ch.readyState))
    })
    assert.equal((await Promise.race([ping.promise, deadline])).route, 'lan')
    assert.equal(ch.readyState, 'open')
    await to.client.closeSession(chat.slice(3))
    await Promise.race([closed.promise, deadline])
    console.log('Scoped WebRTC data channel delivered a LAN ping and closed on target revocation')
  } finally {
    lines?.close()
    res?.destroy()
    pc.close()
  }
}

// The target's native capture endpoint is replaced with a loopback echo.
async function screen(from, to, identity, contender) {
  const desktop = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/ws' })
  await once(desktop, 'listening', { signal: timeout() })
  const token = randomBytes(24).toString('base64url'), instance = randomBytes(24).toString('base64url')
  desktop.on('headers', headers => headers.push('X-DevLauncher-Desktop: ' + instance))
  desktop.on('connection', socket => {
    socket.once('message', login => {
      assert.ok(JSON.parse(login).token === token)
      socket.send(JSON.stringify({ type: 'hello' }))
      socket.send(Buffer.from(to.device.id))
    })
  })
  let client
  try {
    const base = await session(from, to, 'desktop')
    assert.deepEqual(await send(base + '/api/desktop'), { identity, desktop: false })
    await send(base + '/api/desktop', {}, null, 403, identity)
    to.gateway.setDesktop({ id: identity, enabled: true, port: desktop.address().port, token, instance })
    assert.deepEqual(await send(base + '/api/desktop'), { identity, desktop: true })
    const invite = await send(base + '/api/desktop', {}, null, 200, identity)
    client = new WebSocket('wss://' + address + base + '/desktop/ws', {
      ...tls, headers: { Host: host, Origin: origin, Cookie: savedCookies() }, perMessageDeflate: false,
    })
    const done = Promise.withResolvers()
    client.on('error', done.reject)
    client.on('message', (data, binary) => { if (binary) done.resolve(data.toString()) })
    await once(client, 'open', { signal: timeout() })
    client.send(JSON.stringify({ token: invite.token }))
    const signal = timeout()
    signal.onabort = () => done.reject(Error('missing desktop frame'))
    assert.equal(await done.promise, to.device.id)
    if (contender) {
      // Both source/target cookie pairs live in this browser. The second
      // source cannot borrow the first source's grant or evict its socket.
      const other = await session(contender.from, to, 'desktop')
      assert.deepEqual(await send(other + '/api/desktop'), { identity: contender.identity, desktop: false })
      await send(other + '/api/desktop', {}, null, 401, identity)
      await send(other + '/api/desktop', {}, null, 403, contender.identity)
      const second = randomBytes(24).toString('base64url')
      to.gateway.setDesktop({ id: contender.identity, enabled: true, port: desktop.address().port,
        token: second, instance: randomBytes(24).toString('base64url') })
      await send(other + '/api/desktop', {}, null, 409, contender.identity)
      assert.equal(client.readyState, WebSocket.OPEN)
      const closed = once(client, 'close', { signal: timeout() })
      to.gateway.setDesktop({ id: identity, enabled: false })
      await closed
      await send(base + '/api/desktop', {}, null, 403, identity)
      const next = await send(other + '/api/desktop', {}, null, 200, contender.identity)
      assert.ok(next.token === second && next.token !== token)
      to.gateway.setDesktop({ id: contender.identity, enabled: false })
      await contender.from.client.closeSession(other.slice(3))
      await from.client.closeSession(base.slice(3))
      return
    }
    const closed = once(client, 'close', { signal: timeout() })
    await from.routes.run({ operation: 'routeClose', id: base.slice(3) })
    await closed
  } finally {
    client?.terminate()
    for (const socket of desktop.clients) socket.terminate()
    desktop.close()
    to.gateway.setDesktop({ id: identity, enabled: false })
  }
}

try {
  await Promise.all(members.map(start))
  if (process.env.DL_TEST_ROUTE_BROWSER === '1') {
    const { browserHandoff } = await import('./group-browser-integration.mjs')
    await browserHandoff(address, ca, d, e, approvedTicket)
  }
  assert.deepEqual(new Set((await b.client.devices()).map(d => d.id)), new Set([a, b, c].map(m => m.device.id)))
  await assert.rejects(d.client.request(b.device.id, 'pair'), { status: 403 })
  const stale = await a.client.request(c.device.id, 'desktop')
  await assert.rejects(a.client.handoff(stale.id), { status: 403 })
  const [prompt] = await c.client.inbox()
  await assert.rejects(c.client.approve({ ...prompt }), { status: 403 })
  c.client.stop()
  const ready = once(c.gateway, 'state', { signal: timeout() })
  await c.client.reconnect()
  await ready
  await assert.rejects(c.client.approve(prompt), { status: 403 })
  assert.deepEqual(await c.client.inbox(), [])
  await assert.rejects(a.client.handoff(stale.id), { status: 403 })
  const [ab, de] = await Promise.all([pair(a, b), pair(d, e)])
  await Promise.all([screen(a, b, ab.identity), screen(d, e, de.identity)])
  const ba = await pair(b,a), caPair = await pair(c,a)
  await screen(b, a, ba.identity, { from: c, identity: caPair.identity })
  await screen(c, a, caPair.identity)
  await screen(a, c, (await pair(a,c)).identity)
  a.routes.close()
  a.gateway.close()
  for (const [from, to] of [[b,c],[c,b]]) {
    const { chat, identity } = await pair(from, to)
    if (from === b) await direct(chat, identity, to)
    await screen(from, to, identity)
  }
  await send('/v2/members/leave', {}, a, 204)
  await assert.rejects(b.client.refresh(), { status: 401 })
  await assert.rejects(b.client.inbox(), { status: 403 })
  await d.client.refresh()
  await send(ab.chat + '/api/ping', undefined, null, 403)
  await send(de.chat + '/api/ping', undefined, null, 200, de.identity)
  console.log('Five local hosts, two groups, six directions, scoped pairing and desktop WSS passed')
} finally {
  for (const m of members) {
    m.routes?.close()
    m.client?.stop()
    m.gateway?.close()
  }
}
