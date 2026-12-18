// Only the fixed desktop command can install an addon. A phone ping is a
// local availability check and must never download, execute or update code.
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../', import.meta.url))
const adapter = existsSync(join(root, 'wrtc.cjs')) ? join(root, 'wrtc.cjs') : join(root, 'runtime/wrtc.cjs')
const base = join(homedir(), 'Library/Application Support/DevLauncher/codex-remote')
const version = '0.10.0'
const arch = process.arch
const name = 'wrtc-darwin-' + arch
const folder = join(base, 'components', name + '-' + version)
const installed = join(folder, 'wrtc.node')
const legacy = join(base, 'agent/node_modules/@roamhq', name, 'wrtc.node')
const dev = join(root, '../node_modules/@roamhq', name, 'wrtc.node')
const development = existsSync(join(root, 'vite.config.ts'))
const pinned = process.platform === 'darwin' && ({
  arm64: {
    length: 25055816,
    sha256: '844f7e2ed329c652b9f07f26c8aa46930d72f6c8220dba2e63038bbe2e73cdf5',
    integrity: 'vFdi79jWuPHcnUcnuOjTvyKtmY/RI2xRQo9Y6RsIjIlYePN/7LTy00c+Ivrz4prYAPbp0oHscl7PDV64VUqGTQ==',
  },
  x64: {
    length: 29469264,
    sha256: '910e4b82e7cad29998529df19c4b265ab154dc2a2a8df5861474552c6e99af14',
    integrity: 'H6852g2xYCuaR+/TrthpdMafs4bMfAUEpvRDhsIguzrK7Dz+MKpNI8MkwdqJN8W65J+7w7k+YqXIkTHe7Fz/cg==',
  },
})[arch]

function verified(bytes) {
  return pinned && bytes.length === pinned.length && createHash('sha256').update(bytes).digest('hex') === pinned.sha256
}

function inspect(file) {
  try {
    const info = lstatSync(file)
    return pinned && info.isFile() && info.size === pinned.length ? info : null
  } catch { return null }
}

function readChecked(file) {
  if (!inspect(file)) return
  try {
    const data = readFileSync(file)
    if (verified(data)) return data
  } catch { /* moved or removed while checking */ }
}

let loaded, failed
function current() {
  return inspect(installed) ? installed : development && inspect(dev) ? dev : null
}

export function accelerationAvailable() {
  if (loaded) return true
  const file = current()
  if (!file || !existsSync(adapter)) return false
  const info = inspect(file)
  return !!info && failed !== info.ino + ':' + info.ctimeMs
}

export function loadWebRTC() {
  if (loaded) return loaded
  const file = current()
  const info = file && inspect(file)
  if (!info || !accelerationAvailable()) throw Error('局域网直连组件未安装')
  try {
    if (!readChecked(file)) throw Error('直连组件校验失败')
    loaded = require(adapter)(require(file))
    return loaded
  } catch (err) {
    failed = info.ino + ':' + info.ctimeMs
    throw err
  }
}

function save(bytes) {
  if (!verified(bytes)) throw Error('直连组件校验失败')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const tmp = join(folder, randomUUID() + '.tmp')
  try {
    writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, installed)
  } finally { rmSync(tmp, { force: true }) }
}

// Preserve a previously shipped addon before the old login snapshot is retired.
export function preserveAcceleration() {
  if (!pinned || !inspect(legacy) || readChecked(installed)) return
  const bytes = readChecked(legacy)
  if (bytes) save(bytes)
}

export function unpackAcceleration(archive) {
  if (!pinned || createHash('sha512').update(archive).digest('base64') !== pinned.integrity) {
    throw Error('直连安装包校验失败')
  }
  // Read one known member to stdout. Never extract a tree or run npm scripts.
  const result = spawnSync('/usr/bin/tar', ['-xOf', '-', 'package/wrtc.node'], {
    input: archive, env: {}, timeout: 15000, maxBuffer: 32 * 1024 * 1024,
  })
  if (result.status !== 0 || !verified(result.stdout)) throw Error('直连组件解包或校验失败')
  return result.stdout
}

function download() {
  const url = 'https://registry.npmjs.org/@roamhq/' + name + '/-/' + name + '-' + version + '.tgz'
  const response = spawnSync('/usr/bin/curl', ['-q', '-fsS', '--connect-timeout', '10', '--max-time', '75',
    '--max-filesize', '16777216', url], { timeout: 80000, maxBuffer: 16 * 1024 * 1024 })
  if (response.status !== 0) throw Error('下载直连组件失败，请检查网络后重试')
  return unpackAcceleration(response.stdout)
}

function component(install) {
  if (!pinned) throw Error('当前 Node.js 架构暂不支持直连')
  if (!existsSync(adapter)) throw Error('缺少直连适配模块，请重新构建客户端')
  const ready = !!readChecked(installed) || (development && !!readChecked(dev))
  const previous = !ready && readChecked(legacy)
  if (install && !ready) save(previous || download())
  if (install) {
    try { loadWebRTC() } catch { throw Error('直连组件加载失败，请检查 Node.js 版本') }
  }
  return { installed: ready || install, legacy: !install && !!previous, arch }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (!['status', 'install'].includes(process.argv[2])) throw Error('未知操作')
    console.log(JSON.stringify(component(process.argv[2] === 'install')))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
