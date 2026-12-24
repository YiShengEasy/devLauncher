import { trace, tracing } from './diagnostics.mjs'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import WebSocket, { WebSocketServer } from 'ws'
import { lifetime } from './devices.mjs'
import { check } from './messages.mjs'
import { desktopApps } from './desktop-apps.mjs'

let sessionNumber = 0
const valid = value => typeof value === 'string' && /^[\w-]{32}$/.test(value)
const eligible = d => d && !d.revoked && !d.guest && d.readOnly === false &&
  d.projects.length === 0 && d.createdAt + lifetime * 1000 > Date.now()

// The control and frame channels still share an SCTP association (or a
// single portal socket). Yield between fragments and leave control messages
// out of this FIFO. Never jump ahead to the next delta or drop a partial IDR.
function frameSender(phone, media, active, disconnect) {
  const size = 16384
  const queue = []
  let offset = 0, queued = 0, stopped = false, busy = false, next, retry
  const schedule = error => {
    if (stopped) return
    if (error) return disconnect('send')
    if (queue.length) next = setImmediate(pump)
    else busy = false
  }
  const drained = () => {
    clearTimeout(retry)
    media.onbufferedamountlow = null
    schedule()
  }
  function pump() {
    if (stopped) return
    if (!queue.length) {
      busy = false
      return
    }
    if (!active()) return disconnect()
    // The native helper reports a low-water mark at 16 KiB. Limit its
    // outbound queue, including writes still waiting on the helper pipe.
    if (media && media.bufferedAmount >= 3 * size) {
      media.onbufferedamountlow = drained
      retry = setTimeout(drained, 20).unref()
      return
    }
    try {
      const frame = queue[0]
      if (!offset) (media ?? phone).send('frame:' + frame.length)
      const part = frame.subarray(offset, offset + size)
      offset += part.length
      if (offset === frame.length) {
        queued -= queue.shift().length
        offset = 0
      }
      if (media) {
        media.send(new Uint8Array(part.buffer, part.byteOffset, part.byteLength))
        schedule()
      } else {
        // Do not queue another portal fragment until the previous write
        // completes. An echo arriving meanwhile can be written immediately.
        phone.send(part, { binary: true }, schedule)
      }
    } catch { disconnect('send') }
  }
  return {
    push(frame) {
      // The encoder's ACK window never exceeds three frames. Fail closed if
      // this invariant breaks instead of indefinitely buffering screen data.
      if (queue.length >= 3 || queued + frame.length > 32 * 1024 * 1024) return disconnect('backpressure')
      queue.push(frame)
      queued += frame.length
      if (!busy) {
        busy = true
        pump()
      }
    },
    pause() {
      // A resumed display always starts with a full image. Only complete an
      // already announced frame, so the receiver stays at a valid boundary.
      queue.length = offset ? 1 : 0
      queued = queue[0]?.length ?? 0
    },
    close() {
      stopped = true
      clearImmediate(next)
      clearTimeout(retry)
      if (media) media.onbufferedamountlow = null
      queue.length = 0
    },
  }
}

// Only the local control pipe can provide a port and a short-lived invitation.
// Never put them on a device object: those are persisted and reported to the UI.
export class DesktopAccess {
  // Pairing object identity is the authority: a reused id or copied device
  // must not resurrect a grant. Only an authenticated transport holds input.
  #grants = new Map()
  #holder
  #ws = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 16384 })
  constructor(url, changed) {
    this.url = url
    this.changed = changed
  }

  set(device, enabled, port, token, instance, minutes = 15) {
    if (enabled) {
      // A full pairing duration is capped below by the original pairing deadline.
      check([15, 60, 240, 7 * 24 * 60].includes(minutes), '无效的桌面授权时长')
      check(eligible(device) && this.url.protocol === 'https:', '仅支持 HTTPS 下具有全部项目操作权限的个人设备', 403)
      check(Number.isInteger(port) && port >= 1024 && port <= 65535 &&
        valid(token) && valid(instance) && token !== instance, '远程桌面尚未就绪')
      for (const other of this.#grants.values()) {
        check(other.device === device || other.token !== token, '桌面授权不可跨设备复用', 403)
      }
      this.#clear(device)
      const until = Math.min(Date.now() + minutes * 60000, device.createdAt + lifetime * 1000)
      const grant = { device, port, token, instance, until, probes: new Set(), generation: 0 }
      grant.timer = setTimeout(() => {
        if (this.#grants.get(device) === grant) this.revoke(device)
      }, until - Date.now()).unref()
      this.#grants.set(device, grant)
    } else this.#clear(device)
    this.changed()
  }

  allowed(device) {
    const grant = this.#grants.get(device)
    return !!grant && grant.until > Date.now() && !!eligible(device)
  }

  busy(device) {
    return !!this.#holder && this.#holder.device !== device
  }

  #current(grant) {
    return this.#grants.get(grant.device) === grant && this.allowed(grant.device) && !this.busy(grant.device)
  }

