import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unpackAcceleration } from '../server/acceleration.mjs'

const arch = process.arch
const root = fileURLToPath(new URL('../', import.meta.url))
const native = join(root, '../node_modules/@roamhq/wrtc-darwin-' + arch, 'wrtc.node')

test('rejects untrusted bytes before extracting or loading an addon', () => {
  assert.throws(() => unpackAcceleration(Buffer.from('not a package')), /校验失败/)
})

test('macOS optional addon stays outside the runtime and can be reused offline', {
  skip: process.platform !== 'darwin' || !existsSync(native),
}, t => {
  const home = mkdtempSync(join(tmpdir(), 'offline-rtc-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, 'Library/Application Support/DevLauncher/codex-remote')
  const legacy = join(dir, 'agent/node_modules/@roamhq/wrtc-darwin-' + arch, 'wrtc.node')
  const addon = join(dir, 'components/wrtc-darwin-' + arch + '-0.10.0/wrtc.node')
  const env = { HOME: home, PATH: '/usr/bin:/bin' }
  const opts = { env, cwd: home, encoding: 'utf8', timeout: 8000 }
  const script = join(home, 'server/acceleration.mjs')
  mkdirSync(join(home, 'server'))
  copyFileSync(join(root, 'server/acceleration.mjs'), script)
  copyFileSync(join(root, 'runtime/wrtc.cjs'), join(home, 'wrtc.cjs'))
  const run = action => JSON.parse(execFileSync(process.execPath, [script, action], opts))
  assert.deepEqual(run('status'), { installed: false, legacy: false, arch })
  assert.equal(existsSync(dir), false)
  mkdirSync(join(legacy, '..'), { recursive: true })
  copyFileSync(native, legacy)
  assert.deepEqual(run('status'), { installed: false, legacy: true, arch })
  assert.equal(existsSync(addon), false)
  assert.deepEqual(run('install'), { installed: true, legacy: false, arch })
  assert.deepEqual(readFileSync(addon), readFileSync(native))
  assert.ok(existsSync(legacy))
  const bytes = readFileSync(addon)
  bytes[0] ^= 1
  writeFileSync(addon, bytes)
  assert.equal(run('status').installed, false)
  assert.equal(run('install').installed, true)
})
