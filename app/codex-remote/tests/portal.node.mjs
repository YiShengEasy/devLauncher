import { EventEmitter, once } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { Gateway } from '../server/http.mjs'
import { Portal, portalURL } from '../server/portal.mjs'

const owner = { owner: true, pending: false, id: 'a'.repeat(22), token: 't'.repeat(43), expiresAt: Date.now() + 80000 }
const remote = portalURL.origin
class Fake extends EventEmitter {
  readyState = 1
  chunks = []
  resume() {}
  pause() {}
  terminate() { this.close() }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    queueMicrotask(() => this.emit('close'))
  }
  send(chunk, options, done) {
    assert.ok(options.binary && chunk.length <= 32768)
    this.chunks.push(Buffer.from(chunk))
    queueMicrotask(done)
  }
  message(data) { this.emit('message', Buffer.from(data), true) }
  get response() { return Buffer.concat(this.chunks).toString() }
  async sendRequest(data) {
    const end = once(this, 'close')
    this.message('READY')
    this.message(data)
    await end
    return this.response
  }
}

test('only a verified fresh owner can publish and maintain the portal', async t => {
  const slots = []
  const portal = new Portal(null, null, () => {}, options => {
    assert.equal(options.headers.Authorization, 'Bearer ' + owner.token)
    assert.equal(options.followRedirects, false)
    assert.equal(options.rejectUnauthorized, true)
    const slot = new Fake()
    slots.push(slot)
    return slot
  })
  t.after(() => portal.close())
  for (const invalid of [{owner:false},{pending:true},{expiresAt:Date.now()-1},{token:'x'}]) {
    portal.refresh({...owner,...invalid})
  }
  assert.equal(slots.length, 0)
  portal.refresh(owner)
  assert.equal(slots.length, 6)
  assert.equal(portal.origin, undefined)
  slots[0].message('WRONG')
  assert.equal(slots[0].readyState, 3)
  slots[1].message('READY')
  assert.equal(portal.origin, remote)
  portal.refresh({ ...owner, expiresAt: Date.now()+15 })
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.equal(portal.origin, undefined)
  assert.ok(slots.every(s=>s.readyState===3))
})

async function setup(t, portalEnabled) {
  const slots = []
  let revoked = false
  t.mock.method(globalThis, 'fetch', async url => {
    if (revoked) return new Response('', {status:401})
    if (url.endsWith('/heartbeat')) return new Response(null,{status:204})
    return Response.json([{id:owner.id, owner:true, expiresAt:owner.expiresAt}])
  })
  const bridge = Object.assign(new EventEmitter(), {catalog: () => ({projects:[]})})
  const g = new Gateway(bridge, {
    origin:'https://old.invalid', portalEnabled,
    connectStore:{load:()=>({host:{...owner},phones:[]}), save() {}},
    portalDial() { const socket = new Fake(); slots.push(socket); return socket },
  })
  t.after(()=>g.close())
  await tick()
  return {g,slots,revoke(){revoked=true}}
}

test('the FRP gateway is unchanged when the portal flag is not enabled', async t => {
  const {g,slots} = await setup(t)
  assert.equal(g.portalOrigin, undefined)
  assert.equal(slots.length,0)
})

test('the dedicated endpoint cannot attest its own source or submit a late ICE update', async t => {
  const { g } = await setup(t)
  const raw = 'r'.repeat(43), id = 'phone'
  g.devices.set(createHash('sha256').update(raw).digest('hex'), { id, createdAt: Date.now(), projects: [] })
  g.connect.allowed = () => true
  g.peers.available = () => true
  g.peers.answer = async (device, offer, handler, p2p, lease, observed) => {
    assert.equal(observed, undefined)
    return { sdp: 'fixture' }
  }
  const post = async data => {
    const req = Object.assign([Buffer.from(JSON.stringify(data))], {
      method: 'POST', url: '/api/direct',
      headers: { host: g.url.host, origin: g.url.origin, cookie: g.cookie + '=' + raw,
        'content-type': 'application/json', 'x-codex-remote': '1', 'x-codex-identity': id, 'x-dl-observed-ip': '8.8.4.4' },
    })
    let reply
    await g.handle(req, { setHeader() {}, writeHead() {}, end(data) { reply = JSON.parse(data) } })
    return reply
  }
  assert.deepEqual(await post({ p2p: true }), { sdp: 'fixture' })
  await assert.rejects(post({ trickle4: 'a'.repeat(32), mappings: [] }), { status: 403 })
})