  connected(device) {
    return this.allowed(device) && this.#grants.get(device).connected === true
  }

  until(device) {
    return this.allowed(device) ? this.#grants.get(device).until : undefined
  }

  invitation(device) {
    check(this.allowed(device), '请先在 Mac 上允许本设备控制桌面', 403)
    check(!this.busy(device), '桌面正由其他设备控制', 409)
    return this.#grants.get(device).token
  }

  revoke(device) {
    if (!this.#grants.has(device)) return
    this.#clear(device)
    this.changed()
  }

  #clear(device) {
    const grant = this.#grants.get(device)
    this.#grants.delete(device)
    if (grant) {
      clearTimeout(grant.timer)
      clearTimeout(grant.grace)
      for (const cancel of grant.probes) cancel()
      grant.disconnect?.()
    }
  }

  close() {
    for (const device of this.#grants.keys()) this.#clear(device)
    this.#ws.close()
  }

  upgrade(req, socket, head, device, origin = this.url) {
    if (req.url !== '/desktop/ws' || req.headers.host !== origin.host ||
        req.headers.origin !== origin.origin || !this.allowed(device) ||
        this.busy(device) || this.#grants.get(device).probes.size >= 4) return socket.destroy()
    const grant = this.#grants.get(device)
    // The portal forwards neither query strings nor WebSocket subprotocols.
    // Wait for a bounded first packet before claiming the single viewer slot.
    this.#ws.handleUpgrade(req, socket, head, phone => {
      const release = () => {
        clearTimeout(timer)
        grant.probes.delete(cancel)
        phone.off('message', first)
        phone.off('error', cancel)
        phone.off('close', release)
      }
      const cancel = () => {
        release()
        phone.terminate()
      }
      const first = (data, binary) => {
        const warm = !binary && data.toString() === 'warm'
        if (binary || !this.#current(grant) ||
            (!warm && grant.disconnect)) return cancel()
        release()
        this.#relay(phone, device, warm)
        if (!warm) phone.emit('message', data, false)
      }
      const timer = setTimeout(cancel, 8000).unref()
      grant.probes.add(cancel)
      phone.once('error', cancel).once('close', release).once('message', first)
    })
  }

