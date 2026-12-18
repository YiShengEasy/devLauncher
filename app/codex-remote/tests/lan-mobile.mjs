// Real Chromium + Mac WebRTC. The HTTPS endpoint and all chats, grants,
// images and replies here are temporary fixtures. No real FRP or model.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:https'
import { once, EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { FileTransfers } from '../server/file-transfers.mjs'
import { mkdirSync, realpathSync } from 'node:fs'
import { Gateway } from '../server/http.mjs'

const { chromium } = createRequire(import.meta.url)('playwright')
const tmp = mkdtempSync(join(tmpdir(), 'remote-lan-test-'))
let gateway, browser, proxy
try {
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-subj', '/CN=localhost',
    '-days', '1', '-keyout', 'key', '-out', 'cert'], { cwd: tmp, stdio: 'ignore' })
  const http = [], sends = []
  proxy = createServer({ key: readFileSync(join(tmp, 'key')), cert: readFileSync(join(tmp, 'cert')) }, (req, res) => {
    http.push(req.url.split('?')[0])
    gateway.server.emit('request', req, res)
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const origin = 'https://127.0.0.1:' + proxy.address().port
  const thread = { id: 'one', title: '直连测试', cwd: tmp, projectCwd: tmp, updatedAt: 1, status: 'completed', control: 'direct' }
  const projects = [{ name: '示例', cwd: tmp }]
  const bridge = new EventEmitter()
  const items = [{ id: 'sample', kind: 'assistant', text: '测试回复' + '内容'.repeat(8000) + '末尾标记' }]
  copyFileSync(fileURLToPath(new URL('../dist/icon-512.png', import.meta.url)), join(tmp, 'sample.png'))
  items.push({ id: 'photo', kind: 'assistant', text: '![预览](sample.png)' })
  const workbuddy = Object.assign(new EventEmitter(), {
    state: () => ({ threads: [{ ...thread, id: 'wb:demo', title: '独立测试', writeVersion: 'sample' }], projects, ready: true }),
    history: () => ({ thread: workbuddy.state().threads[0], items: [{ id: 'wb-a', kind: 'assistant', text: '测试内容' }] }),
    act: (_, action, data) => { sends.push({ action, data }); return { threadId: data.threadId } },
    revoke() {}, close() {},
  })
  Object.assign(bridge, {
    sessions: new Map(), catalog: () => ({ projects, threads: [thread] }),
    state: () => ({ host: 'Mac', projects, threads: [thread], requests: [], models: [], mode: 'local', readOnly: false }),
    history: () => ({ thread, items }),
    act: (_, action, data) => {
      sends.push({ action, data })
      if (data.text === '丢失回执') gateway.peers.revoke(device)
      return { threadId: thread.id }
    },
  })
  const shared = join(realpathSync.native(tmp), 'shared')
  const inbox = join(realpathSync.native(tmp), 'inbox')
  mkdirSync(shared)
  const files = new FileTransfers({ db: join(tmp, 'absent.sqlite'), inbox })
  gateway = new Gateway(bridge, { files, origin, dist: fileURLToPath(new URL('../dist', import.meta.url)), workbuddy })
  const code = gateway.issue(false, []).code
  gateway.once('state', () => {
    const d = [...gateway.devices.values()][0]
    gateway.setWorkBuddy(d.id, true)
  })
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
  const context = await browser.newContext({ locale: "zh-CN", ignoreHTTPSErrors: true, viewport: { width: 320, height: 700 },
    isMobile: true, hasTouch: true, serviceWorkers: 'block' })
  const print = await context.newPage()
  await print.setContent('<p>PDF A</p><p style="break-before:page">PDF B</p>')
  await print.pdf({ path: join(shared, 'document.pdf') })
  await print.close()
  const page = await context.newPage()
  page.setDefaultTimeout(9000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('response', res => { if (res.url().endsWith('/api/direct')) console.log('Negotiation HTTP', res.status()) })
  const route = name => page.locator('header .connection[data-route=' + name + '] .latency').waitFor()
  const draft = page.getByRole('textbox', { name: '消息' })
  const send = page.getByRole('button', { name: '发送', exact: true })
  const fits = async () => assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('header, .top, .chat-head, .composer')]
    .filter(e => e.scrollWidth > e.clientWidth + 1).map(e => [e.className,e.clientWidth,e.scrollWidth])), [])
  await page.goto(origin + '/#pair=' + code)
  await route('lan')
  const device = [...gateway.devices.values()][0]
  assert.equal(http.filter(x => x === '/api/pair').length, 1)
  await fits()
  console.log('Connected', await page.locator('header .connection').innerText())
  http.length = 0
  await page.getByText('直连测试').click()
  await page.getByText(/末尾标记/).waitFor()
  await page.waitForFunction(() => document.querySelector('.messages img[src^="blob:"]')?.naturalWidth > 0)
  assert(!http.includes('/api/image') && !http.includes('/api/thread'))
  items.push({ id: 'push', kind: 'assistant', text: '直连推送已到达' })
  bridge.emit('change')
  await page.getByText('直连推送已到达').waitFor({ timeout: 3000 })
  await route('lan')
  await fits()
  await draft.fill('保留草稿')
  gateway.peers.revoke(device)
  await route('public')
  assert.equal(await draft.inputValue(), '保留草稿')
  assert(!http.includes('/api/send'))
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
  await route('lan')
  assert.equal(await draft.inputValue(), '保留草稿')
  http.length = 0
  const attachment = Buffer.alloc(850000, 98)
  await page.locator('input[type=file]').setInputFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: attachment })
  await draft.fill('直连发送')
  await send.click()
  await page.waitForFunction(() => document.querySelector('textarea:enabled')?.value === '')
  assert.equal(sends.length, 1)
  await page.getByRole('button', { name: 'sample.txt' }).waitFor({ state: 'hidden' })
  assert.equal(sends[0].data.text, '直连发送')
  assert(Buffer.from(sends[0].data.files[0].data.split(',')[1], 'base64').equals(attachment))
  assert(!http.includes('/api/send'))
  await draft.fill('丢失回执')
  await send.click()
  await route('public')
  await page.getByText(/未收到操作确认/).waitFor()
  assert.equal(sends.length, 2)
  assert(!http.includes('/api/send'))
  assert.equal(await draft.inputValue(), '丢失回执')
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
  await route('lan')
  await page.getByRole('button', { name: '返回', exact: true }).click()
  await page.getByRole('button', { name: 'WorkBuddy', exact: true }).click()
  await page.getByText('独立测试').click()
  await page.getByText('测试内容').waitFor()
  await route('lan')
  await draft.fill('文字续聊')
  await send.click()
  await page.waitForFunction(() => document.querySelector('textarea:enabled')?.value === '')
  assert.equal(sends[2].data.threadId, 'wb:demo')
  assert(!http.includes('/api/send'))
  assert.equal(gateway.devices.size, 1)
  await page.getByRole('button', { name: '返回', exact: true }).click()
  gateway.setFiles(device.id, { library: true, folders: [shared], upload: true })
  http.length = 0
  const fileButton = page.getByRole('button', { name: '文件', exact: true })
  await fileButton.click()
  await page.getByText('目录', { exact: true }).click()
  await page.getByText('shared', { exact: true }).click()
  await page.getByText('document.pdf', { exact: true }).click()
  await page.getByText('1 / 2', { exact: true }).waitFor()
  await page.getByRole('button', { name: '下一页' }).click()
  await page.getByText('2 / 2', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  const data = Buffer.alloc(720000, 65)
  await page.getByRole('button', { name: '传到 Mac', exact: true }).click()
  const [picker] = await Promise.all([page.waitForEvent('filechooser'),
    page.getByRole('button', { name: '选择文件', exact: true }).click()])
  await picker.setFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: data })
  await page.getByText('已存入收件夹', { exact: true }).waitFor()
  await page.getByRole('button', { name: '完成', exact: true }).click()
  assert(readFileSync(join(inbox, 'sample.txt')).equals(data))
  await page.getByRole('button', { name: '全部目录' }).click()
  await page.getByText('inbox', { exact: true }).click()
  const [download] = await Promise.all([page.waitForEvent('download'),
    page.getByRole('button', { name: '下载 sample.txt', exact: true }).click()])
  assert(readFileSync(await download.path()).equals(data))
  assert(!http.some(path => ['/api/files','/api/file','/api/upload'].includes(path)))
  gateway.setFiles(device.id, { library: false, folders: [], upload: false })
  await fileButton.waitFor({ state: 'hidden' })
  console.log('PASS LAN file browsing, PDF, multi-part upload and download, file-only revocation')
  gateway.revoke(device.id)
  await page.getByText('连接你的电脑').waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS LAN, RTT, large replies, failover, drafts, no duplicate writes, reconnect, WorkBuddy and revocation')
} finally {
  await browser?.close()
  gateway?.close()
  proxy?.close()
  proxy?.closeAllConnections()
  rmSync(tmp, { recursive: true, force: true })
}