test('portal pairs through the real gateway with separate cookie keys and origin checks', {timeout:3000}, async t => {
  const {g,slots,revoke} = await setup(t,true)
  const {code} = g.issue(false)
  const data = JSON.stringify({code})
  const post = 'POST /api/pair HTTP/1.1\r\nHost: remote.example.invalid\r\nOrigin: '+remote+'\r\nContent-Type: application/json\r\nX-Codex-Remote: 1\r\nContent-Length: '+data.length+'\r\n\r\n'+data
  assert.equal(slots.length,6)
  let sent = 0
  const send = raw => slots[sent++].sendRequest(raw)
  for (const denied of [post.replace(remote,'https://old.invalid'), post.replace('Host: remote.example.invalid','Host: old.invalid'), post.replace('/api/pair','/'), post.replace('POST','DELETE')]) {
    assert.match(await send(denied), /^HTTP\/1.1 403/)
  }
  const paired = await send(post)
  slots.at(-1).message("READY")
  assert.equal(g.portalOrigin,remote)
  assert.match(paired,/^HTTP\/1.1 200/)
  const cookie = /Set-Cookie: (__Host-codex-remote=[\w-]+); Path=\/; HttpOnly; SameSite=Strict; Secure/.exec(paired)[1]
  assert.equal(g.devices.size,1)
  assert.equal(g.devices.has(createHash('sha256').update(cookie.split('=')[1]).digest('hex')),false)
  const ping = 'GET /api/ping HTTP/1.1\r\nHost: remote.example.invalid\r\nCookie: '+cookie+'\r\n\r\n'
  assert.match(await send(ping),/^HTTP\/1.1 200/)
  assert.match(await send(ping.replace(cookie,'')),/^HTTP\/1.1 401/)
  assert.equal(slots.length,sent+6)
  revoke()
  await assert.rejects(g.connect.run({operation:'refresh'}))
  assert.equal(g.portalOrigin,undefined)
  assert.ok(slots.every(s=>s.readyState===3))
})

test('late ICE through the portal rechecks membership, TLS source and the original desktop authorization', async t => {
  const { g, slots } = await setup(t, true)
  const ip = '8.8.4.4', added = []
  g.peers.addresses = () => new Set(['192.168.10.3'])
  g.peers.createPeer = () => ({
    connectionState: 'connecting', iceGatheringState: 'complete',
    setRemoteDescription() {}, setLocalDescription(answer) { this.localDescription = answer },
    createAnswer: () => ({ sdp: 'a=candidate:1 1 udp 12345 192.168.10.3 45678 typ host\r\n' }),
    addCandidate(line) { added.push(line) }, close() {},
  })
  let index = 0, cookie, id, approved = true
  g.connect.allowed = () => approved
  const send = async (payload, source = ip) => {
    const body = JSON.stringify(payload)
    const path = cookie ? 'direct' : 'pair'
    const headers = cookie ? 'Cookie: ' + cookie + '\r\nX-Codex-Identity: ' + id + '\r\n' : ''
    return slots[index++].sendRequest('POST /api/' + path + ' HTTP/1.1\r\nHost: remote.example.invalid\r\nOrigin: ' +
      remote + '\r\nContent-Type: application/json\r\nX-Codex-Remote: 1\r\nX-DL-Observed-IP: ' + source +
      '\r\n' + headers + 'Content-Length: ' + body.length + '\r\n\r\n' + body)
  }
  const paired = await send({ code: g.issue(false).code })
  cookie = /Set-Cookie: ([^;]+)/.exec(paired)[1]
  id = [...g.devices.values()][0].id
  const offer = { ufrag: 'Ab+1', pwd: 'A'.repeat(24), fingerprint: Array(32).fill('FA').join(':'), p2p: true }
  const begin = async purpose => {
    const reply = await send({ ...offer, purpose })
    assert.match(reply, /^HTTP\/1.1 200/)
    const trickle4 = /"trickle4":"([\w-]{32})"/.exec(reply)[1]
    return { trickle4, purpose, mappings: [{ mappedIP: ip, mappedPort: 54321 }] }
  }
  const update = await begin()
  approved = false
  assert.match(await send(update), /^HTTP\/1.1 403/)
  approved = true
  assert.match(await send(update, '8.8.8.8'), /^HTTP\/1.1 403/)
  assert.match(await send(update), /"added":1/)
  assert.match(await send(update), /^HTTP\/1.1 403/)
  const desktop = enabled => g.setDesktop({ id, enabled, token: 't'.repeat(32), instance: 'i'.repeat(32), port: 4321 })
  desktop(true)
  const old = await begin('desktop')
  desktop(false)
  assert.match(await send(old), /^HTTP\/1.1 403/)
  desktop(true)
  assert.match(await send(old), /^HTTP\/1.1 403/)
  assert.match(await send(await begin('desktop')), /"added":1/)
  assert.equal(added.length, 2)
})