  handler(device, turn = false) {
    this.invitation(device)
    const grant = this.#grants.get(device)
    return (owner, channel, close, frames, warm = false, peer) => {
      if (owner !== device || !this.#current(grant) || (!warm && grant.disconnect)) return close()
      const phone = new EventEmitter()
      phone.media = frames ?? channel
      Object.defineProperties(phone, {
        readyState: { get: () => channel.readyState === 'open' ? WebSocket.OPEN : WebSocket.CLOSED },
        bufferedAmount: { get: () => channel.bufferedAmount + (frames?.bufferedAmount ?? 0) },
      })
      phone.terminate = close
      phone.send = chunk => channel.send(chunk.toString())
      channel.onmessage = ({ data }) => {
        if (typeof data !== 'string' || Buffer.byteLength(data) > 16384) return close()
        // Only the gateway knows whether this peer uses a billed relay.
        // Do not let a client select a LAN encoder budget on that path.
        if (turn && data !== 'latency') {
          let message
          try { message = JSON.parse(data) } catch { return close() }
          if (message?.type === 'video' && message.route !== 'off') {
            data = JSON.stringify({ type: 'video', route: 'turn' })
          }
        }
        phone.emit('message', data, false)
      }
      this.#relay(phone, device, warm, frames, peer, turn)
      return () => {
        if (frames) frames.onopen = null
        channel.onmessage = null
        phone.emit('close')
      }
    }
  }

  #relay(phone, device, warm = false, frames, peer, turn = false) {
    const info = { session: ++sessionNumber, peer, warm, split: !!frames }
    const start = Date.now()
    trace(peer ? 'desktop-open' : 'wss-open', info)
    const grant = this.#grants.get(device)
    const previous = grant.disconnect
    const generation = grant.generation
    let issueHandoff = false, standby = false
    let host, idle, release, startup, ackDeadline, sender, closed = false, chunks = false
    const disconnect = (reason = 'closed') => {
      if (closed) return
      trace('desktop-close', { ...info, reason, elapsedMs: Date.now() - start })
      closed = true
      grant.probes.delete(disconnect)
      if (grant.standby === disconnect) delete grant.standby
      if (grant.disconnect === disconnect) {
        delete grant.disconnect
        if (this.#holder === grant) this.#holder = undefined
        const wasConnected = grant.connected
        grant.connected = false
        // The viewer closes its old transport just before sending login on
        // the winner. Allow for reordered delivery, never for a new session.
        if (this.#grants.get(device) === grant && grant.handoff) {
          grant.grace = setTimeout(() => {
            delete grant.handoff
            grant.standby?.('expiry')
          }, 2000).unref()
        }
        if (wasConnected && this.#grants.get(device) === grant) this.changed()
      }
      clearTimeout(release)
      clearTimeout(idle)
      clearTimeout(deadline)
      clearTimeout(startup)
      clearTimeout(ackDeadline)
      sender?.close()
      phone.terminate()
      host?.terminate()
    }
    const claim = () => {
      if (grant.standby === disconnect) delete grant.standby
      else grant.standby?.('replaced')
      grant.disconnect?.('replaced')
      clearTimeout(grant.grace)
      delete grant.handoff
      grant.requiresHandoff = issueHandoff
      grant.generation++
      grant.disconnect = disconnect
    }
    let deadline = setTimeout(() => disconnect('handshake-timeout'), 8000).unref()
    if (warm) grant.probes.add(disconnect)
    else claim()
    phone.on('close', () => disconnect('phone')).on('error', () => disconnect('error'))
    const connect = () => {
      if (closed || grant.disconnect !== disconnect || !this.#current(grant)) return disconnect()
      // Never proxy the incoming request, including cookies or auth headers.
      const address = '127.0.0.1:' + grant.port
      host = new WebSocket('ws://' + address + '/ws', {
        origin: 'http://' + address, perMessageDeflate: false, handshakeTimeout: 4000,
        maxPayload: 16 * 1024 * 1024,
      })
      let verified = false
      host.on('close', () => disconnect('host-close')).on('error', () => disconnect('error'))
      host.once('upgrade', res => {
        verified = res.headers['x-devlauncher-desktop'] === grant.instance
      })
      host.once('open', () => {
        if (grant.disconnect !== disconnect || !verified || !this.#current(grant)) return disconnect()
        clearTimeout(deadline)
        // Viewer pings every three seconds, including when the desktop is still.
        idle = setTimeout(() => disconnect('idle'), 9000).unref()
        host.send(JSON.stringify({ token: grant.token }))
        if (chunks || phone.media) {
          sender = frameSender(phone, phone.media, () =>
            grant.disconnect === disconnect && this.#current(grant) &&
            phone.readyState === WebSocket.OPEN, disconnect)
        }
        // Current Mac hosts start sampling immediately on login. Pause until
        // the viewer negotiates quality/AVC, otherwise the default JPEG and
        // its deltas can fill the entire window ahead of the first IDR.
        let draining = false, visible = true, negotiatedQuality = false
        let outstanding = 0, firstFrame, acknowledged = false
        const resume = () => {
          startup = undefined
          if (closed || !visible) return
          if (grant.disconnect !== disconnect || !this.#current(grant) ||
              host.readyState !== WebSocket.OPEN) return disconnect()
          host.send('{"type":"display","enabled":true}')
        }
        const viewerControl = msg => {
          if (msg?.type === 'display' && typeof msg.enabled === 'boolean') {
            visible = msg.enabled
            clearTimeout(startup)
            startup = undefined
            if (!visible) {
              sender?.pause()
              outstanding = 0
              clearTimeout(ackDeadline)
            }
          } else if (startup && ((!negotiatedQuality && msg?.type === 'quality') || msg?.type === 'video')) {
            negotiatedQuality = true
            clearTimeout(startup)
            // WebCodecs capability checks finish asynchronously after quality.
            // WSS is JPEG only. Always relay the control before resuming.
            startup = setTimeout(resume, (peer || chunks) && msg.type === 'quality' ? 35 : 0).unref()
          } else if (msg?.type === 'ack' && outstanding) {
            if (!acknowledged) {
              acknowledged = true
              trace('first-ack', { ...info, elapsedMs: Date.now() - start, ackMs: Date.now() - firstFrame })
            }
            if (--outstanding) ackDeadline.refresh()
            else clearTimeout(ackDeadline)
          }
        }
        const canLaunch = () => !closed && grant.connected && grant.disconnect === disconnect &&
          this.#current(grant) && host.readyState === WebSocket.OPEN && phone.readyState === WebSocket.OPEN
        let applications
        let activeEchoes = 0, activeLast = 0
        const relay = to => (chunk, binary) => {
          if (grant.disconnect !== disconnect || !this.#current(grant) ||
              to.readyState !== WebSocket.OPEN) return disconnect()
          if (to.bufferedAmount > 8 * 1024 * 1024) return disconnect('backpressure')
          // Use the same gateway endpoint as a warm probe, without an extra
          // round trip through the capture host. This budget starts at hello
          // and is independent of the unauthenticated probe budget.
          if (to === host && !binary && chunk.length === 7 && chunk.toString() === 'latency') {
            if (!grant.connected || phone.readyState !== WebSocket.OPEN) return
            const now = performance.now()
            if (now - activeLast >= 2000) activeEchoes = 0
            if (activeEchoes >= 3) return
            activeLast = now
            activeEchoes++
            try { phone.send('latency', { binary: false }) } catch { disconnect('send') }
            return
          }
          if (to === phone && binary) {
            if (draining || !visible) return
            if (firstFrame == null) {
              firstFrame = Date.now()
              trace('first-frame', { ...info, elapsedMs: firstFrame - start, buffer: chunk.length })
            }
            // Heartbeats can continue even when the decoder never advances.
            // Do not synthesize ACKs or drop deltas on an active stream.
            if (outstanding++ === 0) {
              ackDeadline = setTimeout(() => {
                trace('frame-timeout', { ...info, outstanding, buffer: phone.bufferedAmount })
                disconnect('timeout')
              }, 6000).unref()
            }
          }
          if (!binary && (to === host || draining || tracing())) {
            try {
              const msg = JSON.parse(chunk)
              if (to === host && (msg?.type === 'apps' || msg?.type === 'openApp')) {
                // Only a verified Mac hello enables the launcher. Never pass
                // launcher requests to the native mouse/keyboard input path.
                if (!applications || !canLaunch()) return
                idle.refresh()
                applications(msg).then(reply => {
                  if (reply && canLaunch()) forward(JSON.stringify(reply), false)
                }).catch(() => disconnect('send'))
                return
              }
              if (to === host && msg?.type === 'frameProgress') {
                trace('frame-progress', { ...info, binary: msg.binary, assembled: msg.assembled, visible: msg.visible,
                  decode: msg.decode, buffer: msg.buffer })
                return
              }
              if (to === host && chunks && msg?.type === 'video' && msg.route !== 'off') {
                // Use the host's conservative relay encoder profile on WebSocket.
                chunk = Buffer.from('{"type":"video","route":"turn"}')
              }
              if (to === host) viewerControl(msg)
              else if (draining && msg?.type === 'pong' && msg.id === 0) {
                draining = false
                return
              }
              if (tracing() && to === host) {
                if (msg.type === 'ping' || msg.type === 'pathStats') {
                  const { route, rttMs, baselineMs, queueMs, drawMs, refreshes, decision, candidate, candidateMs } = msg
                  trace(msg.type, { ...info, route, rttMs, baselineMs, queueMs, drawMs, refreshes, decision, candidate, candidateMs })
                } else if (msg.type === 'video' || msg.type === 'keyframe' || msg.type === 'quality') {
                  trace(msg.type, { ...info, route: msg.route, mode: msg.mode })
                }
              } else if (tracing() && msg.type === 'pong' && msg.stats) {
                const { captureMs, ackMs, outstanding, window, targetKbps } = msg.stats
                trace('pong', { ...info, captureMs, ackMs, outstanding, window, targetKbps, buffer: phone.bufferedAmount })
              }
            } catch { /* Preserve the host's handling of unrecognized controls. */ }
          }
          if (to === host) idle.refresh()
          try {
            if (sender && binary && to === phone) sender.push(chunk)
            else to.send(chunk, { binary })
          } catch { disconnect('send') }
        }
        phone.on('message', relay(host))
        // A granted device may still be idle, connecting or refused as busy.
        const forward = relay(phone)
        host.once('message', (data, binary) => {
          host.on('message', forward)
          if (binary || grant.disconnect !== disconnect || !this.#current(grant)) return forward(data, binary)
          let hello
          try { hello = JSON.parse(data) } catch { return forward(data, binary) }
          if (hello?.type !== 'hello') return forward(data, binary)
          if (hello.mac === true && process.platform === 'darwin') {
            applications = desktopApps(canLaunch)
            hello.apps = true
            data = JSON.stringify(hello)
          }
          if (issueHandoff) {
            // Only the authenticated viewer receives this ephemeral proof.
            // It is not sent to the capture host or recorded in diagnostics.
            grant.handoff = randomBytes(24).toString('base64url')
            data = JSON.stringify({ ...hello, handoff: grant.handoff })
          }
          if (hello.keyframe === true && hello.videoOptions === true) {
            // The ordered local pong fences off any pre-pause frames. The
            // host clears its ACK queue and restarts with a full image.
            draining = true
            host.send('{"type":"display","enabled":false}')
            host.send('{"type":"ping","id":0}')
            startup = setTimeout(resume, 450).unref()
          }
          trace('hello', { ...info, elapsedMs: Date.now() - start })
          grant.connected = true
          this.changed()
          forward(data, binary)
        })
      })
    }
    let ready = false, loggedIn = false
    const activate = () => {
      if (!ready || !loggedIn || closed) return
      if (!this.#current(grant)) return disconnect()
      const replacing = previous || grant.handoff
      if (warm) {
        grant.probes.delete(disconnect)
        claim()
      }
      // All WSS and RTC winners pass this synchronous gate after login.
      // Cancel pre-existing probes too: a late handshake must not become
      // active after the new controller disconnects.
      this.#holder = grant
      for (const other of this.#grants.values()) {
        if (other === grant) continue
        clearTimeout(other.grace)
        delete other.handoff
        for (const cancel of other.probes) cancel()
        other.disconnect?.('busy')
      }
      if (!warm) return connect()
      clearTimeout(deadline)
      deadline = setTimeout(() => disconnect('handshake-timeout'), 8000).unref()
      // Give the local single-controller listener time to release input.
      if (replacing) release = setTimeout(connect, 120).unref()
      else connect()
    }
    // Cold-race siblings may join the very first winner only with its
    // proof. Later probes belong to the exact session they observed.
    const matches = proof => {
      const same = generation === grant.generation
      if (same && !previous && !grant.disconnect && !standby && proof == null) return true
      if (!same && (previous || grant.generation !== generation + 1)) return false
      if (grant.handoff) return proof === grant.handoff
      return same && !standby && !grant.requiresHandoff && proof == null &&
        (!grant.disconnect || (grant.connected && grant.disconnect === previous))
    }
    let echoes = 0, lastEcho = 0
    const loginPacket = (data, binary) => {
      if (closed || binary || !this.#current(grant)) return disconnect()
      if (warm && ready && data.toString() === 'latency') {
        const now = performance.now()
        if (standby && (!grant.connected || grant.standby !== disconnect)) return disconnect()
        if (echoes === 3) {
          if (!standby || now - lastEcho < 5000) return disconnect()
          echoes = 0
        }
        lastEcho = now
        echoes++
        if (standby) deadline.refresh()
        try { phone.send('latency', { binary: false }) } catch { disconnect('send') }
        return
      }
      let login
      try { login = JSON.parse(data) } catch { return disconnect() }
      if (login?.type === 'standby') {
        if (!turn || !warm || !ready || echoes !== 3 || grant.standby || !grant.connected ||
            !grant.handoff || !matches(login.handoff)) return disconnect()
        grant.standby = disconnect
        standby = true
        clearTimeout(deadline)
        // The TURN lease in LanPeers still expires independently of activity.
        deadline = setTimeout(() => disconnect('idle'), 60000).unref()
        trace('turn-standby', info)
        return
      }
      phone.off('message', loginPacket)
      if (login?.token !== grant.token || (warm && (!ready || !matches(login.handoff)))) return disconnect()
      issueHandoff = login.standbyTurn === true
      if (!warm) grant.requiresHandoff = issueHandoff
      chunks = phone instanceof WebSocket && login.chunks === true
      trace('viewer-login', { ...info, chunks, rtc: login.rtc, direct: login.direct, turn: login.turn,
        p2p: login.p2p, secure: login.secure, viewer: login.viewer })
      if (warm && tracing() && Array.isArray(login.measured)) {
        for (const item of login.measured.slice(0, 4)) {
          trace('path-measure', { ...info, candidate: item?.path, candidateMs: item?.ms })
        }
      }
      loggedIn = true
      activate()
    }
    phone.on('message', loginPacket)
    const opened = () => {
      if (closed || ready) return
      ready = true
      if (warm) {
        try { phone.send('ready', { binary: false }) } catch { return disconnect() }
      } else activate()
    }
    if (frames && frames.readyState !== 'open') frames.onopen = opened
    else opened()
  }
}
