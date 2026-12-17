// Public traffic reaches only the bridge on loopback. Management stays on
// the current user's private Unix socket, including launchd and the desktop UI.
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { chmodSync, existsSync, lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writePairPage } from './pair-page.mjs'
import { FrpSupervisor } from './frp-supervisor.mjs'
import { channel, control, dir, ensurePrivateDir, getStatus, origin, page, pairingMode, port, replacePrivate } from './local-control.mjs'

const [action, arg] = process.argv.slice(2)
const background = action === 'agent'
const showInBrowser = () => spawn('/usr/bin/open', [page], { stdio: 'ignore' })

async function run() {
  const instance = randomUUID()
  process.umask(0o077)
  ensurePrivateDir()
  if (await getStatus()) throw Error('已有实例正在运行')
  if (existsSync(channel)) {
    if (!lstatSync(channel).isSocket()) throw Error('控制接口路径被占用')
    unlinkSync(channel)
  }

  let state, stopping = false, nextId = 0, retired = false, ready = false
  const jobs = new Map()
  const endpoint = background ? origin : process.env.DEVLAUNCHER_REMOTE_ORIGIN || origin
  if (!endpoint) throw Error('请检查专用 frp/origin.txt 中的 HTTPS 地址和文件权限')
  const service = spawn(process.execPath, [fileURLToPath(new URL('./server/main.mjs', import.meta.url)),
    '--managed', '--port', background ? port : process.env.DEVLAUNCHER_REMOTE_PORT || port,
    '--origin', endpoint,
    ...(background ? ['--background'] : [])], { stdio: ['pipe', 'pipe', 'inherit'] })
  const proxy = new FrpSupervisor({ dir: join(dir, 'frp'), onChange: ({ state }) => {
    if (state === 'online') console.log('FRP 已连接')
    if (state === 'retrying') console.error('FRP 暂时不可用，正在重试')
  } })

  function request(input) {
    if (stopping || !service.stdin.writable) throw Error('服务正在关闭')
    return new Promise((resolve, reject) => {
      const controlId = ++nextId
      const timer = setTimeout(() => {
        jobs.delete(controlId)
        reject(Error('本机服务响应超时'))
      }, input.action === 'workspace' ? 60000 : 6000)
      jobs.set(controlId, { resolve, reject, timer })
      service.stdin.write(JSON.stringify({ ...input, controlId }) + '\n')
    })
  }

  const snapshot = () => ({ ...state, background, frp: proxy.status })
  async function handle(cmd) {
    if (!ready || stopping) throw Error('服务尚未就绪')
    if (cmd.action === 'status') {
      await request({ action: 'status' })
      return { instance, url: state.url, mode: state.mode, projects: state.projects.length, devices: state.devices,
        background, frp: proxy.status, activeTasks: state.activeTasks, pairing: !!state.pair,
        guestSupported: state.guestSupported === true, guestPairing: !!state.guestPair,
        filesSupported: state.filesSupported === true,
        workbuddySupported: state.workbuddySupported === true, workbuddyReady: state.workbuddyReady === true }
    }
    if (cmd.action === 'desktop') {
      const p = cmd.request
      switch (p?.action) {
        case 'workspace':
          if (!state.workspaceSupported) throw Error('请先更新后台服务')
          return request({ action: 'workspace', path: p.path, body: p.body })
        case 'status': break
        case 'refresh': await request({ action: 'status' }); break
        case 'pair': await request({ action: 'pair', readOnly: p.readOnly, projects: p.projects }); break
        case 'cancelPair': await request({ action: 'cancelPair' }); break
        case 'guestPair':
        case 'cancelGuestPair': await request({ action: p.action }); break
        case 'revoke': await request({ action: 'revoke', id: p.id }); break
        case 'files':
          await request({ action: 'files', id: p.id, library: p.library, folders: p.folders, upload: p.upload })
          break
        case 'workbuddy':
          await request({ action: 'workbuddy', id: p.id, enabled: p.enabled })
          break
        default: throw Error('未知桌面操作')
      }
      return snapshot()
    }
    if (cmd.action === 'restart' && background && cmd.instance === instance) {
      await request({ action: 'restart' })
      void stop()
      return '正在更新后台服务'
    }
    if (cmd.action === 'stop') {
      await request({ action: 'retire', ifUnused: cmd.ifUnused === true })
      void stop()
      return '远程服务正在关闭'
    }
    if (cmd.action === 'revoke' && state.devices.some(d => d.id === cmd.arg)) {
      await request({ action: 'revoke', id: cmd.arg })
      return '已撤销设备'
    }
    if (cmd.action === 'cancel') {
      await request({ action: 'cancelPair' })
      return '已停用配对码'
    }
    if (cmd.action === 'pair') {
      const readOnly = cmd.arg === 'rotate' ? state.pair?.readOnly ?? true : cmd.arg === 'readonly'
      if (cmd.arg === 'rotate' && state.pair?.projects?.length) throw Error('请在桌面设置中更换限项目配对码')
      if (cmd.arg === 'rotate' || !state.pair?.autoRenew || state.pair.readOnly !== readOnly ||
          state.pair.expiresAt <= Date.now()) {
        await request({ action: 'pair', readOnly, autoRenew: true })
      } else writePairPage(page, state.pair)
      return '请在本机打开 ' + page
    }
    throw Error('无效操作')
  }

  const admin = createServer(socket => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(10000, () => socket.destroy())
    createInterface({ input: socket }).once('line', async line => {
      try {
        const cmd = JSON.parse(line)
        if (cmd.action === 'desktop' && cmd.request?.action === 'workspace') socket.setTimeout(65000)
        const result = await handle(cmd)
        socket.end((typeof result === 'string' ? result : JSON.stringify(result)) + '\n')
      } catch (e) {
        socket.end(JSON.stringify({ type: 'error', message: e instanceof SyntaxError ? '无效的管理请求' : e.message }) + '\n')
      }
    })
  })

  const startup = setTimeout(() => stop('启动超时'), 40000)
  async function stop(message) {
    if (stopping) return
    stopping = true
    clearTimeout(startup)
    if (message && !retired) { console.error(message); process.exitCode = 1 }
    if (admin.listening) admin.close()
    for (const job of jobs.values()) { clearTimeout(job.timer); job.reject(Error('服务已停止')) }
    jobs.clear()
    const shutdown = proxy.stop()
    service.stdin.end()
    const deadline = setTimeout(() => {
      if (service.exitCode == null && !service.signalCode) service.kill('SIGKILL')
    }, 4500)
    deadline.unref()
    if (existsSync(page)) writePairPage(page, null)
    await shutdown
  }
  process.once('SIGINT', () => stop())
  process.once('SIGTERM', () => stop())
  service.stdin.on('error', () => stop('本机控制管道已关闭'))
  service.on('exit', () => stop('Codex 服务已停止'))
  service.on('error', () => stop('无法启动 Codex 服务'))
  admin.on('error', () => stop('本机管理入口无法启动'))

  createInterface({ input: service.stdout }).on('line', line => {
    if (stopping) return
    let msg
    try { msg = JSON.parse(line) } catch { return stop('本机服务响应异常') }
    if (msg.type === 'error') return stop(msg.message)
    if (msg.type === 'state') {
      const initial = !state
      const changed = initial || state.pair?.code !== msg.pair?.code
      state = msg
      if (changed) {
        try {
          writePairPage(page, msg.pair)
          // Remember the user's pairing preference only. Never persist a
          // pairing secret, or reopen pairing following an explicit revoke.
          if (background && !initial) {
            replacePrivate(pairingMode, msg.pair?.autoRenew ? (msg.pair.readOnly ? 'readonly' : 'control') : 'off')
          }
        } catch { return stop('无法更新本机配对页面') }
      }
      if (initial) {
        clearTimeout(startup)
        admin.listen(channel, async () => {
          try {
            chmodSync(channel, 0o600)
            const mode = background && existsSync(pairingMode) ? readFileSync(pairingMode, 'utf8') : 'off'
            if (arg === 'pair' || ['control', 'readonly'].includes(mode)) {
              await request({ action: 'pair', readOnly: mode === 'readonly', autoRenew: true })
              if (arg === 'pair' && !background) showInBrowser()
            }
            ready = true
            proxy.start()
            console.log('本机已就绪', state.url, state.mode)
          } catch { stop('无法启动本机配对入口') }
        })
      }
      return
    }
    if (msg.type === 'retired') retired = true
    const job = jobs.get(msg.controlId)
    if (!job) return
    jobs.delete(msg.controlId)
    clearTimeout(job.timer)
    if (msg.type === 'rejected') job.reject(Error(msg.message))
    else if (msg.type === 'workspace') job.resolve(msg)
    else job.resolve()
  })
}

try {
  if (background || action === 'start') await run()
  else if (action === 'stop') {
    const { disable } = await import('./service.mjs')
    await disable()
    console.log('已关闭远程访问')
  } else if (['status','pair','cancel','revoke'].includes(action)) {
    const reply = await control({ action, arg }, 10000)
    console.log(typeof reply === 'string' ? reply : JSON.stringify(reply))
    if (action === 'pair' && arg === 'show') showInBrowser()
  } else throw Error('用法 node console.mjs start | status | pair [readonly|rotate] | cancel | revoke 设备编号 | stop')
} catch (e) {
  console.error(['ENOENT', 'ECONNREFUSED'].includes(e.code) ? '未找到本机远程服务' : e.message)
  process.exitCode = 1
}
