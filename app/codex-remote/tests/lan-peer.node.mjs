import assert from 'node:assert/strict'
import test from 'node:test'
import { LanPeers } from '../server/lan-peer.mjs'

const offer = { ufrag: 'Ab+1', pwd: 'A'.repeat(24), fingerprint: Array(32).fill('FA').join(':') }
const candidate = 'a=candidate:1 1 udp 12345 192.168.10.3 45678 typ host'
const raw = [
  'v=0', 'o=- 1 2 IN IP4 198.51.100.1', 's=-', 't=0 0',
  'm=application 50001 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP6 ::1',
  candidate + ' generation 0 network-id 4',
  candidate.replace('192.168.10.3', '198.51.100.1'),
  candidate.replace('192.168.10.3', '127.0.0.1'),
  candidate.replace('192.168.10.3', '10.0.0.1'),
  candidate.replace('udp', 'tcp'), candidate.replace('host', 'relay'),
  'a=mid:0', 'a=sctp-port:5000', '',
].join('\r\n')

function fixture(t, overrides = {}) {
  const calls = [], opened = []
  const pool = new LanPeers((device, channel, close) => {
    opened.push({ device, channel, close })
    return () => channel.cleaned++
  }, {
    addresses: () => new Set(['192.168.10.3']),
    createPeer() {
      const pc = {
        setRemoteDescription({ sdp }) { this.offer = sdp },
        createAnswer: () => ({ sdp: raw }),
        setLocalDescription(answer) { this.localDescription = answer },
        iceGatheringState: 'complete',
        closed: 0,
        close() { this.closed++ },
        ...overrides,
      }
      calls.push(pc)
      return pc
    },
  })
  t.after(() => pool.close())
  return { pool, calls, opened }
}

test('LAN negotiation never passes remote candidates to ICE and only returns local UDP host addresses', async t => {
  const { pool, calls } = fixture(t)
  for (const invalid of [null, { ...offer, ufrag: 'abcd\r\n' + candidate },
    { ...offer, fingerprint: 'FA:00' }, { ...offer, pwd: 'tiny' }]) {
    await assert.rejects(pool.answer({}, invalid), { status: 400 })
  }
  assert.equal(calls.length, 0)
  const { sdp } = await pool.answer({}, { ...offer, sdp: raw, candidates: [candidate] })
  assert.doesNotMatch(calls[0].offer, /candidate|192\.168/)
  assert.ok(calls[0].offer.includes('a=fingerprint:sha-256 ' + offer.fingerprint))
  assert.deepEqual(sdp.split('\r\n').filter(x => x.startsWith('a=candidate:')), [candidate])
  assert.doesNotMatch(sdp, /198\.51|::1|50001|network-id/)
})

test('no usable interface or missing native binding fails closed and frees peer capacity', async t => {
  const { pool, calls } = fixture(t, { createAnswer: () => ({ sdp: 'v=0\r\n' }) })
  const device = {}
  for (let i = 0; i < 4; i++) await assert.rejects(pool.answer(device, offer), { status: 503 })
  assert.ok(calls.every(pc => pc.closed === 1))
  pool.createPeer = () => { throw Error('internal loader error') }
  await assert.rejects(pool.answer(device, offer), { status: 503, message: '局域网直连暂不可用' })
})

test('grant revocation interrupts incomplete ICE gathering and ignores delayed channel events', async t => {
  const { pool, calls, opened } = fixture(t, { iceGatheringState: 'gathering' })
  const device = {}
  const pending = pool.answer(device, offer)
  await new Promise(resolve => setImmediate(resolve))
  pool.revoke(device)
  await assert.rejects(pending, { status: 503 })
  calls[0].ondatachannel({ channel: { close() {} } })
  assert.equal(calls[0].closed, 1)
  assert.equal(opened.length, 0)
})

