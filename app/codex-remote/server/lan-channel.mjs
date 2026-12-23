import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { setTimeout as wait } from 'node:timers/promises'

// The reliable, ordered data channel carries the same requests as HTTPS.
// Only the authenticated peer can supply a request. It cannot supply headers,
// an identity, cookies, a destination host or another signalling request.
const get = /^(?:ping|state|quota|(?:state|thread|image|files?)\?[^#\s]+)$/
const post = /^(?:send|respond|interrupt|upload)$/
const chunkSize = 16384

export function serveChannel(channel, close, dispatch) {
  const active = new Map()
  let idle, upload, stopped = false, last = 0
  function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(idle)
    for (const res of active.values()) res.destroy()
    close()
  }
  const reset = () => {
    clearTimeout(idle)
    idle = setTimeout(stop, 65000).unref()
  }
  reset()
  channel.addEventListener('close', stop)
  channel.addEventListener('error', stop)

  // Multiplex replies by id. Bound the native send queue, even when the
  // phone leaves Wi-Fi in the middle of a screenshot or a large history.
  async function reply(res, id, status, mime, bytes) {
    if (res.destroyed) return
    channel.send(JSON.stringify([id, status, mime, bytes.length]))
    for (let pos = 0; pos < bytes.length; pos += chunkSize) {
      while (!res.destroyed && channel.bufferedAmount > 512 * 1024) await wait(10)
      if (res.destroyed) return
      const part = bytes.subarray(pos, pos + chunkSize)
      const frame = Buffer.allocUnsafe(4 + part.length)
      frame.writeUInt32BE(id)
      part.copy(frame, 4)
      channel.send(frame)
    }
    res.destroy()
  }

  function request(id, path, bytes, metadata) {
    const req = Readable.from(bytes ? [bytes] : [])
    // Construct this field only on the authenticated data channel. The
    // gateway applies the same grant, offset and inbox checks as HTTPS.
    if (metadata) req.binaryUpload = { ...metadata, data: bytes }
    req.method = bytes ? 'POST' : 'GET'
    req.url = '/api/' + path
    req.headers = { 'x-codex-remote': '1', 'content-type': 'application/json' }
    const res = new EventEmitter()
    active.set(id, res)
    res.req = req
    res.setHeader = () => {}
    res.writeHead = (status, headers) => {
      res.status = status
      res.mime = headers['Content-Type']
      res.headersSent = true
    }
    res.destroy = () => {
      if (res.destroyed) return
      res.destroyed = true
      active.delete(id)
      res.emit('close')
    }
    res.write = text => {
      if (text.startsWith('data:') && !stopped && !res.destroyed) {
        try { channel.send('change') } catch { stop() }
      }
    }
    res.end = data => {
      if (res.destroyed) return
      if (!id) return stop()
      res.writableEnded = true
      void reply(res, id, res.status, res.mime, Buffer.isBuffer(data) ? data : Buffer.from(data)).catch(stop)
    }
    void dispatch(req, res).catch(stop)
  }

  channel.onmessage = ({ data }) => {
    try {
      if (stopped) return
      reset()
      if (typeof data !== 'string') {
        const chunk = Buffer.from(data)
        if (!upload || !chunk.length || chunk.length > chunkSize || chunk.length > upload.remaining) return stop()
        chunk.copy(upload.bytes, upload.bytes.length - upload.remaining)
        upload.remaining -= chunk.length
        if (!upload.remaining) {
          request(upload.id, upload.path, upload.bytes, upload.metadata)
          upload = undefined
        }
        return
      }
      if (data.length > 8192) return stop()
      const message = JSON.parse(data)
      const [id, path, length, metadata] = message
      // ID zero is reserved for the channel's own event subscription. An
      // idle relay can keep measuring RTT without duplicating push traffic.
      if (id === 0 && !upload && message.length === 2) {
        if (path === 'pause') return active.get(0)?.destroy()
        if (path === 'resume') {
          if (active.has(0)) return
          if (active.size >= 24) return stop()
          return request(0, 'events')
        }
      }
      if (path === 'cancel' && id > 0) return active.get(id)?.destroy()
      if (upload || !Number.isSafeInteger(id) || id <= last || id > 0xffffffff || active.size >= 24 ||
          typeof path !== 'string' || !Number.isSafeInteger(length) || length < 0) return stop()
      last = id
      if (metadata !== undefined) {
        if (path !== 'upload' || !metadata || typeof metadata !== 'object' || Array.isArray(metadata) ||
            metadata.cancel || length > 512 * 1024) return stop()
        if (!length) return request(id, path, Buffer.alloc(0), metadata)
      }
      if (!length && get.test(path)) return request(id, path)
      if (!length || !post.test(path) || length > (path === 'send' ? 12 * 1024 * 1024 : path === 'upload' ? 704 * 1024 : 256 * 1024)) return stop()
      upload = { id, path, metadata, remaining: length, bytes: Buffer.alloc(length) }
    } catch { stop() }
  }
  request(0, 'events')
  return stop
}
