import { preserveAcceleration } from './server/acceleration.mjs'
// User-level Mac login item. Install a private snapshot so changing the
// checkout, cleaning dist/ or closing Terminal cannot break a running job.
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { accessSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { agentDir, channel, control, dir, ensurePrivateDir, getStatus, label, origin, page,
  pairingMode, plist, port, replacePrivate } from './local-control.mjs'

const base = dirname(fileURLToPath(import.meta.url))
const runtime = join(dir, 'agent')
const domain = 'gui/' + process.getuid?.()
const job = domain + '/' + label
const devices = join(dir, 'devices.json')
const owned = 'DevLauncher Codex Remote v1'
const rootFiles = ['console.mjs', 'service.mjs', 'local-control.mjs', 'pair-page.mjs', 'frp-supervisor.mjs',
  'workbuddy-login.mjs', '登录 WorkBuddy.command']
const dependencies = ['ws']

function stableNode() {
  for (const bin of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
    if (existsSync(bin) && realpathSync(bin) === realpathSync(process.execPath)) return bin
  }
  return process.execPath
}

const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
export function agentPlist() {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    '<key>Label</key><string>' + label + '</string>',
    '<key>ProgramArguments</key><array>',
    ...[stableNode(), join(runtime, 'console.mjs'), 'agent'].map(s => '<string>' + xml(s) + '</string>'),
    '</array>',
    '<key>WorkingDirectory</key><string>' + xml(dir) + '</string>',
    '<key>EnvironmentVariables</key><dict>',
    '<key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>',
    '<key>NODE_ENV</key><string>production</string>',
    '</dict>',
    '<key>RunAtLoad</key><true/>',
    '<key>KeepAlive</key><true/>',
    '<key>ThrottleInterval</key><integer>15</integer>',
    '<key>ExitTimeOut</key><integer>8</integer>',
    '<key>Umask</key><integer>63</integer>',
    '</dict></plist>', '',
  ].join('\n')
}

// This login item owns one dedicated HTTP tunnel. Never start a general
// frpc configuration that could publish unrelated services at every login.
export function validatePreset(text, expectedOrigin = origin) {
  if (!expectedOrigin) return false
  const sections = new Map()
  let fields
  for (const row of text.split(/\r?\n/)) {
    const line = row.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const heading = /^\[([^\]]+)\]$/.exec(line)
    if (heading) {
      if (sections.has(heading[1])) return false
      fields = new Map()
      sections.set(heading[1], fields)
      continue
    }
    const eq = line.indexOf('=')
    if (!fields || eq < 1) return false
    const name = line.slice(0, eq).trim().toLowerCase()
    if (fields.has(name) || name === 'includes') return false
    fields.set(name, line.slice(eq + 1).trim())
  }
  const server = sections.get('common'), tunnel = sections.get('codex-remote')
  return sections.size === 2 && !!server && expectedOrigin === 'https://codex-remote.' + server.get('server_addr') &&
    server.get('tls_enable') === 'true' && tunnel?.get('type') === 'http' &&
    tunnel.get('local_ip') === '127.0.0.1' && tunnel.get('local_port') === port &&
    tunnel.get('subdomain') === 'codex-remote' && !tunnel.has('plugin')
}

function launch(...args) {
  return spawnSync('/bin/launchctl', args, { timeout: 8000, encoding: 'utf8' }).status === 0
}

function ownPlist() {
  const s = lstatSync(plist, { throwIfNoEntry: false })
  if (!s) return false
  if (s.isFile() && s.uid === process.getuid() && s.nlink === 1) {
    const body = readFileSync(plist, 'utf8')
    if (body.includes('<string>' + label + '</string>') &&
      body.includes('<string>' + xml(join(runtime, 'console.mjs')) + '</string>')) return true
  }
  throw Error('已有同名登录项，未修改它')
}