test('connections are bounded by grant and only a single ordered reliable channel is accepted', async t => {
  const { pool, calls, opened } = fixture(t)
  const device = {}
  for (let i = 0; i < 3; i++) await pool.answer(device, offer)
  await assert.rejects(pool.answer(device, offer), { status: 429 })
  await pool.answer({}, offer)
  const channel = () => Object.assign(new EventTarget(), {
    label: 'devlauncher', ordered: true, maxRetransmits: 65535, maxPacketLifeTime: 65535,
    readyState: 'open', cleaned: 0, close() { this.dispatchEvent(new Event('close')) },
  })
  const live = channel()
  calls[0].ondatachannel({ channel: live })
  calls[1].ondatachannel({ channel: { ...channel(), ordered: false, close() {} } })
  calls[2].ondatachannel({ channel: { ...channel(), maxRetransmits: 0, close() {} } })
  assert.equal(opened.length, 1)
  assert.equal(opened[0].device, device)
  assert.deepEqual(calls.map(pc => pc.closed), [0, 1, 1, 0])
  pool.revoke(device)
  opened[0].close()
  assert.equal(live.cleaned, 1)
  assert.deepEqual(calls.map(pc => pc.closed), [1, 1, 1, 0])
  pool.close()
  assert.deepEqual(calls.map(pc => pc.closed), [1, 1, 1, 1])
  await assert.rejects(pool.answer({}, offer), { status: 503 })
})

test('brief ICE disconnect on wake preserves the peer but failure closes it', async t => {
  const { pool, calls } = fixture(t)
  await pool.answer({}, offer)
  const [pc] = calls
  for (const state of ['disconnected', 'connected']) {
    pc.connectionState = state
    pc.onconnectionstatechange()
    assert.equal(pc.closed, 0)
  }
  pc.connectionState = 'failed'
  pc.onconnectionstatechange()
  assert.equal(pc.closed, 1)
})

test('public negotiation is explicit, strips private mapping metadata and closes separately', async t => {
  const mapped = candidate.replace('192.168.10.3', '8.8.8.8').replace('host', 'srflx')
  const more = [mapped, mapped.replace('8.8.8.8', '169.254.169.254'), mapped.replace('8.8.8.8', '100.64.0.1')]
  const sdp = raw + more.map(line => line + ' raddr 192.168.10.3 rport 3456 network-id 2\r\n').join('')
  const { pool, calls } = fixture(t, { createAnswer: () => ({ sdp }) })
  const device = {}
  assert.doesNotMatch((await pool.answer(device, offer)).sdp, /srflx/)
  const answer = await pool.answer(device, offer, undefined, true)
  assert.match(answer.sdp, /8\.8\.8\.8 45678 typ srflx raddr 0.0.0.0 rport 0/)
  assert.doesNotMatch(answer.sdp, /10\.2\.3\.4|169\.254|100\.64|network-id/)
  pool.revokePublic(device)
  assert.deepEqual(calls.map(pc => pc.closed), [0,1])
})

test('TURN pins the relay address, ignores arbitrary candidates, and expires the peer',async t=>{
  const rawRelay = 'a=candidate:42 1 udp 50 192.0.2.10 49191 typ relay raddr 10.0.0.2 rport 10'
  const sdp = raw + rawRelay + '\r\n' + rawRelay.replace('192.0.2.10','127.0.0.1')+'\r\n'
  const {pool,calls} = fixture(t,{ createAnswer:()=>({sdp}), connectionState:'new', addCandidate() {} })
  const lease={expiresAt:Date.now()+80,ice:{}}
  for (const relayPorts of [[],['49161'],[49159],[49260],[49161.2],null]) {
    await assert.rejects(pool.answer({}, {...offer,relayPorts},undefined,true,lease),{status:400})
  }
  const answer=await pool.answer({}, {...offer,relayPorts:[49160],sdp:raw},undefined,true,lease,'8.8.4.4')
  assert.equal(answer.trickle4,undefined)
  assert.match(calls[0].offer,/192\.0\.2\.10 49160 typ relay/)
  assert.doesNotMatch(calls[0].offer,/192\.168|127\.0/)
  assert.deepEqual(answer.sdp.split('\r\n').filter(x=>x.startsWith('a=candidate:')),
    ['a=candidate:42 1 udp 50 192.0.2.10 49191 typ relay raddr 0.0.0.0 rport 0'])
  await new Promise(r=>setTimeout(r,110))
  assert.equal(calls[0].closed,1)
})

test('delayed public STUN mapping survives blocked adapters without leaking synthetic IPs', async t => {
  const { pool, calls } = fixture(t, { iceGatheringState: 'gathering' })
  const pending = pool.answer({}, offer, undefined, true)
  await new Promise(resolve => setImmediate(resolve))
  const pc = calls[0]
  function mapping(ip) {
    const line = candidate.replace('192.168.10.3', ip).replace('host', 'srflx') + ' raddr 192.168.10.3 rport 45678'
    pc.localDescription.sdp += line + '\r\n'
    pc.onicecandidate({ candidate: { candidate: line.slice(2) } })
  }
  mapping('198.18.0.5')
  await new Promise(resolve => setTimeout(resolve, 1510))
  mapping('8.8.8.8')
  const { sdp } = await pending
  assert.match(sdp, /8\.8\.8\.8 45678 typ srflx/)
  assert.doesNotMatch(sdp, /198\.18/)
})

