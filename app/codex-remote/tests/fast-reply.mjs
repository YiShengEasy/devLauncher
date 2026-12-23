// Exercise the built phone UI and real HTTP gateway with no model or user data.
// Use the same Playwright environment as mobile.mjs after building the UI.
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Gateway } from '../server/http.mjs'

const { chromium } = createRequire(import.meta.url)('playwright')
const dist = process.env.CODEX_REMOTE_TEST_DIST || fileURLToPath(new URL('../dist/', import.meta.url))
const project = { name: 'Test', cwd: '/fixture' }
const thread = {
  id: 'desktop', title: '排队测试', cwd: project.cwd, projectCwd: project.cwd,
  status: 'completed', updatedAt: Date.now(), control: 'queue',
}
const items = []
const sends = []
const bridge = new EventEmitter()
// Hide changes from the periodic catalog scan to test a true missed event.
bridge.catalog = () => ({ projects: [project], threads: [] })
bridge.state = () => ({
  host: 'Test', mode: 'local', readOnly: false, projects: [project], threads: [thread],
  requests: [], models: [],
})
bridge.history = () => ({ thread, items })
bridge.act = (device, action, body) => {
  assert.equal(action, 'send')
  assert.equal(body.threadId, thread.id)
  assert.equal(body.queue, true)
  sends.push(body.text)
  const queueId = 'queue-' + sends.length
  items.push({ id: queueId, kind: 'info', text: '排队中 · ' + body.text })
  return { threadId: thread.id, queued: true, queueId, userMessageId: 'user-' + sends.length }
}

const gateway = new Gateway(bridge, { origin: 'http://127.0.0.1', dist })
const pending = new Map()
let historyReads = 0, polls = 0, posts = 0
gateway.server.on('request', (req, res) => {
  const url = new URL(req.url, gateway.url)
  if (url.pathname === '/api/send') posts++
  if (url.pathname !== '/api/thread') return
  historyReads++
  if (!url.searchParams.get('after')) return
  pending.set(res, ++polls)
  res.once('close', () => pending.delete(res))
})

// Wait until the browser is already waiting for a change. Otherwise a
// one-off refresh on send could make a broken follow-up loop appear to pass.
async function nextPoll(previous) {
  const deadline = performance.now() + 3500
  while (performance.now() < deadline) {
    for (const [res, n] of pending) {
      if (n <= previous) continue
      await delay(60)
      if (pending.has(res)) return n
    }
    await delay(15)
  }
  assert.fail('No pending conditional history read after poll ' + previous)
}

