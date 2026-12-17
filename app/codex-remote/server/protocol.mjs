import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { EventEmitter, once } from 'node:events'
import WebSocket from 'ws'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { isIPv4 } from 'node:net'

export const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')

// Only adopt a literal loopback or RFC 1918 proxy from macOS. A login agent
// does not inherit terminal settings. Never modify the FRP or phone process.
function proxyHost(host) {
  if (host === 'localhost' || host === '::1') return true
  if (!isIPv4(host)) return false
  const [a, b] = host.split('.').map(Number)
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
}

export function codexEnvironment(env, settings) {
  if (Object.keys(env).some(k => /^(https?|all)_proxy$/i.test(k))) return env
  if (settings === undefined && process.platform === 'darwin') {
    const result = spawnSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 1200 })
    if (result.status === 0) settings = result.stdout
  }
  if (!settings || !/^\s*HTTPSEnable\s*:\s*1\s*$/m.test(settings)) return env
  const host = settings.match(/^\s*HTTPSProxy[ \t]*:[ \t]*(\S+)[ \t]*$/m)?.[1]
  if (!host || !proxyHost(host)) return env
  const port = Number(settings.match(/^\s*HTTPSPort[ \t]*:[ \t]*(\d+)[ \t]*$/m)?.[1])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return env
  const bypass = [env.NO_PROXY, env.no_proxy, '127.0.0.1', 'localhost', '::1'].filter(Boolean).join(',')
  const address = host === 'localhost' ? '127.0.0.1' : host === '::1' ? '[::1]' : host
  return { ...env, HTTPS_PROXY: 'http://' + address + ':' + port, NO_PROXY: bypass, no_proxy: bypass }
}

// Prefer the desktop binary. Some Homebrew versions only implement the old, interactive CLI.
export function findCli(explicit) {
  const candidates = [process.env.CODEX_APP_RUNTIME_CLI_PATH, join(homedir(), 'Library/Application Support/DevLauncher/codex-remote/codex-cli')]
  for (const root of ['/Applications', join(homedir(), 'Applications')]) {
    for (const app of ['ChatGPT', 'Codex']) {
      const resources = join(root, app + '.app', 'Contents/Resources')
      candidates.push(join(resources, 'codex-cli/bin/codex'), join(resources, 'codex'))
    }
  }
  candidates.push('codex', '/opt/homebrew/bin/codex', '/usr/local/bin/codex')
  for (const bin of explicit ? [explicit] : candidates) {
    if (!bin || (bin !== 'codex' && !existsSync(bin))) continue
    const help = spawnSync(bin, ['app-server', '--help'], { encoding: 'utf8', timeout: 4000 })
    if (!help.status && help.stdout?.includes('--listen')) return bin
  }
  throw new Error('未找到支持 app-server 的 Codex，请指定桌面应用内的 codex 可执行文件。')
}

export class Rpc extends EventEmitter {
  pending = new Map()
  sequence = 0
  closed = false

  constructor(bin, socket, { cwd = homedir(), args = [], launcher = [], env } = {}) {
    super()
    this.mode = socket ? 'shared' : 'local'
    if (socket) {
      this.ws = new WebSocket('ws+unix://' + socket + ':/', { handshakeTimeout: 5000, perMessageDeflate: false })
      this.ws.on('message', data => this.receive(data.toString()))
      this.ws.on('error', () => this.close())
      this.ws.on('close', () => this.close())
      return
    }
    this.createWriter = () => new Rpc(bin, null, { cwd, args, launcher, env })
    const [executable, ...params] = [...launcher, bin, 'app-server', '--listen', 'stdio://', ...args]
    this.child = spawn(executable, params,
      { stdio: ['pipe', 'pipe', 'ignore'], cwd, windowsHide: true, env: env ?? codexEnvironment(process.env) })
    this.child.on('error', () => this.close())
    this.child.on('exit', () => this.close())
    this.child.stdin.on('error', () => this.close())
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on('line', line => this.receive(line))
  }

  receive(line) {
    if (this.closed) return
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.method) {
      this.emit(msg.id == null ? 'notification' : 'request', msg)
      return
    }
    const job = this.pending.get(msg.id)
    if (!job) return
    this.pending.delete(msg.id)
    clearTimeout(job.timer)
    if (msg.error) {
      const err = new Error(msg.error.message || 'Codex 请求失败')
      err.code = msg.error.code
      job.reject(err)
    } else job.resolve(msg.result)
  }

  write(msg) {
    if (this.closed) throw new Error('Codex 已断开')
    if (this.ws) return this.ws.send(JSON.stringify(msg))
    if (!this.child.stdin.writable) throw new Error('Codex 已断开')
    this.child.stdin.write(JSON.stringify(msg) + '\n')
  }

  call(method, params = {}, timeout = 25000) {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence
      this.write({ id, method, params })
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('Codex 响应超时，请先刷新确认任务状态。'))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
    })
  }

  // Cancel only this sample. The source turn is shared and must never be interrupted.
  async sample(params, signal, onRequestId) {
    signal.throwIfAborted()
    const result = this.call('thread/sample', params, 120000)
    const requestId = this.sequence
    onRequestId?.(requestId)
    const abort = () => {
      const job = this.pending.get(requestId)
      if (!job) return
      this.pending.delete(requestId)
      clearTimeout(job.timer)
      job.reject(signal.reason)
      this.call('thread/sample/cancel', { requestId }, 2000).catch(() => {})
    }
    signal.addEventListener('abort', abort, { once: true })
    try { return await result }
    finally { signal.removeEventListener('abort', abort) }
  }

  async initialize() {
    if (this.ws) await once(this.ws, 'open')
    await this.call('initialize', {
      clientInfo: { name: 'devlauncher_remote', title: 'DevLauncher Remote', version: '1.0.0' },
      capabilities: { experimentalApi: true, requiredHumanApproval: true, requestAttestation: false },
    }, 12000)
    this.write({ method: 'initialized', params: {} })
    return this
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.ws?.terminate()
    this.child?.stdin.end()
    if (this.child?.exitCode == null && this.child?.pid) {
      this.child.kill('SIGTERM')
      setTimeout(() => { if (this.child.exitCode == null && !this.child.signalCode) this.child.kill('SIGKILL') }, 2000).unref()
    }
    for (const job of this.pending.values()) {
      clearTimeout(job.timer)
      job.reject(new Error('Codex 连接中断，请检查桌面服务。'))
    }
    this.pending.clear()
    this.emit('close')
  }

  async finish() {
    const child = this.child
    if (!child?.pid || child.exitCode !== null || child.signalCode) return this.close()
    this.finishing = true
    const exited = new Promise(resolve => child.once('exit', resolve))
    // EOF lets the CLI flush the rollout before giving up its writer.
    child.stdin.end()
    const timer = setTimeout(() => this.close(), 750).unref()
    await exited
    clearTimeout(timer)
  }
}

export async function connect({ codex, socket } = {}) {
  const bin = findCli(codex)
  const control = socket || join(codexHome, 'app-server-control', 'app-server-control.sock')
  const rpc = new Rpc(bin, (socket || existsSync(control)) ? control : null)
  try {
    return await rpc.initialize()
  } catch {
    rpc.close()
    throw new Error(rpc.mode === 'shared' ? '无法连接共享 Codex App Server，请检查控制套接字。' : '本机 Codex App Server 启动失败，请检查版本、登录和配置。')
  }
}
