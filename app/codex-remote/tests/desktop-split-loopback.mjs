// Explicit local integration test. Requires Chromium, Playwright and the native
// WebRTC component. No STUN, TURN, paired devices or real desktop access.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { DesktopAccess } from '../server/desktop.mjs'
import { LanPeers } from '../server/lan-peer.mjs'

const { chromium } = createRequire(import.meta.url)('playwright')
const origin = 'https://fixture.invalid'
const access = new DesktopAccess(new URL(origin), () => {})
const pool = new LanPeers()
const device = { readOnly: false, projects: [], createdAt: Date.now() }
const token = 't'.repeat(32), instance = 'i'.repeat(32)
const host = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/ws' })
let browser, connections = 0
try {
  host.on('headers', headers => headers.push('X-DevLauncher-Desktop: ' + instance))
  host.on('connection', ws => {
    const sequence = ++connections
    ws.once('message', data => {
      assert.equal(JSON.parse(data).token, token)
      ws.send(JSON.stringify({ type: 'hello', sequence }))
      ws.on('message', data => {
        const message = JSON.parse(data)
        assert.equal(message.type, 'ping')
        // Span several media send windows and cross the low-water mark.
        ws.send(Buffer.alloc(217635, message.id))
        ws.send(JSON.stringify({ type: 'pong', id: message.id, sequence }))
      })
    })
  })
  await once(host, 'listening')
  access.set(device, true, host.address().port, token, instance)
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
  const page = await browser.newPage()
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' })
    if (url.pathname === '/lan.js') return route.fulfill({ path: fileURLToPath(new URL('../public/desktop/lan.js', import.meta.url)) })
    if (url.pathname !== '/api/direct') return route.abort()
    const offer = request.postDataJSON()
    if (offer.diagnostic) return route.fulfill({status:204})
    assert.equal(offer.purpose, 'desktop')
    assert.equal(offer.split, true)
    const answer = await pool.answer(device, offer, access.handler(device))
    assert.match(answer.sdp, / typ host/)
    assert.doesNotMatch(answer.sdp, /127\.0\.0\.1/)
    return route.fulfill({ json: answer })
  })
  await page.goto(origin)
  const result = await page.evaluate(async token => {
    const { openLan } = await import('/lan.js')
    const signal = AbortSignal.timeout(12000)
    const expired = new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(Error('Local desktop smoke test timed out')))
    })
    async function login(link) {
      if (!link.split) throw Error('Missing frame channel')
      const hello = new Promise(resolve => {
        link.onmessage = ({ data }) => resolve(JSON.parse(data).sequence)
      })
      link.send(JSON.stringify({ token }))
      return hello
    }
    async function check(link, sequence, id) {
      let frame = false, pong = false
      const received = new Promise(resolve => {
        link.onmessage = ({ data }) => {
          if (typeof data === 'string') {
            const msg = JSON.parse(data)
            pong = msg.type === 'pong' && msg.id === id && msg.sequence === sequence
          } else frame = data.byteLength === 217635 && new Uint8Array(data).every(x => x === id)
          if (frame && pong) resolve()
        }
      })
      link.send(JSON.stringify({ type: 'ping', id }))
      return received
    }
    async function exercise() {
      const first = await openLan('fixture', signal)
      const before = await login(first)
      await check(first, before, 1)
      const canceled = await openLan('fixture', signal, false, false, true)
      if (!Number.isFinite(await canceled.measure())) throw Error("warm latency unavailable")
      canceled.close()
      await check(first, before, 2)
      const next = await openLan('fixture', signal, false, false, true)
      if (!Number.isFinite(await next.measure())) throw Error("pre-login latency unavailable")
      await check(first, before, 3)
      const closed = new Promise(resolve => { first.onclose = resolve })
      const after = await login(next)
      const [, latency] = await Promise.all([check(next, after, 4), next.measure()])
      if (!Number.isFinite(latency)) throw Error("active latency unavailable")
      await closed
      next.close()
      return [before, after]
    }
    return Promise.race([expired, exercise()])
  }, token)
  assert.deepEqual(result, [1, 2])
  assert.equal(connections, 2)
  console.log('PASS Chromium + native WebRTC split frame/control, canceled probe and verified handoff')
} finally {
  pool.close()
  access.close()
  for (const client of host.clients) client.terminate()
  host.close()
  await browser?.close()
}
