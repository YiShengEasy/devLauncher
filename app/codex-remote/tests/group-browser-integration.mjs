// Optional Chromium pass inside TestScopedNodePortals. Static viewer, cookies,
// HTTP and WSS all use the same loopback TLS listener.
import assert from 'node:assert/strict'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { createRequire } from 'node:module'
import { WebSocketServer } from 'ws'

const { chromium } = createRequire(import.meta.url)('playwright')
const host = 'remote.example.invalid'
const origin = 'https://' + host

export async function browserHandoff(address, ca, from, to, approve) {
  assert.match(address, /^127\.0\.0\.1:\d+$/)
  // Keep the viewer's origin check intact without using external DNS or
  // inheriting system proxy settings. The only destination is the Go fixture.
  const fixture = createServer((_, res) => { res.writeHead(403); res.end() })
  fixture.on('connect', (req, local, head) => {
    if (req.url !== host + ':443') return local.destroy()
    const upstream = connect(Number(address.split(':')[1]), '127.0.0.1')
    local.on('error', () => upstream.destroy()).on('close', () => upstream.destroy())
    upstream.on('error', () => local.destroy()).on('close', () => local.destroy())
    upstream.once('connect', () => {
      local.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      local.pipe(upstream).pipe(local)
    })
  })
  fixture.listen(0,'127.0.0.1')
  await once(fixture,'listening')
  const desktop = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/ws' })
  let paired, browser
  try {
    await once(desktop, 'listening')
    const testKey = new X509Certificate(ca).publicKey.export({ format: 'der', type: 'spki' })
    browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      proxy: { server: 'http://127.0.0.1:' + fixture.address().port },
      args: ['--ignore-certificate-errors-spki-list=' + createHash('sha256').update(testKey).digest('base64')],
    })
    const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
    context.setDefaultTimeout(4500)
    context.on('requestfailed', req => console.log('Fixture request failed', req.failure()?.errorText))
    context.on('response', res => {
      if (res.status() >= 400) console.log('Fixture HTTP', res.status(), new URL(res.url()).pathname.split('/').pop())
    })
    async function open(purpose) {
      const ticket = await approve(from, to, purpose)
      const page = await context.newPage()
      await page.goto(origin + '/desktop/#route=' + [ticket.id, ticket.code, ticket.target, purpose].join('.'))
        .catch(() => { throw Error('Could not load local TLS viewer') })
      assert.equal(new URL(page.url()).hash, '')
      return { page, id: ticket.id }
    }
    const pair = await open('pair')
    const before = new Set(to.gateway.devices.keys())
    await pair.page.locator('#pin').waitFor().catch(async () => {
      throw Error('Browser pairing form unavailable: ' + await pair.page.locator('#notice').textContent())
    })
    await pair.page.locator('#pin').fill(to.gateway.issue(false).code)
    await pair.page.locator('#connect').click()
    await pair.page.locator('#notice').filter({ hasText: 'Paired.' }).waitFor()
    paired = [...to.gateway.devices].find(([key]) => !before.has(key))?.[1]
    assert.ok(paired)
    const jpeg = await pair.page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 64
      canvas.height = 48
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#2378da'
      ctx.fillRect(0, 0, 64, 48)
      return canvas.toDataURL('image/jpeg').split(',')[1]
    })
    await pair.page.close()
    await from.routes.run({ operation: 'routeClose', id: pair.id })
    const frame = Buffer.concat([Buffer.from([0,64,0,48,0,0,0,0]), Buffer.from(jpeg, 'base64')])
    const token = randomBytes(24).toString('base64url'), instance = randomBytes(24).toString('base64url')
    desktop.on('headers', headers => headers.push('X-DevLauncher-Desktop: ' + instance))
    desktop.on('connection', socket => socket.once('message', raw => {
      assert.ok(JSON.parse(raw).token === token)
      socket.send(JSON.stringify({ type: 'hello', mac: true, screen_w: 64, screen_h: 48 }))
      socket.send(frame)
      socket.on('message', data => {
        const msg = JSON.parse(data)
        if (msg.type === 'display' && msg.enabled) socket.send(frame)
      })
    }))
    to.gateway.setDesktop({ id: paired.id, enabled: true, port: desktop.address().port, token, instance })
    for (let i = 0; i < 2; i++) {
      const { page, id } = await open('desktop')
      await page.waitForFunction(() => {
        const screen = document.querySelector('#screen')
        return screen.width === 64 && screen.getContext('2d').getImageData(3,3,1,1).data[2] > 180
      }).catch(async () => {
        throw Error('No test frame. Native connections ' + desktop.clients.size +
          ', viewer state ' + await page.locator('#notice').textContent())
      })
      assert.ok(to.gateway.desktop.connected(paired))
      const closed = once([...desktop.clients][0], 'close', { signal: AbortSignal.timeout(4000) })
      await to.routes.run({ operation: 'routeClose', id })
      await closed
      assert.equal(to.gateway.desktop.connected(paired), false)
      await page.close()
    }
    console.log('Chromium: one pairing, two scoped WSS frames and target-side session termination passed')
  } finally {
    if (paired) to.gateway.revoke(paired.id)
    for (const socket of desktop.clients) socket.terminate()
    desktop.close()
    fixture.close()
    await browser?.close()
  }
}
