// Scope physical routing to the installed Mac service's two Aliyun origins.
// No machine-wide DNS settings, proxies or route tables are modified.
import { Agent, request } from 'node:https'
import { connect } from 'node:tls'
import { spawn } from 'node:child_process'
import { Duplex } from 'node:stream'
import { binary } from './physical-peer.mjs'
import { trace } from './diagnostics.mjs'

export const useUplink = process.platform === 'darwin' && process.argv.includes('--background')
class AliyunAgent extends Agent {
  createConnection(options) {
    const host = options.hostname ?? options.host
    if (!['remote.example.invalid', 'connect.example.invalid'].includes(host) || Number(options.port) !== 443) {
      throw Error('Unexpected service endpoint')
    }
    const child = spawn(binary, ['--uplink'], {
      stdio: ['pipe','pipe','pipe'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', GOMAXPROCS: '2' },
    })
    const pipe = Duplex.from({readable: child.stdout, writable: child.stdin})
    const start = performance.now()
    let iface
    child.stderr.once('data', bytes => { iface = bytes.toString().trim() })
    const socket = connect({ socket: pipe, servername: host, rejectUnauthorized: true })
    socket.once('secureConnect', () => trace('uplink', { iface, protocol: 'tls',
      portal: host === 'remote.example.invalid', elapsedMs: performance.now() - start }))
    const failed = () => socket.destroy(Error('Physical transport unavailable'))
    child.on('error', failed)
    pipe.on('error', failed)
    socket.once('close', () => {
      pipe.destroy()
      if (child.exitCode === null && !child.killed) child.kill()
    })
    return socket
  }
}
export const uplink = new AliyunAgent({ keepAlive: true, maxFreeSockets: 3, timeout: 30000 })

export function directoryRequest(path, options) {
  return new Promise((resolve, reject) => {
    const req = request('https://connect.example.invalid/v1/' + path, {
      agent: uplink, method: 'POST', headers: options.headers, signal: options.signal,
    }, res => {
      let size = 0
      const parts = []
      res.on('error', reject)
      res.on('data', data => {
        if ((size += data.length) > 1024 * 1024) return res.destroy(Error('Unexpected response size'))
        parts.push(data)
      })
      res.on('end', () => resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300,
        json: () => JSON.parse(Buffer.concat(parts).toString('utf8')) }))
    })
    req.on('error', reject)
    req.end(options.body)
  })
}
