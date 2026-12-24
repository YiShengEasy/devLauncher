import { parseArgs } from 'node:util'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect } from './protocol.mjs'
import { Bridge } from './bridge.mjs'
import { workspace } from './workspace.mjs'
import { portalEnabled, desktopRoutesEnabled, entryState } from './entry.mjs'
import { connectStore } from './connect-store.mjs'
import { preparePhysicalRtc } from './physical-peer.mjs'
import { Gateway } from './http.mjs'
import { GuestModel } from './guest-model.mjs'
import { WorkBuddy } from './workbuddy.mjs'
import { check, Problem } from './messages.mjs'

const str = { type: 'string' }
const { values: args } = parseArgs({ options: {
  managed: { type: 'boolean' }, background: { type: 'boolean' }, port: str, listen: str, origin: str, cert: str, key: str, socket: str, codex: str,
} })
const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const runtime = join(homedir(), 'Library/Application Support/DevLauncher/codex-remote')
const report = msg => process.stdout.write(JSON.stringify(msg) + '\n')
let gateway, rpc, shuttingDown = false
function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  gateway?.close()
  rpc?.close()
  process.stdin.pause()
}
function fail(message) {
  if (shuttingDown) return
  report({ type: 'error', message })
  process.exitCode = 1
  shutdown()
}
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
process.stdout.on('error', shutdown)