test('chat and desktop can probe LAN concurrently while previous paths drain', async t => {
  const { pool } = fixture(t)
  const device = {}
  const screen = { ...offer, purpose: 'desktop' }
  for (let i=0; i<2; i++) {
    await pool.answer(device, offer, undefined, true)
    await pool.answer(device, screen, undefined, true)
  }
  await Promise.all([pool.answer(device, offer), pool.answer(device, screen)])
  await assert.rejects(pool.answer(device, screen, undefined, true), { status: 429 })
  pool.revokePublic(device)
  await pool.answer(device, offer)
})

test('only desktop negotiates a separate ordered frame stream and a warm handoff', async t => {
  const frames = Object.assign(new EventTarget(), { closed: 0, close() { this.closed++ } })
  const { pool, calls } = fixture(t, {
    createDataChannel(label, options) {
      assert.equal(label, 'dl-frames')
      assert.deepEqual(options, { negotiated: true, ordered: true, id: 10 })
      assert.equal(this.localDescription, undefined)
      this.frames = frames
      return frames
    },
  })
  const device = {}
  const extra = { ...offer, split: true, warm: true }
  const chat = await pool.answer(device, extra)
  assert.equal(chat.split, undefined)
  assert.equal(chat.warm, undefined)
  assert.equal(calls[0].frames, undefined)
  let opened
  const answer = await pool.answer(device, { ...extra, purpose: 'desktop' },
    (...args) => { opened = args })
  assert.equal(answer.split, true)
  assert.equal(answer.warm, true)
  const control = Object.assign(new EventTarget(), {
    label: 'devlauncher', ordered: true, readyState: 'open', close() {},
  })
  calls[1].ondatachannel({ channel: control })
  assert.equal(opened[1], control)
  assert.equal(opened[3], frames)
  assert.equal(opened[4], true)
  // The viewer cannot inject control messages via this stream.
  frames.dispatchEvent(new Event('message'))
  assert.equal(calls[1].closed, 1)
  assert.equal(frames.closed, 1)
})


test('excludes virtual and unverified public mappings even when they arrive first', async t => {
  const mapped = candidate.replace('192.168.10.3', '8.8.8.8').replace('host', 'srflx')
  const sdp = [mapped + ' raddr 198.18.0.1 rport 45678', mapped, mapped + ' raddr 0.0.0.0 rport 0'].join('\r\n')
  const { pool } = fixture(t, { createAnswer: () => ({ sdp }) })
  await assert.rejects(pool.answer({}, offer, undefined, true), {status:503})
})

test('reverse ICE is restricted to the observed public source and a validated UDP mapping', async t => {
  for (const [source, ip, port, expected] of [
    ['8.8.4.4', '8.8.4.4', 51234, true],
    [undefined, '8.8.4.4', 51234, false],
    ['8.8.8.8', '8.8.4.4', 51234, false],
    ['192.168.1.1', '192.168.1.1', 51234, false],
    ['8.8.4.4', '8.8.4.4', 53, false],
    ['8.8.4.4', '8.8.4.4', '51234', false],
  ]) {
    const {pool,calls} = fixture(t)
    const input = { ...offer, mappedIP: ip, mappedPort: port, candidates: [candidate] }
    await pool.answer({}, input, undefined, true, undefined, source)
    assert.equal(calls[0].offer.includes('8.8.4.4 51234 typ srflx'), expected)
    assert.doesNotMatch(calls[0].offer, /192\.168/)
    await pool.answer({}, input, undefined, false, undefined, source)
    assert.doesNotMatch(calls[1].offer, /candidate:/)
  }
})

test('reverse ICE deduplicates and rechecks each alternative against the TLS source', async t => {
  const {pool,calls} = fixture(t)
  const entry = (mappedIP, mappedPort) => ({mappedIP,mappedPort})
  const valid = entry('8.8.4.4',50001)
  for (const mappings of [[valid, valid], [valid, entry('8.8.4.4',53)], [valid, entry('8.8.4.4',50002)]]) {
    await pool.answer({}, {...offer, ...entry('8.8.8.8',50000), mappings}, undefined, true, undefined,'8.8.4.4')
    const sdp = calls.at(-1).offer
    assert.doesNotMatch(sdp,/8\.8\.8\.8| 53 typ/)
    assert.equal(sdp.match(/ 50001 typ/g)?.length,1)
    assert.equal(sdp.includes(' 50002 typ'),mappings[1].mappedPort===50002)
  }
})

