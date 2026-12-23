// Local, temporary performance counters. Never log SDP, addresses, input or frames.
import { homedir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { constants, createWriteStream, readFileSync, unlinkSync } from 'node:fs'

const dir = join(homedir(), 'Library/Application Support/DevLauncher/codex-remote')
const flag = join(dir, 'diagnostics-until')
const file = join(dir, 'diagnostics.jsonl')
const routerFlag = join(dir, 'diagnostics-router')
let approvedRouter
export function testRouter() {
  return tracing() ? approvedRouter : undefined
}
export function routerUnavailable() { approvedRouter = undefined }
let until = 0, output, remaining = 20000

export function tracing() {
  return !!output && Date.now() < until && remaining > 0
}

const metrics = new Set(('peer session elapsedMs rttMs queueMs drawMs refreshes candidateMs captureMs ackMs ' +
  'outstanding window targetKbps buffer mediaBuffer iceMs txBytes rxBytes bandwidthKbps requests responses inbound ' +
  'errorCode ipv6Count hostCount mappedCount physicalCount filteredCount localCount remoteCount ms baselineMs currentMs').split(' '))
const labels = new Set(('desktop chat lan p2p direct turn wss public relay unknown off keep switch host srflx ' +
  'prflx numeric dns none udp tcp tls wifi ethernet cellular new connecting connected failed closed ' +
  'mapped changed unavailable nat-failed other-interface denied no-router double-nat disabled unsupported ' +
  'checking gathering complete completed matched mismatch missing invalid bound channel disconnected expiry handshake-timeout negotiation permission revoked idle phone error host-close ' +
  'replaced backpressure send probe paused timeout auto smooth sharp keyframe video').split(' '))

export function trace(event, fields = {}) {
  if (!tracing() || output.writableNeedDrain) return
  const entry = { time: new Date().toISOString(), event }
  for (const [k,v] of Object.entries(fields)) {
    if (metrics.has(k) && Number.isFinite(v) && v >= 0 && v < 1e12) entry[k] = Math.round(v)
    if (['mapping','stability'].includes(k) && ['same','different-port','different-ip','unknown'].includes(v)) entry[k] = v
    if (['ipv6','primary','secondary','preserved','warm','split','fixedStun','bidirectional','rtc','direct','turn','p2p','chunks','secure','portal','visible','decode','assembled','binary','viewer'].includes(k) && typeof v === 'boolean') entry[k] = v
    if (['purpose','path','route','decision','candidate','local','remote','reason','state','stun','protocol','mode','relayProtocol','gathering'].includes(k) && labels.has(v)) entry[k] = v
    if (k === 'iface' && typeof v === 'string' && /^(?:en|utun|bridge|lo|pdp_ip)\d{1,5}$/.test(v)) entry[k] = v
  }
  remaining--
  output.write(JSON.stringify(entry) + '\n')
}

function start() {
  try {
    const marker = readFileSync(flag, 'utf8')
    const end = Number(marker)
    if (!Number.isSafeInteger(end)) return
    until = Math.min(Date.now() + 1800000, end)
    // A router approval is local, network-specific and valid for one
    // diagnostic window only. Never read it from a browser or paired device.
    try {
      const value = readFileSync(routerFlag, 'utf8')
      if (value.startsWith(marker + ' ') && /^[a-f0-9]{64}$/.test(value.slice(marker.length + 1))) {
        approvedRouter = value.slice(marker.length + 1)
        unlinkSync(routerFlag)
      }
    } catch {}
    const cleanup = () => {
      output?.end()
      output = undefined
      try {
        if (readFileSync(flag, 'utf8') === marker) {
          unlinkSync(flag)
          unlinkSync(file)
        }
      } catch { /* Already removed or replaced. */ }
    }
    if (until <= Date.now()) return cleanup()
    output = createWriteStream(file, {
      flags: constants.O_APPEND | constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, mode: 0o600,
    })
    output.on('error', () => { output = undefined })
    setTimeout(cleanup, until - Date.now()).unref()
    trace('start')
  } catch { /* Missing marker means diagnostics are disabled. */ }
}
if (process.argv.includes('--background') && process.argv[1]?.endsWith('/server/main.mjs')) start()

export async function sampleIce(pc, info, channel, frames) {
  try {
    const stats = await pc.getStats()
    const rows = Array.from(stats.values())
    const selected = rows.find(r => r.type === 'transport' && r.selectedCandidatePairId)
    const pair = stats.get(selected?.selectedCandidatePairId) ?? rows.find(r =>
      r.type === 'candidate-pair' && r.state === 'succeeded' && (r.selected || r.nominated))
    const local = stats.get(pair?.localCandidateId)
    const remote = stats.get(pair?.remoteCandidateId)
    const addresses = [local?.relatedAddress, local?.ip, local?.address].filter(Boolean)
    const iface = Object.entries(networkInterfaces()).find(([,ips]) =>
      ips?.some(ip => addresses.includes(ip.address)))?.[0]
    trace('ice', { ...info, iface, local: local?.candidateType, remote: remote?.candidateType,
      protocol: local?.protocol, relayProtocol: local?.relayProtocol,
      iceMs: pair?.currentRoundTripTime * 1000, bandwidthKbps: pair?.availableOutgoingBitrate / 1000,
      txBytes: pair?.bytesSent, rxBytes: pair?.bytesReceived, requests: pair?.requestsSent,
      responses: pair?.responsesReceived, buffer: channel.bufferedAmount, mediaBuffer: frames?.bufferedAmount })
  } catch { trace('ice-unavailable', info) }
}
