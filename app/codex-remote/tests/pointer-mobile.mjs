// Isolate the input surface. No remote desktop, pairing, or application session.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const { chromium } = createRequire(import.meta.url)('playwright')
const viewer = new URL('../../src/builtins/remotedesk/viewer/', import.meta.url)
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url())
    if (origin !== 'https://fixture.invalid') return route.abort()
    if (pathname === '/viewer.js') return route.fulfill({ contentType: 'application/javascript', body: `
      import { controls } from './controls.js'
      const el = id => document.getElementById(id)
      el('loading').hidden = el('gate').hidden = true
      el('desk').hidden = false
      el('screen').width = 1440
      el('screen').height = 900
      window.events = []
      const input = controls(message => events.push(message), (_, en) => en, () => {})
      input.prepare(1.6)
      input.start(true)
      window.started = true
    ` })
    if (pathname === '/tools.js') return route.fulfill({ contentType: 'application/javascript',
      body: 'export function setupTools(){return {start(){},pause(){}}}' })
    if (pathname === '/tools.css') return route.fulfill({ contentType: 'text/css', body: '' })
    if (!/^\/[\w.-]*$/.test(pathname)) return route.abort()
    return route.fulfill({ path: fileURLToPath(new URL(pathname.slice(1) || 'index.html', viewer)) })
  })
  await page.goto('https://fixture.invalid/')
  await page.waitForFunction(() => window.started, undefined, { timeout: 4000 })
  const touch = await page.context().newCDPSession(page)
  const dispatch = (type, ...coords) => touch.send('Input.dispatchTouchEvent', {
    type, touchPoints: coords.map(([x,y], id) => ({ x,y,id }))
  })
  const rect = await page.locator('#screen').boundingBox()
  const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2
  const button = id => page.evaluate(id => document.getElementById(id).click(), id)
  const events = () => page.evaluate(() => events.splice(0).filter(e => e.type !== 'release'))
  const tap = () => page.touchscreen.tap(x - 85, y - 20)
  await button('touch-mode')
  await tap()
  const click = await events()
  assert.deepEqual(click.map(e => e.type), ['mousedown','mouseup'])
  assert.ok(click.every(e => Math.abs(e.x - .5) < .001 && Math.abs(e.y - .5) < .001))
  await dispatch('touchStart', [x,y])
  await dispatch('touchMove', [x + 50,y])
  await dispatch('touchEnd')
  await page.waitForFunction(() => events.some(e => e.type === 'mousemove'), undefined, { timeout: 2000 })
  const move = await events()
  assert.ok(move.every(e => e.type === 'mousemove' && e.x > .5))
  await tap()
  assert.equal((await events())[0].x, move.at(-1).x)
  await dispatch('touchStart', [x-40,y],[x+40,y])
  await dispatch('touchMove', [x-40,y+45],[x+40,y+45])
  await dispatch('touchEnd')
  assert.deepEqual((await events()).map(e => e.type), ['wheel'])
  await button('drag')
  await dispatch('touchStart', [x,y])
  await dispatch('touchMove', [x+33,y])
  await dispatch('touchEnd')
  const drag = await events()
  assert.equal(drag[0].type, 'mousedown')
  assert.equal(drag.at(-1).type, 'mouseup')
  assert.ok(drag[0].x < drag.at(-1).x)
  await button('touch-mode')
  await tap()
  assert.ok((await events())[0].x < .4)
  assert.deepEqual(errors, [])
  console.log('Mobile pointer tap, relative move, scroll, drag and direct touch passed')
} finally {
  await browser.close()
}
