// Real mobile bundle and loopback gateway, isolated from login and user conversations.
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Gateway } from '../server/http.mjs'

const { chromium } = createRequire(import.meta.url)('playwright')
const dist = process.env.CODEX_REMOTE_TEST_DIST || fileURLToPath(new URL('../dist/', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'phone-preview-'))
const project = { name: 'DevLauncher', cwd: root }
const thread = { id: 'preview', cwd: root, projectCwd: root, title: '查看手机界面效果',
  status: 'completed', control: 'direct', updatedAt: Date.now() }
const bridge = new EventEmitter()
bridge.catalog = () => ({ projects: [project], threads: [thread] })
bridge.state = () => ({ ...bridge.catalog(), requests: [], models: [], host: 'Mac', mode: 'local', readOnly: false })
const items = []
bridge.history = () => ({ thread, items })
const sample = process.env.PREVIEW_SAMPLE || join(dist, 'icon-512.png')
const photo = join(root, '手机效果.png')
const alias = process.platform === 'darwin' ? photo.replace(/^\/private\//, '/') : photo
copyFileSync(sample, photo)
bridge.act = async (_, action, body) => {
  assert.equal(action, 'send')
  assert.equal(body.threadId, thread.id)
  items.push({ id: 'user', kind: 'user', text: body.text },
    { id: 'assistant', kind: 'assistant', text: '这是手机页面的效果。\n\n[任务页面](' + alias + ')\n\n![对应预览](手机效果.png)\n\n![外部](https://example.invalid/test.png)' })
  return { threadId: thread.id }
}
const gateway = new Gateway(bridge, { origin: 'http://127.0.0.1', dist })
let browser
try {
  gateway.server.listen(0, '127.0.0.1')
  await once(gateway.server, 'listening')
  gateway.url.port = String(gateway.server.address().port)
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
  const page = await browser.newPage({ locale: "zh-CN",
    viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block',
  })
  const errors = []
  page.setDefaultTimeout(5000)
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin === gateway.url.origin) return route.continue()
    errors.push('external request')
    return route.abort()
  })
  await page.goto(gateway.issue(false).url)
  await page.getByText(thread.title, { exact: true }).tap()
  await page.getByLabel('消息', { exact: true }).fill('想看一下新版手机页面的截图')
  await page.getByRole('button', { name: '发送', exact: true }).tap()
  const photoElement = page.locator('.messages img[src^="/api/image"]')
  await photoElement.waitFor()
  await page.waitForFunction(() => document.querySelector('.messages img')?.naturalWidth > 0)
  assert.equal(await photoElement.count(), 1)
  assert.equal(await page.locator('main.messages').evaluate(el => el.scrollWidth > el.clientWidth), false)
  if (process.env.MOBILE_SHOTS) await page.screenshot({ path: join(process.env.MOBILE_SHOTS, 'reply.png'), animations: 'disabled' })
  await photoElement.tap()
  const preview = page.locator('.ant-image-preview-img')
  await preview.waitFor()
  await preview.evaluate(img => img.decode())
  if (process.env.MOBILE_SHOTS) await page.screenshot({ path: join(process.env.MOBILE_SHOTS, 'zoom.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await preview.waitFor({ state: 'hidden' })
  // A temporary failure can be retried without dropping the assistant's reply.
  rmSync(photo)
  await page.getByRole('button', { name: '返回', exact: true }).tap()
  await page.getByText(thread.title, { exact: true }).tap()
  const retry = page.locator('.picture-error button')
  await retry.waitFor()
  copyFileSync(sample, photo)
  const [retried] = await Promise.all([
    page.waitForResponse(res => res.url().includes('&retry=1')),
    retry.tap(),
  ])
  assert.equal(retried.status(), 200)
  await photoElement.waitFor()
  await page.waitForFunction(() => document.querySelector('.messages img')?.naturalWidth > 0)
  assert.deepEqual(errors, [])
  console.log('Phone screenshot reply passed · send, local link, deduplication, preview and external URL blocking')
} finally {
  await browser?.close()
  gateway.close()
  rmSync(root, { recursive: true, force: true })
}
