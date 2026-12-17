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
