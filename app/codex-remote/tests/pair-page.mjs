// Exercise expiry and in-place file replacement with synthetic codes only.
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { writePairPage } from '../pair-page.mjs'
const { chromium } = createRequire(import.meta.url)('playwright')
const dir = mkdtempSync(join(tmpdir(), 'codex-remote-pair-'))
const file = join(dir, 'phone.html')
const pair = (code, ttl) => writePairPage(file, {
  code, url: 'https://remote.invalid/#pair=' + code, readOnly: true, expiresAt: Date.now() + ttl,
})
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
try {
  const tab = await browser.newPage({ locale: "zh-CN", viewport: { width: 420, height: 700 } })
  tab.setDefaultTimeout(8500)
  const requests = []
  tab.on('request', r => { if (!r.url().startsWith('file:')) requests.push(r.url()) })
  pair('AAAA2222BBBB', 1500)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  await tab.goto(pathToFileURL(file).href)
  await tab.getByText('AAAA 2222 BBBB').waitFor()
  assert(await tab.locator('time').textContent())
  assert.equal(await tab.locator('svg').count(), 1)
  pair('CCCC3333DDDD', 604800000)
  await tab.getByText('CCCC 3333 DDDD').waitFor()
  assert.match(await tab.locator('time').innerText(), /^[67] 天 /)
  assert.equal(await tab.locator('svg').count(), 1)
  assert.equal(await tab.evaluate(() => document.body.scrollWidth > innerWidth), false)
  await tab.getByRole('button', { name: 'English' }).click()
  await tab.getByText('Scan with your phone').waitFor()
  await tab.getByText(/every seven days/).waitFor()
  await tab.setViewportSize({ width: 320, height: 640 })
  assert.equal(await tab.evaluate(() => document.body.scrollWidth > innerWidth), false)
  writePairPage(file, null)
  await tab.reload()
  assert.equal(await tab.locator('svg,code').count(), 0)
  assert.equal(requests.length, 0)
  console.log('PASS private file, countdown, automatic rotation, disabled page, zero external requests')
} finally {
  await browser.close()
  rmSync(dir, { recursive: true, force: true })
}