test('desktop socket upgrade requires its own grant and closes on revocation', async t => {
  const { g, slots } = await setup(t,true)
  const data = JSON.stringify({code:g.issue(false).code})
  const pair = await slots[0].sendRequest('POST /api/pair HTTP/1.1\r\nHost: remote.example.invalid\r\nOrigin: '+remote+'\r\nContent-Type: application/json\r\nX-Codex-Remote: 1\r\nContent-Length: '+data.length+'\r\n\r\n'+data)
  const cookie = /Set-Cookie: ([^;]+)/.exec(pair)[1]
  const req = 'GET /desktop/ws HTTP/1.1\r\nHost: remote.example.invalid\r\nOrigin: '+remote+'\r\nCookie: '+cookie+'\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-Websocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nSec-Websocket-Version: 13\r\n\r\n'
  const upgrade = async (i, request) => {
    slots[i].message('READY')
    slots[i].message(request)
    await tick()
    return slots[i].response
  }
  assert.equal(await upgrade(1,req), '')
  const [device] = g.devices.values()
  g.setDesktop({id:device.id, enabled:true, token:'x'.repeat(32), instance:'i'.repeat(32), port:4321})
  assert.equal(await upgrade(2,req.replace(remote,'https://old.invalid')), '')
  assert.match(await upgrade(3,req), /^HTTP\/1.1 101/)
  g.revoke(device.id)
  await tick()
  assert.equal(slots[3].readyState, 3)
})

test('portal activation is private and tied to the current installation', async t => {
  const { portalEnabled, desktopRoutesEnabled } = await import('../server/entry.mjs')
  const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(tmpdir() + '/entry-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = dir + '/portal-origin'
  const origin = 'https://fallback.invalid'
  assert.equal(portalEnabled(dir, origin), false)
  writeFileSync(file, remote + '\n' + origin + '\n', { mode: 0o600 })
  assert.equal(portalEnabled(dir, origin), true)
  assert.equal(desktopRoutesEnabled(dir, origin), false)
  const routes = dir + '/desktop-routes-origin'
  writeFileSync(routes, remote + '\n' + origin + '\n', { mode: 0o600 })
  assert.equal(desktopRoutesEnabled(dir, origin), true)
  assert.equal(desktopRoutesEnabled(dir, origin + '/other'), false)
  chmodSync(routes, 0o644)
  assert.equal(desktopRoutesEnabled(dir, origin), false)
  assert.equal(portalEnabled(dir, origin + '/other'), false)
  chmodSync(file, 0o644)
  assert.equal(portalEnabled(dir, origin), false)
})

test('personal and guest links revert together without mutating fallback links', async () => {
  const { entryState } = await import('../server/entry.mjs')
  const make = code => ({ code, url: 'https://fallback.invalid/#pair=' + code })
  const gateway = { pair: make('personal'), guestPair: make('guest'), portalOrigin: remote }
  const active = entryState(gateway, true)
  assert.equal(active.pair.url, remote + '/#pair=personal')
  assert.equal(active.guestPair.url, remote + '/#pair=guest')
  for (const portalOrigin of [undefined, remote + '.invalid']) {
    const state = entryState({ ...gateway, portalOrigin }, true)
    assert.deepEqual(state.pair, { ...make('personal'), autoRenew: true })
    assert.deepEqual(state.guestPair, make('guest'))
  }
})