test('one late IPv4 update targets only its existing native peer and shares the three-port budget', async t => {
  const { PhysicalPeer } = await import('../server/physical-peer.mjs')
  const writes = []
  const { pool } = fixture(t)
  pool.createPeer = (p2p, lease, info) => Object.assign(new PhysicalPeer(p2p, lease, info), {
    bound: true, createAnswer: () => ({ sdp: raw }),
    write(message) { writes.push({ peer: info.peer, ...message }) },
  })
  const device = {}, ip = '8.8.4.4'
  const map = mappedPort => ({ mappedIP: ip, mappedPort })
  const answer = async extra => pool.answer(device, { ...offer, ...extra }, undefined, true, undefined, ip)
  const a = await answer({})
  const b = await answer({ ...map(45000), mappings: [map(45001)] })
  assert.match(a.trickle4, /^[\w-]{32}$/)
  assert.notEqual(a.trickle4, b.trickle4)
  const send = (reply, ...ports) => pool.trickle(device, { trickle4: reply.trickle4, mappings: ports.map(map) }, ip)
  assert.deepEqual(send(a, 45000, 45001), { added: 2 })
  assert.deepEqual(send(b, 45002, 45003), { added: 1 })
  assert.equal(writes[0].peer, writes[1].peer)
  assert.notEqual(writes[2].peer, writes[0].peer)
  for (const [i, message] of writes.entries()) {
    assert.equal(message.candidate, 'candidate:' + (i + 1) + ' 1 udp ' + (1694498815 - i) +
      ' ' + ip + ' ' + (45000 + i) + ' typ srflx raddr 0.0.0.0 rport 0')
  }
  assert.throws(() => send(a, 45004), { status: 403 })
  const c = await answer({ ...map(45000) })
  assert.deepEqual(send(c, 45000, 45000), { added: 0 })
  const full = await answer({ ...map(45000), mappings: [map(45001), map(45002)] })
  assert.equal(full.trickle4, undefined)
  assert.equal(writes.length, 3)
})

test('late ICE refuses untrusted sources, malformed batches, connected peers, revocations and replay', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const added = []
  const { pool, calls } = fixture(t, { connectionState: 'connecting', addCandidate: line => added.push(line) })
  const ip = '8.8.4.4', valid = { mappedIP: ip, mappedPort: 41234 }
  for (const source of [undefined, '192.168.1.1', '100.64.1.1', '192.0.2.10', '::1', ip + ', 8.8.8.8']) {
    const answer = await pool.answer({}, offer, undefined, true, undefined, source)
    assert.equal(answer.trickle4, undefined)
  }
  assert.equal((await pool.answer({}, offer, undefined, false, undefined, ip)).trickle4, undefined)
  const start = async device => (await pool.answer(device, offer, undefined, true, undefined, ip)).trickle4
  for (const mappings of [null, [], [valid, valid, valid], [valid, { ...valid, mappedIP: '8.8.8.8' }],
    [valid, { ...valid, mappedPort: '41234' }], [{ ...valid, mappedPort: 1023 }], [{ ...valid, mappedPort: 65536 }]]) {
    const device = {}, trickle4 = await start(device)
    assert.throws(() => pool.trickle(device, { trickle4, mappings }, ip), { status: 400 })
    assert.throws(() => pool.trickle(device, { trickle4, mappings: [valid] }, ip), { status: 403 })
    pool.revoke(device)
  }
  for (const scenario of ['connected', 'channel', 'revoked', 'timeout']) {
    const device = {}, trickle4 = await start(device), pc = calls.at(-1)
    const update = { trickle4, mappings: [valid] }
    assert.throws(() => pool.trickle({}, update, ip), { status: 403 })
    assert.throws(() => pool.trickle(device, update, '8.8.8.8'), { status: 403 })
    assert.throws(() => pool.trickle(device, { ...update, purpose: 'desktop' }, ip), { status: 403 })
    if (scenario === 'connected') {
      pc.connectionState = 'connected'
      pc.onconnectionstatechange()
    } else if (scenario === 'channel') {
      pc.ondatachannel({ channel: Object.assign(new EventTarget(), {
        label: 'devlauncher', ordered: true, readyState: 'open', close() {},
      }) })
    } else if (scenario === 'revoked') pool.revokePublic(device)
    else now += 4000
    assert.throws(() => pool.trickle(device, update, ip), { status: 403 })
  }
  assert.deepEqual(added, [])
})

