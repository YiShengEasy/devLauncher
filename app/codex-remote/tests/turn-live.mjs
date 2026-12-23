// Feed only the isolated smoke test's short-lived response through stdin.
import wrtc from '@roamhq/wrtc'
import { text } from 'node:stream/consumers'
import { iceConfig, relayOffer, selectedRoute } from '../public/desktop/lan.js'
import { iceLease } from '../server/relay.mjs'
import { LanPeers } from '../server/lan-peer.mjs'

const raw = await text(process.stdin)
const pair = JSON.parse(raw.split('\n').find(line => line.startsWith('{')) || '{}')
async function probe(mode) {
  const host = iceLease(pair.host), phone = iceLease(pair.phone)
  if (mode !== 'auto') for (const lease of [host, phone]) lease.ice = { ...lease.ice, urls: [lease.ice.urls[Number(mode)]] }
  const pool = new LanPeers((_, ch) => { ch.onmessage = e => ch.send('reply:' + e.data) })
  const pc = new wrtc.RTCPeerConnection(iceConfig(true, phone.ice))
  pc.onicecandidateerror = e => console.error('ICE error code',e.errorCode)
  const ch = pc.createDataChannel('devlauncher', { ordered: true })
  let timer
  try {
    const response = new Promise(resolve => { ch.onmessage = e => resolve(e.data) })
    ch.onopen = () => ch.send('relay-probe')
    let offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    let ports
    ;({offer, ports} = await relayOffer(pc,offer,AbortSignal.timeout(6500),phone.ice))
    const answer = await pool.answer({}, {
      relayPorts: ports,
      ufrag: /^a=ice-ufrag:(\S+)/m.exec(offer.sdp)[1],
      pwd: /^a=ice-pwd:(\S+)/m.exec(offer.sdp)[1],
      fingerprint: /^a=fingerprint:sha-256 (\S+)/mi.exec(offer.sdp)[1],
    }, undefined, true, host)
    if (!answer.sdp.includes(' typ relay')) throw Error('No relay answer')
    await pc.setRemoteDescription({ type:'answer',sdp:answer.sdp })
    const echo = await Promise.race([response,new Promise(resolve=>{timer=setTimeout(resolve,7500)})])
    if (echo !== 'reply:relay-probe' || await selectedRoute(pc) !== 'turn') throw Error('Relay echo failed')
    console.log('TURN echo and ICE stats verified',mode)
  } finally { clearTimeout(timer);pool.close();pc.close() }
}
for (const mode of process.argv.slice(2)) {
  try {
    if (mode.startsWith('dual')) {
      const path = mode.slice(4)||'auto'
      const results=await Promise.allSettled([probe(path),probe(path)])
      for (const result of results) if (result.status==='rejected') throw result.reason
    }
    else await probe(mode)
  } catch (e) {
    console.error('TURN probe failed',mode,e.name,e.status ?? '', ['TURN candidate unavailable','Relay echo failed','No relay answer'].includes(e.message) ? e.message : 'negotiation')
    process.exitCode = 1
  }
}
