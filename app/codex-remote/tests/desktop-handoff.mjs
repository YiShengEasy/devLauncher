// Offline browser contract. Intercept every URL, including the application shell.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const { chromium } = createRequire(import.meta.url)('playwright')
const viewer = new URL('../../src/builtins/remotedesk/viewer/', import.meta.url)
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
const id = 'a'.repeat(22), code = 'b'.repeat(43), target = 'c'.repeat(22)
const origin = 'https://remote.example.org'
const base = '/s/' + id
const token = 'd'.repeat(32)
const identity = 'test-browser'
const wsUrl = 'wss://remote.example.org' + base + '/desktop/ws'

async function scenario(name, purpose = 'desktop', locale = 'en-US') {
  const page = await browser.newPage({ locale, viewport: { width: 360, height: 640 }, serviceWorkers: 'block' })
  await page.addInitScript(origin => { window.devLauncherServer = {origin, publicIP:"203.0.113.7", turnHost:"turn.example.org"}; }, origin);
  const requests = [], errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(5000)
  await page.addInitScript(() => {
    // Neither a stored legacy token nor a direct-path hint can override the route.
    sessionStorage.setItem('devlauncher.desktop.once', 'z'.repeat(32))
    sessionStorage.setItem('token', 'legacy')
    sessionStorage.setItem('devlauncher.desktop.direct', '{"identity":"wrong","warmWss":true}')
    window.sockets = []
    window.logins = []
    window.RTCPeerConnection = class { constructor() { throw Error('Unexpected RTC') } }
    window.WebSocket = class {
      static OPEN = 1
      readyState = 1
      constructor(url) {
        this.url = url
        window.sockets.push(this)
      }
      close() { this.readyState = 3 }
      send(raw) {
        const msg = JSON.parse(raw)
        if (!msg.token) return
        window.logins.push(msg)
        this.onmessage({ data: JSON.stringify({ type:'hello', mac:true, screen_w:1280, screen_h:720 }) })
      }
    }
  })
  await page.route('**/*', async route => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname
    if (path.startsWith('/desktop/') && /^[\w.-]*$/.test(path.slice(9))) {
      return route.fulfill({ path: fileURLToPath(new URL(path.slice(9) || 'index.html', viewer)) })
    }
    requests.push([req.method(), path, req.postDataJSON(), req.headers()['x-codex-identity']])
    if (url.origin !== origin || url.search) return route.abort()
    if (path === '/v2/handoff') {
      const result = { base, target, purpose, expiresAt: Date.now() + 60000 }
      if (name === 'ok') result.expiresAt = Date.now() + 899000
      if (name === 'overlong') result.expiresAt = Date.now() + 960000
      if (name === 'wrong-device') result.target = 'x'.repeat(22)
      if (name === 'wrong-base') result.base = '/s/' + 'y'.repeat(22)
      if (name === 'wrong-purpose') result.purpose = 'pair'
      if (name === 'expired') result.expiresAt = Date.now() - 100
      if (name === 'timeout') result.expiresAt = Date.now() + 900
      if (name === 'replay') return route.fulfill({ status: 403 })
      return route.fulfill({ json: result })
    }
    if (path === base + '/api/desktop') {
      if (name === 'unpaired') return route.fulfill({ status: 401 })
      if (req.method() === 'GET') return route.fulfill({ json: { identity, desktop: name !== 'unapproved' } })
      if (name === 'busy') return route.fulfill({ status: 409 })
      return route.fulfill({ json: { token, chunks: true, direct: true, p2pAvailable: true, turnAvailable: true } })
    }
    if (path === base + '/api/pair') {
      if (requests.length === 2) return route.fulfill({ status: 403 })
      return route.fulfill({ json: { ok: true, identity } })
    }
    return route.abort()
  })
  const site = name === 'wrong-site' ? 'https://fixture.invalid' : origin
  const fragment = name === 'malformed' ? '#route=oops' : '#route=' + [id, code, target, purpose].join('.')
  const url = site + '/desktop/' + fragment
  if (name === 'embedded') {
    await page.route(site + '/', r => r.fulfill({ contentType: 'text/html', body: '<iframe src="' + url + '"></iframe>' }))
    await page.goto(site + '/')
  } else await page.goto(url)
  const view = name === 'embedded' ? page.frames()[1] : page.mainFrame()
  const notice = view.locator('#notice')
  const login = ['ok', 'timeout'].includes(name)
  const waitMessage = pattern => notice.filter({ hasText: pattern }).waitFor()
  if (login) {
    await view.locator('#desk').waitFor()
    assert.deepEqual(requests.slice(1), [
      ['GET', base + '/api/desktop', null, undefined],
      ['POST', base + '/api/desktop', { chunks: true, direct: false }, identity],
    ])
    assert.equal(await view.evaluate(() => window.logins[0].token), token)
    if (name === 'timeout') {
      await waitMessage(/expired/)
      assert.equal(await view.evaluate(() => window.sockets[0].readyState), 3)
    } else {
      await view.evaluate(() => { window.sockets[0].onclose() })
      await view.waitForFunction(() => window.logins.length === 2)
      await view.evaluate(() => {
        window.dispatchEvent(new Event('pagehide'))
        window.dispatchEvent(new Event('pageshow'))
      })
      await view.waitForFunction(() => window.logins.length === 3)
      assert.deepEqual(await view.evaluate(() => window.sockets.map(s => s.url)), [wsUrl,wsUrl,wsUrl])
      // Changing the fragment in the same tab must never leave the previous
      // desktop visible. The invalid second target is rejected on exchange.
      await view.evaluate(() => { location.hash = 'route=invalid' })
      await waitMessage(/expired/)
      assert.equal(await view.locator('#desk').isHidden(), true)
      await page.reload()
      await waitMessage(/expired/)
    }
    assert.equal(requests.length, 3)
  } else if (purpose === 'pair') {
    const pin = view.locator('#pin')
    await pin.fill('abcd-efgh-ijkl')
    await view.locator('#connect').click()
    await waitMessage(/核对电脑配对码/)
    await pin.fill('123456789ABC')
    await pin.press('Enter')
    await waitMessage(/配对成功/)
    assert.deepEqual(requests.slice(1), [
      ['POST', base + '/api/pair', { code:'ABCDEFGHIJKL' }, undefined],
      ['POST', base + '/api/pair', { code:'123456789ABC' }, undefined],
    ])
  } else {
    await waitMessage(({ unpaired: /Select Pair/, unapproved: /Allow this computer/, busy: /Another device/ })[name] ?? /expired/)
    const counts = { 'wrong-site': 0, malformed: 0, embedded: 0, unpaired: 2, unapproved: 2, busy: 3 }
    assert.equal(requests.length, counts[name] ?? 1)
  }
  if (requests.length) assert.deepEqual(requests[0], ['POST', '/v2/handoff', { id, code }, undefined])
  assert.equal(await view.evaluate(() => location.hash), '')
  assert.equal(await view.evaluate(() => sessionStorage.getItem('devlauncher.desktop.once')), 'z'.repeat(32))
  if (!login) assert.equal(await view.evaluate(() => window.sockets.length), 0)
  assert.deepEqual(errors, [])
  await page.close()
  console.log('PASS', name)
}

try {
  for (const name of ['ok','unpaired','unapproved','busy','malformed','wrong-site','embedded',
    'wrong-device','wrong-base','wrong-purpose','expired','overlong','replay','timeout']) await scenario(name)
  await scenario('pair', 'pair', 'zh-CN')
} finally { await browser.close() }