async function start() {
  check(args.managed, '请使用 DevLauncher 或 console.mjs 启动，配对信息只通过本机控制管道传递。')
  const port = Number(args.port || 47831)
  const host = args.listen || '127.0.0.1'
  check(Number.isInteger(port) && port > 0 && port <= 65535, '无效的端口')
  if (host !== '127.0.0.1') {
    check(/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)[\d.]+$/.test(host) &&
      args.cert && args.key && !args.origin, '局域网监听需要私有 IPv4 地址和 HTTPS 证书')
  }
  const tls = args.cert && { cert: readFileSync(args.cert), key: readFileSync(args.key), minVersion: 'TLSv1.2' }
  if (args.origin) {
    const url = new URL(args.origin)
    check(!tls && url.protocol === 'https:' && [url.origin, url.origin + '/'].includes(args.origin),
      '外部地址应为 HTTPS 域名，不包含路径')
  }
  const origin = args.origin || (tls ? 'https://' : 'http://') + host + ':' + port
  check(existsSync(join(dist, 'index.html')), '请先在 app 目录执行 npm run build:remote')
  mkdirSync(runtime, { recursive: true, mode: 0o700 })
  try { preparePhysicalRtc(runtime) } catch {
    if (args.background) throw new Problem('后台远程组件校验失败，请更新后台服务')
    // Keep the foreground WebSocket path available if RTC cannot be prepared.
    process.stderr.write('远程直连组件不可用，已保留 WebSocket 连接。\n')
  }
  try { rpc = await connect(args) } catch (e) { throw new Problem(e.message) }
  if (shuttingDown) return rpc.close()
  rpc.once('close', () => fail('Codex 连接已断开，请重新启动远程访问。'))
  const bridge = await new Bridge(rpc).init()
  if (shuttingDown) return
  const audit = (action, { id, readOnly, guest }, { serverMs, route } = {}) => {
    const record = { time: new Date().toISOString(), action, device: id, readOnly, guest, serverMs, route }
    appendFileSync(join(runtime, 'access.jsonl'), JSON.stringify(record) + '\n', { mode: 0o600 })
  }
  check(!args.background || (args.origin && host === '127.0.0.1'), '后台服务只支持本机回环上的 HTTPS 转接')
  const deviceFile = args.background ? join(runtime, 'devices.json') : undefined
  const workbuddy = process.platform === 'darwin' ? new WorkBuddy({ runtime }) : undefined
  gateway = new Gateway(bridge, { dist, origin, tls, audit, deviceFile,
    portalEnabled: !!args.background && portalEnabled(runtime, origin),
    enableGroupRoutes: !!args.background && desktopRoutesEnabled(runtime, origin),
    connectStore: args.background ? connectStore(runtime, origin) : undefined, guestModel: new GuestModel(args.codex), workbuddy })
  const activeTasks = () => gateway.guests.pending + (workbuddy?.pending ?? 0) + bridge.changing.size + bridge.pending.size +
    [...bridge.sessions.values()].filter(s => ['active', 'waiting'].includes(s.status)).length
  const shared = workspace(bridge, audit)
  let autoRenew = false, controlId, projects, wasBusy = false
  const state = (activityOnly = false) => {
    // This list is for the local control panel only. Pairing and workspace
    // access always check the current project assignments in the bridge.
    if (!activityOnly || !projects) projects = bridge.catalog({ projectsOnly: true }).projects
    const count = activeTasks()
    wasBusy = count > 0
    report({ type: 'state', url: gateway.url.origin, mode: rpc.mode,
      projects, connect: gateway.connect?.status(), dropReceipts: true, fileDropSupported: true, desktopSupported: true, desktopDurations: true,
      desktopPairingLifetime: true, desktopMultiGrant: true, trackpadSupported: true,
      devices: [...gateway.devices.values()].map(d => ({ ...d, ...gateway.phoneStatus(d), desktop: gateway.desktop.allowed(d), desktopConnected: gateway.desktop.connected(d), desktopUntil: gateway.desktop.until(d) })),
      filesSupported: true,
      workbuddySupported: !!workbuddy, workbuddyReady: workbuddy?.ready() ?? false,
      guestSupported: true, workspaceSupported: true,
      ...(args.background && { anytimePairSupported: true, anytimeClaim: gateway.anytimeClaim }),
      ...entryState(gateway, autoRenew), activeTasks: count, controlId })
  }
  gateway.server.listen(port, host)
  await once(gateway.server, 'listening')
  gateway.server.on('error', () => fail('监听异常，远程访问已关闭。'))
  gateway.on('state', () => {
    try { state() } catch { fail('无法读取 Codex 项目索引，请检查本机环境。') }
  })
  // Task state is not a pairing change. Keep the desktop stop guard current
  // without re-reading project indexes for every streamed token.
  const activityChanged = () => {
    if (shuttingDown || (wasBusy && gateway.guests.pending)) return
    if ((activeTasks() > 0) !== wasBusy) state(true)
  }
  gateway.on('delivery', () => { if (!shuttingDown) state(true) })
  gateway.on('guestActivity', activityChanged)
  gateway.on('workbuddyActivity', activityChanged)
  bridge.on('change', activityChanged)
  state()
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  input.on('line', line => {
    try {
      const req = JSON.parse(line)
      if (req.action === 'connect' && req.controlId) {
        const controlId = req.controlId
        if (!gateway.connect) report({ type: 'rejected', controlId, message: '请先开启兼容后台' })
        else void gateway.connect.run(req).then(result => report({ type: 'ack', controlId,
          ...(req.operation === 'invite' && { connectInvite: result }),
          ...(req.operation === 'routeOpen' && { routeHandoff: result?.routeHandoff }) }),
          e => report({ type: 'rejected', controlId, message: e instanceof Problem ? e.message : '设备协调失败，请检查网络和登录钥匙串' }))
        return
      }
      if (req.action === 'workspace' && req.controlId) {
        // Never block approval responses or associate async results with another request.
        void shared(req).then(report)
        return
      }
      controlId = req.controlId
      if (req.action === 'pairAnytime') {
        check(args.background && controlId, '请先启用兼容后台')
        const old = autoRenew
        autoRenew = false
        try { gateway.issueAnytime(req.ticket) }
        catch (error) { autoRenew = old; throw error }
      } else if (req.action === 'pair') {
        const renew = req.autoRenew === true
        const old = autoRenew
        autoRenew = renew
        try { gateway.issue(req.readOnly, req.projects, renew) }
        catch (error) { autoRenew = old; throw error }
      } else if (req.action === 'guestPair') gateway.issueGuest()
      else if (req.action === 'cancelGuestPair') gateway.cancelGuestPair()
      else if (req.action === 'cancelPair') {
        autoRenew = false
        gateway.cancelPair()
      }
      else if (req.action === 'revoke') gateway.revoke(req.id)
      else if (req.action === 'cancelDrop' && controlId) gateway.cancelDrop(req)
      else if (req.action === 'dropFile') {
        try { gateway.dropFile(req) }
        catch (error) {
          if (controlId) throw error
          state()
        }
      }
      else if (req.action === 'desktop') {
        try { gateway.setDesktop(req) }
        catch (error) {
          if (controlId) throw error
          state()
        }
      }
      else if (req.action === 'files') {
        try { gateway.setFiles(req.id, req) }
        catch (error) {
          if (controlId) throw error
          state()
        }
      }
      else if (req.action === 'workbuddy') {
        try { gateway.setWorkBuddy(req.id, req.enabled) }
        catch (error) {
          if (controlId) throw error
          // A manually launched service has no request IDs. A stale device
          // selection must not take unrelated phone sessions offline.
          state()
        }
      }
      else if (req.action === 'status') state()
      else if (req.action === 'retire' || (args.background && req.action === 'restart')) {
        check(!activeTasks(), '有正在执行的任务或审批，请等待任务结束后再关闭。')
        if (req.ifUnused) check(!gateway.devices.size, '请先退出已配对设备，再切换为后台运行。')
        if (req.action === 'retire') gateway.clearDevices()
        report({ type: 'retired', controlId })
        shutdown()
      }
      else if (req.action === 'stop') shutdown()
      // No-op revocations and cancellations may not trigger the change event.
      if (controlId && !shuttingDown) report({ type: 'ack', controlId })
    } catch (err) {
      if (controlId) report({ type: 'rejected', controlId, message: err instanceof Problem ? err.message : '本机控制请求失败' })
      else fail(err instanceof Problem ? err.message : '本机控制请求失败')
    } finally { controlId = undefined }
  })
  input.on('close', shutdown)
}

start().catch(error => fail(error instanceof Problem ? error.message :
  error.code === 'EADDRINUSE' ? '端口已被占用，请关闭旧服务或更换端口。' :
  '服务启动失败，请检查本机目录权限、监听地址与证书。'))