export function prepareRuntime(source, parent) {
  if (!existsSync(join(source, 'dist/index.html'))) throw Error('请先构建 Codex 手机网页')
  const stage = mkdtempSync(join(parent, '.agent-'))
  try {
    for (const item of [...rootFiles, 'server', 'dist']) {
      // Development builds keep the standalone renderer under runtime/.
      // Installed apps and their login snapshots already have it at the root.
      const renderer = join(source, 'runtime', 'pair-page.mjs')
      const input = item === 'pair-page.mjs' && existsSync(renderer) ? renderer : join(source, item)
      cpSync(input, join(stage, item), { recursive: true })
    }
    const wrapper = existsSync(join(source, 'wrtc.cjs')) ? 'wrtc.cjs' : 'runtime/wrtc.cjs'
    cpSync(join(source, wrapper), join(stage, 'wrtc.cjs'))
    if (process.platform === 'darwin') {
      const helper = existsSync(join(source, 'physical-rtc')) ? 'physical-rtc' : 'runtime/physical-rtc'
      cpSync(join(source, helper), join(stage, 'physical-rtc'))
      accessSync(join(stage, 'physical-rtc'), constants.X_OK)
    }
    const require = createRequire(join(source, 'console.mjs'))
    for (const pkg of dependencies) {
      const packagePath = require.resolve.paths(pkg).map(p => join(p, pkg))
        .find(p => existsSync(join(p, 'package.json')))
      if (!packagePath) throw Error('缺少后台组件 ' + pkg)
      cpSync(realpathSync(packagePath), join(stage, 'node_modules', pkg), { recursive: true })
    }
    writeFileSync(join(stage, '.owner'), owned, { mode: 0o600 })
    const test = spawnSync(stableNode(), ['--input-type=module', '-e',
      "import './pair-page.mjs';import './server/bridge.mjs';import './server/workspace.mjs';import './server/http.mjs';import './server/guest-model.mjs';import './server/workbuddy.mjs';import './frp-supervisor.mjs'"],
    { cwd: stage, timeout: 7000, stdio: 'ignore', env: { PATH: '/usr/bin:/bin', NODE_ENV: 'production' } })
    if (test.status !== 0) throw Error('后台组件检查失败，需要 Node.js 22.13 或更高版本')
    return stage
  } catch (error) {
    rmSync(stage, { recursive: true, force: true })
    throw error
  }
}

function installSnapshot(updating = false) {
  const prior = lstatSync(runtime, { throwIfNoEntry: false })
  if (updating && !prior) throw Error('未找到已安装的后台服务')
  if (prior && (!prior.isDirectory() || prior.uid !== process.getuid() ||
      readFileSync(join(runtime, '.owner'), 'utf8') !== owned)) throw Error('后台服务目录已被其他应用占用')
  if (prior) preserveAcceleration()
  const stage = prepareRuntime(base, dir)
  const backup = stage + '.previous'
  if (prior) renameSync(runtime, backup)
  try { renameSync(stage, runtime) }
  catch (e) {
    if (prior) renameSync(backup, runtime)
    throw e
  }
  if (updating) return backup
  if (prior) rmSync(backup, { recursive: true, force: true })
}

async function ready(previous) {
  for (let i = 0; i < 130; i++) {
    const status = await getStatus().catch(() => null)
    if (status?.background && (!previous || (status.instance && status.instance !== previous.instance))) return status
    await delay(250)
  }
  throw Error('登录项尚未就绪，请检查“系统设置 → 通用 → 登录项与扩展”及本机 Codex 的访问权限')
}

// Updating the private runtime must not take the "disable" path: that path
// revokes every device and clears their chat histories by design.
export async function update() {
  ensurePrivateDir()
  if (!ownPlist() || !launch('print', job)) throw Error('请先开启后台服务')
  const current = await getStatus()
  if (!current?.background || current.url !== origin || current.activeTasks !== 0) {
    throw Error('服务尚未就绪或仍有任务、审批，请稍后更新')
  }
  const backup = installSnapshot(true)
  let result
  try {
    const check = await getStatus()
    if (!check?.background || check.activeTasks !== 0 || check.instance !== current.instance) {
      throw Error('后台服务状态已变化，已取消更新')
    }
    if (current.instance) {
      await control({ action: 'restart', instance: current.instance }, 9000)
    } else if (!launch('kill', 'SIGTERM', job)) {
      // The first release only supports a graceful launchd restart.
      throw Error('无法重启旧版后台服务')
    }
    result = await ready(current)
  } catch (error) {
    // launchd will pick up the previous snapshot on its next retry.
    const failed = backup + '.failed'
    renameSync(runtime, failed)
    renameSync(backup, runtime)
    rmSync(failed, { recursive: true, force: true })
    throw error
  }
  rmSync(backup, { recursive: true, force: true })
  return result
}