test('canceling a pending TURN offer cannot close another device, purpose, or successor',async t=>{
  const {pool,calls}=fixture(t,{iceGatheringState:'gathering'})
  const device={}, leaseId='a'.repeat(32)
  const lease={leaseId,expiresAt:Date.now()+60000,ice:{urls:['udp','tcp']}}
  const answer=pool.answer(device,{...offer,relayPorts:[49160]},undefined,true,lease)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(pool.releaseRelay({},false,leaseId),false)
  assert.equal(pool.releaseRelay(device,true,leaseId),false)
  assert.equal(pool.releaseRelay(device,false,'b'.repeat(32)),false)
  assert.equal(pool.releaseRelay(device,false,leaseId),true)
  await assert.rejects(answer,{status:503})
  assert.equal(calls.length,1)
  assert.equal(calls[0].closed,1)
  assert.equal(pool.releaseRelay(device,false,leaseId),false)
  assert.equal(pool.relayBusy(device,false),true)
  assert.equal(pool.relayBusy(device,true),false)
})

test('a quota refusal stops TCP and TLS retries and cools down only the affected phone',async t=>{
  const {pool,calls}=fixture(t,{errorCode:486})
  const lease={expiresAt:Date.now()+60000,ice:{urls:['udp','tcp','tls']}}
  const device={}
  await assert.rejects(pool.answer(device,{...offer,relayPorts:[49160]},undefined,true,lease),{status:503})
  assert.equal(calls.length,1)
  assert.equal(pool.relayBusy(device,false),true)
  assert.equal(pool.relayBusy({},false),false)
  await pool.answer(device,offer,undefined,true)
  assert.equal(calls.length,2)
})

test('native v6 requires both public permission and the exact kernel-bound socket', async t => {
  const {PhysicalPeer} = await import('../server/physical-peer.mjs')
  const v6='a=candidate:22 1 udp 100 2400:abcd:abcd::1 53000 typ host'
  const sdp=raw+v6+'\r\n'+v6.replace('53000','54000')+'\r\n'+v6.replace('2400:abcd:abcd','fe80')+'\r\n'
  const pool=new LanPeers(()=>{}, {
    addresses:()=>new Set(['192.168.10.3']),
    createPeer:()=>Object.assign(new PhysicalPeer(true,undefined,{}),{
      bound:true, bound6:new Set(['[2400:abcd:abcd::1]:53000']),
      createAnswer:async()=>({sdp}),
    }),
  })
  t.after(()=>pool.close())
  const direct=await pool.answer({},offer,undefined,true)
  assert.ok(direct.sdp.includes(v6))
  assert.doesNotMatch(direct.sdp,/54000|fe80/)
  const local=await pool.answer({},offer)
  assert.doesNotMatch(local.sdp,/2400:|fe80/)
})

test('global IPv4 requires a hardware-bound socket and public grant, shared bases stay redacted', async t=>{
 const {PhysicalPeer}=await import('../server/physical-peer.mjs')
 const sdp=raw+[
   'a=candidate:11 1 udp 100 8.8.4.4 53000 typ host',
   'a=candidate:12 1 udp 100 8.8.4.4 53001 typ host',
   'a=candidate:13 1 udp 100 100.76.2.3 53002 typ host',
   'a=candidate:14 1 udp 100 8.8.8.8 51000 typ srflx raddr 100.76.2.3 rport 53002',
   '',
 ].join('\r\n')
 const pool=new LanPeers(()=>{}, {
   addresses:()=>new Set(['192.168.10.3']),
   createPeer:()=>Object.assign(new PhysicalPeer(true,undefined,{}),{
    bound:true,bound4:new Set(['8.8.4.4:53000','100.76.2.3:53002']), createAnswer:async()=>({sdp}),
   }),
 })
 t.after(()=>pool.close())
 const direct=await pool.answer({},offer,undefined,true)
 assert.match(direct.sdp,/8\.8\.4\.4 53000 typ host/)
 assert.match(direct.sdp,/8\.8\.8\.8 51000 typ srflx raddr 0\.0\.0\.0 rport 0/)
 assert.doesNotMatch(direct.sdp,/53001|100\.76/)
 assert.doesNotMatch((await pool.answer({},offer)).sdp,/8\.8\.|100\.76/)
})
