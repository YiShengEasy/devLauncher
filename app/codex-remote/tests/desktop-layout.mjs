// Offline embedded viewer. DL_LAYOUT_DIR optionally captures the simulated screen and controls.
import { monitorImage } from './monitor-image.mjs'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const { chromium } = createRequire(import.meta.url)('playwright')
const viewer = new URL('../../src/builtins/remotedesk/viewer/', import.meta.url)
const output = process.env.DL_LAYOUT_DIR
if (output) await mkdir(output, { recursive: true })

async function sendDesktop(jpeg) {
  const pixels = Uint8Array.from(atob(jpeg), v => v.charCodeAt(0))
  const frame = new Uint8Array(8 + pixels.length)
  const header = new DataView(frame.buffer)
  header.setUint16(0, 1440)
  header.setUint16(2, 900)
  frame.set(pixels, 8)
  window.sendFrame(frame.buffer)
}

function mockSocket() {
  window.keys = []
  Object.defineProperty(navigator, 'clipboard', { value: { readText: async () => '草稿' } })
  window.WebSocket = class {
    static OPEN = 1
    readyState = 1
    close() { this.readyState = 3 }
    send(raw) {
      const msg = JSON.parse(raw)
      if (msg.type === 'keydown' || msg.type === 'keyup') window.keys.push([msg.type, msg.key])
      if (msg.type === 'ping') setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: 'pong', id: msg.id }) }), 12)
      if (msg.type === 'apps') {
        this.onmessage({data: JSON.stringify({type:'apps',ok:true,items:[{id:'test-app',name:'Finder'},{id:'test-2',name:'Notes'}]})})
      }
      if (msg.type === 'openApp') {
        window.lastApp = msg.id
        this.onmessage({data:JSON.stringify({type:'openApp',id:msg.id,ok:true})})
      }
      if (!msg.token) return
      this.onmessage({ data: JSON.stringify({ type: 'hello', mac: true, screen_w: 1440, screen_h: 900,
        apps:true, video: true, videoOptions: true }) })
      window.sendFrame = data => this.onmessage({ data })
    }
  }
}

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
async function scenario(name, width, height, theme, locale, mobile = true) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: mobile, isMobile: mobile,
    locale, serviceWorkers: 'block', reducedMotion: 'reduce' })
  page.setDefaultTimeout(4000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(mockSocket)
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url())
    if (origin !== 'https://fixture.invalid') return route.abort()
    if (pathname === '/') return route.fulfill({ contentType: 'text/html',
      body: '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style><iframe src="/desktop/?embedded=1"></iframe>' })
    if (pathname === '/api/desktop') return route.fulfill({ json: { token: 'x'.repeat(32) } })
    if (/^\/desktop\/[\w.-]*$/.test(pathname)) {
      const asset = pathname.slice(9) || 'index.html'
      return route.fulfill({ path: fileURLToPath(asset === 'lan.js'
        ? new URL('../public/desktop/lan.js', import.meta.url) : new URL(asset, viewer)) })
    }
    return route.abort()
  })
  await page.goto('https://fixture.invalid/')
  await page.evaluate(theme => {
    const target = document.querySelector('iframe').contentWindow
    window.addEventListener('message', event => {
      if (event.source === target && event.data?.type === 'desktop.devices') window.devicesRequested = true
    })
    target.postMessage({ type: 'desktop.visible', visible: true, theme, devicesMenu: true }, location.origin)
    target.postMessage({ type: 'desktop.open', identity: 'fixture' }, location.origin)
  }, theme)
  const frame = page.frames()[1]
  const el = selector => frame.locator(selector)
  const shot = async suffix => {
    if (output) await page.screenshot({ path: join(output, name + suffix + '.png') })
  }
  await frame.waitForFunction(() => !!window.sendFrame)
  const loadingStage = await el('#stage').boundingBox()
  await frame.evaluate(sendDesktop, await page.evaluate(monitorImage, { width: 1440, height: 900 }))
  await el('#loading').waitFor({ state: 'hidden' })
  await frame.waitForFunction(() => document.querySelector('#screen').width === 1440)
  await frame.waitForFunction(() => document.querySelector('#stat-rtt').textContent.includes('ms'))
  assert.deepEqual(await el('#stage').boundingBox(), loadingStage, 'First frame must not shift the controls')
  await shot('')
  const clipped = await frame.evaluate(() => {
    const controls = document.querySelectorAll('header button, nav button, .pad-buttons button')
    return Array.from(controls).filter(button => {
      const r = button.getBoundingClientRect()
      if (!r.width || !r.height) return false
      return r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1 ||
        !button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    }).map(button => button.id || button.textContent)
  })
  assert.deepEqual(clipped, [], name + ' has clipped or covered controls: ' + clipped)
  if (mobile) {
    await el('#pins button').nth(2).tap()
    assert.deepEqual(await frame.evaluate(()=>window.keys.splice(0)), [['keydown','Meta'],['keydown','c'],['keyup','c'],['keyup','Meta']])
    await el('#customize').tap()
    await el('#key-list > div').first().locator('button').last().tap()
    await el('#edit-keys dialog button').first().tap()
    await el('#edit-keys dialog .primary').tap()
    assert.equal(await el('#pins button').first().textContent(),'⌘Esc')
    await el('#restore-keys').tap()
    await el('#edit-keys form button').tap()
  }
  await el('#apps').click()
  await el('#app-search').fill('find')
  await el('#app-list button').first().click()
  await el('#launcher').waitFor({state:'hidden'})
  assert.equal(await frame.evaluate(()=>window.lastApp),'test-app')
  await el('#devices').click()
  await page.waitForFunction(() => window.devicesRequested)
  if (mobile) {
    const splitter = el('#splitter')
    const axis = width > height ? 'vertical' : 'horizontal'
    await splitter.waitFor()
    assert.equal(await splitter.getAttribute('aria-orientation'), axis)
    const share = () => splitter.getAttribute('aria-valuenow')
    const initial = await share()
    const box = await splitter.boundingBox()
    const x = box.x + box.width / 2, y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(width > height ? x - 40 : x, width > height ? y : y + 40, { steps: 4 })
    await page.mouse.up()
    assert.notEqual(await share(), initial, name + ' splitter drag')
    await splitter.press('Home')
    assert.equal(await share(), initial, name + ' splitter reset')
  }
  await el('#keyboard').click()
  await el('#text').waitFor()
  assert.equal(await el('#keyboard').getAttribute('aria-pressed'), 'true')
  await el('#phone-paste').click()
  assert.equal(await el('#text').inputValue(), '草稿')
  await el('#text').fill('DevLauncher')
  await shot('-keys')
  await el('#pc').click()
  await shot('-pc')
  await el('#pc-board button').first().click()
  assert.deepEqual(await frame.evaluate(()=>window.keys.splice(0)),[['keydown','F1'],['keyup','F1']])
  await el('#ime').click()
  assert.equal(await el('#text').inputValue(),'DevLauncher')
  const wide = mobile && width > height
  if (wide) await el('#more-keys').tap()
  const press = async selector => mobile ? el(selector).tap() : el(selector).click()
  const takeKeys = () => frame.evaluate(() => window.keys.splice(0))
  const stroke = key => [['keydown', key], ['keyup', key]]
  const del = '[data-key="Delete"]', back = '[data-key="Backspace"]'
  const keyStyle = selector => el(selector).evaluate(button => {
    const css = getComputedStyle(button)
    return [button.childElementCount, css.font, css.color, css.backgroundColor, css.borderRadius,
      css.height, css.minWidth, css.padding, css.flexDirection]
  })
  const enterStyle = await keyStyle('[data-key="Enter"]')
  for (const key of [back, del]) assert.deepEqual(await keyStyle(key), enterStyle, name + ' shortcut style')
  assert.ok(await el('#shortcut-strip').evaluate(strip => {
    const edge = strip.getBoundingClientRect().right
    return [...strip.children].every(key => {
      const { left, right } = key.getBoundingClientRect()
      return (right <= edge + 1 || left >= edge - 1) && key.scrollWidth <= key.clientWidth
    })
  }), name + ' shortcut label clipped')
  const positions = () => Promise.all([el(del).boundingBox(), el(back).boundingBox()])
  const pinned = await positions()
  for (const rect of pinned) assert.ok(rect.x >= 0 && rect.x + rect.width <= width && rect.y + rect.height <= height, JSON.stringify(rect))
  await el('#shortcut-strip').evaluate(node => { node.scrollLeft = node.scrollWidth })
  assert.deepEqual(await positions(), pinned)
  await press(back)
  await press(del)
  assert.deepEqual(await takeKeys(), [...stroke('Backspace'), ...stroke('Delete')])
  assert.equal(await el('#text').inputValue(), 'DevLauncher')
  await press('[data-mod="Meta"]')
  await press(back)
  assert.deepEqual(await takeKeys(), [['keydown', 'Meta'], ...stroke('Backspace'), ['keyup', 'Meta']])
  await el('#text').fill('')
  await press('#live')
  await el('#text').evaluate(input => {
    for (const inputType of ['deleteContentBackward', 'deleteContentForward']) {
      input.dispatchEvent(new InputEvent('beforeinput', { inputType, cancelable: true }))
    }
  })
  assert.deepEqual(await takeKeys(), [...stroke('Backspace'), ...stroke('Delete')])
  await press('#live')
  await el('#typing button.primary').click({ trial: true })
  await el(wide ? '#close-keys' : '#keyboard').click()
  await el('#panel').waitFor({ state: 'hidden' })
  if (mobile) await el('#splitter').waitFor()
  const stageHeight = async () => (await el('#stage').boundingBox()).height
  const beforeZoom = await stageHeight()
  await el('#scale').click()
  if (height > width && mobile) assert.ok(await stageHeight() > beforeZoom)
  await el('#scale').click()
  assert.ok(Math.abs((await stageHeight()) - beforeZoom) < 1)
  await el('#full').click()
  await el('#tools-toggle').click()
  await el('#floating-actions').waitFor()
  await shot('-full')
  await el('[data-control="scale"]').click()
  await el('#floating-actions').waitFor({ state: 'hidden' })
  if (wide) {
    const before = await el('#screen').boundingBox()
    await el('#quick-type').tap()
    await el('#text').fill('横屏输入')
    await page.setViewportSize({width,height:166})
    await frame.waitForFunction(()=>innerHeight===166 && document.querySelector('#stage').clientHeight>=100)
    const during = await el('#screen').boundingBox()
    assert.ok(Math.abs(during.width - before.width)<2, 'keep zoom under IME')
    assert.ok((await el('#text').boundingBox()).width>150)
    await el('#typing button.primary').click({trial:true})
    await shot('-zoom-ime')
    await el('#close-keys').tap()
    await page.setViewportSize({width,height})
    await frame.waitForFunction(h=>innerHeight===h,height)
    await frame.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))
    const after = await el('#screen').boundingBox()
    for (const k of ['width','height','x','y']) assert.ok(Math.abs(after[k]-before[k])<2, 'restore '+k)
  }
  await el('#tools-toggle').click()
  await el('[data-control="keyboard"]').click()
  await el('#text').waitFor()
  if (wide) {
    assert.equal(await el('#text').inputValue(),'横屏输入')
    await el('#more-keys').tap()
  }
  await press(del)
  assert.deepEqual(await takeKeys(), stroke('Delete'))
  if (wide) await el('#close-keys').tap()
  else {
    await el('#tools-toggle').click()
    await el('[data-control="keyboard"]').click()
  }
  await el('#panel').waitFor({ state: 'hidden' })
  await el('#restore').click()
  await el('#float-tools').waitFor({ state: 'hidden' })
  await el('#keyboard').waitFor()
  assert.deepEqual(errors, [])
  await page.close()
  console.log('PASS', name)
}

try {
  await scenario('portrait', 390, 724, 'silver', 'zh-CN')
  await scenario('landscape', 844, 340, 'dark', 'en-US')
  await scenario('desktop', 1280, 760, 'light', 'zh-CN', false)
  await scenario('compact', 320, 500, 'light', 'en-US')
} finally { await browser.close() }