async function retire(current, ifUnused) {
  if (!current) return
  if (current.activeTasks) throw Error('请等待手机任务和待审批操作结束后再关闭')
  if (ifUnused && current.devices.length) throw Error('请先退出已配对设备，再切换为后台运行')
  if (current.background === undefined) {
    // Only the previous, uninstrumented launcher lacks active-task reporting.
    // Do not replace it when there is any evidence of earlier write access.
    const records = readFileSync(join(dir, 'access.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    if (current.mode !== 'local' || current.devices.length || !records.every(row => row.readOnly === true &&
      ['pair', 'revoke'].includes(row.action))) throw Error('请先确认并关闭旧版独立服务，再切换为后台运行')
  }
  await control({ action: 'stop', ifUnused }, 9000)
  for (let i = 0; i < 50 && existsSync(channel); i++) await delay(100)
}

export async function enable() {
  ensurePrivateDir()
  const installed = ownPlist()
  const current = await getStatus()
  const loaded = launch('print', job)
  if (loaded && !installed) throw Error('已有同名服务，未修改它')
  if (loaded && installed) return current?.background ? current : ready()
  if (current?.background) throw Error('请先关闭现有后台服务')
  if (current && (current.url !== origin || current.devices.length || current.activeTasks)) {
    throw Error('独立服务已在使用，需先结束任务并退出配对设备')
  }
  // The preset is local, private and never embedded in the login item.
  const frp = join(dir, 'frp')
  if (!origin) throw Error('请检查专用 frp/origin.txt 中的 HTTPS 地址和文件权限')
  const config = join(frp, 'frpc.ini')
  accessSync(join(frp, 'frpc'), constants.X_OK)
  const file = lstatSync(config)
  if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077)) throw Error('请检查独立 FRP 配置文件权限')
  const checked = spawnSync(join(frp, 'frpc'), ['verify','-c',config], { cwd: frp, stdio: 'ignore', timeout: 6000 })
  if (checked.status !== 0) throw Error('独立 FRP 配置验证失败')
  if (!validatePreset(readFileSync(config, 'utf8'))) throw Error('后台模式需要专用的 Codex Remote FRP 配置')
  installSnapshot()
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  const candidate = plist + '.' + process.pid + '.tmp'
  writeFileSync(candidate, agentPlist(), { mode: 0o600, flag: 'wx' })
  try {
    if (spawnSync('/usr/bin/plutil', ['-lint', candidate], { stdio: 'ignore' }).status !== 0) throw Error('登录项配置检查失败')
    await retire(current, true)
    renameSync(candidate, plist)
  } finally {
    if (existsSync(candidate)) unlinkSync(candidate)
  }
  if (!launch('bootstrap', domain, plist)) {
    if (!installed && !launch('print', job)) unlinkSync(plist)
    throw Error('无法加载登录项，请确认当前 Mac 用户已登录并允许后台运行')
  }
  return ready()
}

export async function disable() {
  ensurePrivateDir()
  const installed = ownPlist()
  const current = await getStatus()
  if (current?.background && !installed) throw Error('未找到归属明确的登录项')
  await retire(current, false)
  if (installed) {
    if (launch('print', job) && !launch('bootout', job) && launch('print', job)) throw Error('无法关闭后台登录项')
    unlinkSync(plist)
    if (existsSync(devices)) unlinkSync(devices)
    replacePrivate(pairingMode, 'off')
  }
  if (existsSync(page)) {
    const { writePairPage } = await import('./pair-page.mjs')
    writePairPage(page, null)
  }
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  try {
    if (process.platform !== 'darwin') throw Error('登录项仅适用于 macOS')
    const action = process.argv[2]
    if (action === 'enable') {
      const info = await enable()
      console.log('已启用登录自启', info.url, info.frp.state)
    } else if (action === 'update') {
      const info = await update()
      console.log('后台服务已更新', info.url, info.frp.state)
    } else if (action === 'disable') {
      await disable()
      console.log('已停用登录自启并关闭远程访问')
    } else if (action === 'status') {
      const s = await getStatus()
      console.log(JSON.stringify({ installed: ownPlist(), loaded: launch('print', job), running: !!s,
        background: s?.background, url: s?.url, frp: s?.frp, activeTasks: s?.activeTasks, devices: s?.devices.length,
        guestSupported: s?.guestSupported, guestPairing: s?.guestPairing }))
    } else throw Error('用法 node service.mjs enable | update | disable | status')
  } catch (e) {
    console.error(e.code === 'ENOENT' ? '未找到独立 FRP 配置或后台服务组件' : e.message)
    process.exitCode = 1
  }
}