let browser
try {
  gateway.server.listen(0, '127.0.0.1')
  await once(gateway.server, 'listening')
  gateway.url.port = String(gateway.server.address().port)
  browser = await chromium.launch({
    headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  })
  const page = await browser.newPage({ locale: "zh-CN",
    viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
  })
  page.setDefaultTimeout(4000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => new URL(route.request().url()).origin === gateway.url.origin
    ? route.continue() : route.abort())
  await page.addInitScript(() => {
    // Keep the real connection OPEN while withholding every SSE message.
    window.EventSource = class extends EventSource {
      constructor(...args) {
        super(...args)
        window.stream = this
        this.addEventListener('message', event => {
          event.stopImmediatePropagation()
          window.swallowed = (window.swallowed || 0) + 1
        })
      }
    }
  })
  await page.goto(gateway.issue(false).url)
  await page.waitForFunction(() => window.stream?.readyState === EventSource.OPEN)
  await page.getByText(thread.title, { exact: true }).click()

  for (const notify of [true, false]) {
    const number = notify ? 1 : 2
    const text = '提问' + number
    const reply = '桌面回复' + number
    const previous = polls
    await page.getByLabel('消息', { exact: true }).fill(text)
    await page.getByRole('button', { name: '排队发送', exact: true }).click()
    await page.locator('.queued-question').filter({ hasText: text }).waitFor()
    await page.getByText('已排队，等待电脑接手', { exact: true }).waitFor()
    let held = await nextPoll(previous)
    if (notify) {
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await delay(1600)
      assert.equal(polls, held, 'A hidden page kept starting history waits')
      await page.evaluate(() => {
        delete document.hidden
        document.dispatchEvent(new Event('visibilitychange'))
      })
      held = await nextPoll(held)
    }
    // The unchanged deadline must still lead to a new wait while queued.
    if (!notify) held = await nextPoll(held)
    const timeout = notify ? 1000 : 3000
    const advance = async (selector, expected) => {
      const start = performance.now()
      if (notify) bridge.emit('change')
      // Sample on animation frames to avoid adding Playwright's selector
      // polling backoff to the measured network-to-render interval.
      await page.waitForFunction(({ selector, expected }) =>
        [...document.querySelectorAll(selector)].some(el =>
          el.textContent.trim() === expected && el.getClientRects().length > 0),
      { selector, expected }, { timeout, polling: 'raf' })
      return Math.round(performance.now() - start)
    }
    items.pop()
    if (notify) {
      // A separate process can remove the queue row before its first item
      // or active status has reached the history index.
      bridge.emit('change')
      await page.locator('.queued-question').waitFor({ state: 'detached' })
      held = await nextPoll(held)
    }
    items.push({ id: 'item-' + number, kind: 'user', text, userMessageId: 'user-' + number })
    Object.assign(thread, { status: 'active', turnId: 'turn-' + number, updatedAt: Date.now() })
    const pickupMs = await advance('.messages > .question:not(.queued-question)', text)
    await page.locator('.reply-progress[data-phase=working]').waitFor()
    await nextPoll(held)
    items.push({ id: 'answer-' + number, kind: 'assistant', text: reply })
    Object.assign(thread, { status: 'completed', turnId: undefined, updatedAt: Date.now() })
    const replyMs = await advance('.markdown[data-message-id="answer-' + number + '"] > p', reply)
    assert.equal(await page.evaluate(() => window.stream.readyState === EventSource.OPEN), true)
    assert.equal(posts, number)
    console.log(notify ? 'Change delivered' : 'Change missed', { pickupMs, replyMs })
  }

  assert(await page.evaluate(() => window.swallowed > 0))
  await delay(500)
  const idleReads = historyReads
  await delay(2600)
  assert(historyReads - idleReads <= 1, 'Idle chat continued polling rapidly')
  assert.equal(pending.size, 0)

  // Four other views of this device hold the available wait slots. A fifth
  // view must keep its draft and receive replies even without SSE delivery.
  const draft = page.getByLabel('消息', { exact: true })
  await draft.fill('保留这条草稿')
  await page.evaluate(() => {
    window.limitWarnings = 0
    new MutationObserver(() => {
      if (document.body.innerText.includes('连接数已达上限')) window.limitWarnings++
    }).observe(document.body, { childList: true, subtree: true, characterData: true })
  })
  Object.assign(thread, { status: 'active', turnId: 'busy', updatedAt: Date.now() })
  const url = new URL('/api/thread?id=desktop', gateway.url)
  const snapshot = await (await page.request.get(url.href)).json()
  url.searchParams.set('after', snapshot.revision)
  const beforeOccupy = polls
  const occupied = Array.from({ length: 4 }, () => page.request.get(url.href))
  await nextPoll(beforeOccupy + 3)
  assert.equal(pending.size, 4)
  const limited = page.waitForResponse(r => r.url().includes('&after=') && r.status() === 429)
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
  await limited
  const atLimit = polls
  items.push({ id: 'busy-answer', kind: 'assistant', text: '更新成功' })
  await page.locator('.markdown[data-message-id="busy-answer"]').waitFor()
  assert.equal(await page.evaluate(() => window.limitWarnings), 0)
  assert.equal(await draft.inputValue(), '保留这条草稿')
  assert.equal(await page.getByRole('button', { name: '排队发送', exact: true }).isEnabled(), true)
  assert.equal(polls, atLimit, 'Immediately retried a saturated watch')
  for (const response of await Promise.all(occupied)) assert.equal(response.status(), 200)
  await page.waitForRequest(r => r.url().includes('&after='), { timeout: 18000 })
  console.log('PASS saturated watches fall back to snapshots and recover without warnings')
  assert.equal(posts, 2)
  assert.deepEqual(sends, ['提问1', '提问2'])
  assert.deepEqual(errors, [])
  console.log('PASS queued replies without SSE delivery, no duplicate sends or idle polling')
} finally {
  gateway.close()
  await browser?.close()
}
