// Explicit integration check: requires the optional native WebRTC component
// and permission to bind ephemeral UDP sockets. No production credentials.
import assert from 'node:assert/strict'
import wrtc from '@roamhq/wrtc'
import { LanPeers } from '../server/lan-peer.mjs'
import { iceConfig, selectedRoute } from '../public/desktop/lan.js'

// --mapped filters out every host candidate to exercise NAT hairpinning.
// This requires a router that supports it and is not proof of cross-ISP reachability.
const mapped = process.argv.includes('--mapped')
const device = {}
const pool = new LanPeers((owner, channel) => {
  assert.equal(owner, device)
  channel.onmessage = ({ data }) => channel.send('echo:' + data)
})
const client = new wrtc.RTCPeerConnection(iceConfig(mapped))
const channel = client.createDataChannel('devlauncher', { ordered: true })
const timeout = setTimeout(() => { throw Error('WebRTC round trip timed out') }, 15000)
try {
  const reply = new Promise(resolve => { channel.onmessage = ({ data }) => resolve(data) })
  channel.onopen = () => channel.send('probe')
  const offer = await client.createOffer()
  await client.setLocalDescription(offer)
  const answer = await pool.answer(device, {
    ufrag: /^a=ice-ufrag:(\S+)/m.exec(offer.sdp)[1],
    pwd: /^a=ice-pwd:(\S+)/m.exec(offer.sdp)[1],
    fingerprint: /^a=fingerprint:sha-256 (\S+)/mi.exec(offer.sdp)[1],
  }, undefined, true)
  if (mapped) {
    answer.sdp = answer.sdp.split('\r\n').filter(line => !line.includes(' typ host')).join('\r\n')
    assert.match(answer.sdp, /typ srflx/)
    console.log('Public mapping gathered, testing router hairpin support')
  }
  else assert.match(answer.sdp, / typ host/)
  await client.setRemoteDescription({ type: 'answer', sdp: answer.sdp })
  assert.equal(await reply, 'echo:probe')
  assert.equal(await selectedRoute(client), mapped ? 'p2p' : 'lan')
  console.log('WebRTC echo succeeded via', mapped ? 'public mapping' : 'loopback', 'Reflexive candidate gathered:', /typ srflx/.test(answer.sdp))
} finally {
  clearTimeout(timeout)
  pool.close()
  client.close()
}
