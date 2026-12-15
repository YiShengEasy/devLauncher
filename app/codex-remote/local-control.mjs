import { createConnection } from 'node:net'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { chmodSync, lstatSync, readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const label = 'com.yisheng.devlauncher.codex-remote'
export const dir = join(homedir(), 'Library/Application Support/DevLauncher/codex-remote')
export const channel = join(dir, 'control.sock')
export const page = join(dir, 'phone.html')
export const agentDir = join(homedir(), 'Library/LaunchAgents')
export const plist = join(agentDir, label + '.plist')
// Pin the HTTPS endpoint separately from the tunnel credentials.
export function presetOrigin(file) {
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 300) return ''
    const value = readFileSync(file, 'utf8').trim()
    const url = new URL(value)
    return value === url.origin && /^https:\/\/codex-remote\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(value) ? value : ''
  } catch { return '' }
}
export const origin = presetOrigin(join(dir, 'frp', 'origin.txt'))
export const port = '47831'
export const pairingMode = join(dir, 'pairing-mode')

export function ensurePrivateDir() {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const s = lstatSync(dir)
  if (!s.isDirectory() || s.uid !== process.getuid()) throw Error('控制目录必须由当前用户拥有')
  if (s.mode & 0o077) chmodSync(dir, 0o700)
}

export function replacePrivate(path, content) {
  const temp = path + '.' + randomUUID()
  writeFileSync(temp, content, { mode: 0o600, flag: 'wx' })
  renameSync(temp, path)
}

export async function control(message, timeout = 5000) {
  const socket = createConnection(channel)
  socket.setTimeout(timeout, () => socket.destroy(Error('本机管理接口响应超时')))
  try {
    await once(socket, 'connect')
    const input = createInterface({ input: socket })
    socket.write(JSON.stringify(message) + '\n')
    for await (const line of input) {
      if (line.startsWith('{')) {
        const parsed = JSON.parse(line)
        if (parsed.type === 'error') throw Error(parsed.message)
        return parsed
      }
      return line // previous foreground launcher
    }
    throw Error('本机管理接口已断开')
  } finally { socket.destroy() }
}

export async function getStatus() {
  try { return await control({ action: 'status' }) }
  catch (error) {
    if (['ECONNREFUSED', 'ENOENT'].includes(error.code)) return null
    throw error
  }
}
