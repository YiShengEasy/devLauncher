import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib'
import { createConnection, createServer } from 'node:net'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { agentPlist, prepareRuntime, validatePreset } from '../service.mjs'
import { presetOrigin } from '../local-control.mjs'
import { foregroundRtc, installRtc } from '../server/rtc-runtime.mjs'
import { fileURLToPath } from 'node:url'

test('the production pairing module renders the same offline page without React packages', async () => {
  const original = await import('../pair-page.mjs')
  const packed = await import('../runtime/pair-page.mjs')
  const normalize = html => html.replace(/nonce-[^']+/g, 'nonce-fixed').replace(/nonce="[^"]+"/g, 'nonce="fixed"')
  for (const pair of [null, ...[true, false].map(readOnly => ({
    code: 'AAAA2222BBBB', url: 'https://remote.invalid/#pair=AAAA2222BBBB',
    expiresAt: Date.now() + 60000, readOnly,
  }))]) {
    const html = packed.renderPairPage(pair)
    assert.equal(html.includes('<svg'), !!pair)
    assert.equal(normalize(html), normalize(original.renderPairPage(pair)))
  }
})

test('login job is user-scoped, supervised and contains no credentials', () => {
  const xml = agentPlist()
  assert.match(xml, /<key>KeepAlive<\/key><true\/>/)
  assert.match(xml, /<key>RunAtLoad<\/key><true\/>/)
  assert.match(xml, /<key>ThrottleInterval<\/key><integer>15<\/integer>/)
  assert.match(xml, /codex-remote\/agent\/console\.mjs/)
  assert.doesNotMatch(xml, /token|password|#pair|Documents\/|frpc\.ini/i)
  if (process.platform === 'darwin') {
    assert.equal(spawnSync('/usr/bin/plutil', ['-lint', '-'], { input: xml }).status, 0)
  }
})

test('the local origin must be private and contain only a dedicated HTTPS origin', {
  skip: process.platform === 'win32',
}, t => {
  const folder = mkdtempSync(join(tmpdir(), 'remote-origin-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const file = join(folder, 'origin.txt')
  const value = 'https://codex-remote.frp.example.test'
  assert.equal(presetOrigin(file), '')
  writeFileSync(file, value + '\n', { mode: 0o600 })
  assert.equal(presetOrigin(file), value)
  for (const invalid of [value + '/path', value + '#pair=invalid', 'http://codex-remote.frp.example.test', 'https://unrelated.test']) {
    writeFileSync(file, invalid)
    assert.equal(presetOrigin(file), '')
  }
})

test('only the dedicated loopback tunnel may start on login', () => {
  const sample = '[common]\nserver_addr=frp.example.test\ntls_enable=true\n[codex-remote]\ntype=http\nlocal_ip=127.0.0.1\nlocal_port=47831\nsubdomain=codex-remote'
  const endpoint = 'https://codex-remote.frp.example.test'
  assert(validatePreset(sample, endpoint))
  assert.equal(validatePreset(sample, ''), false)
  assert.equal(validatePreset(sample, 'https://codex-remote.other.test'), false)
  for (const altered of [sample + '\n[unrelated]', sample + '\nincludes=a', sample + '\nlocal_port=8080',
    sample.replace('127.0.0.1', '0.0.0.0'), sample.replace('true', 'false'), sample.replace('47831', '9999')]) {
    assert.equal(validatePreset(altered, endpoint), false)
  }
})

test('macOS RTC supports both packed resources and legacy login snapshots', {
  skip: process.platform !== 'darwin',
}, t => {
  const root = mkdtempSync(join(tmpdir(), 'rtc-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = mkdtempSync(join(root, 'source-'))
  const stage = mkdtempSync(join(root, 'stage-'))
  const legacy = mkdtempSync(join(root, 'legacy-'))
  const archive = readFileSync(new URL('../runtime/physical-rtc.br', import.meta.url))
  const bytes = brotliDecompressSync(archive)
  const unsigned = Buffer.from('not a signed executable')
  writeFileSync(join(source, 'physical-rtc.br'), brotliCompressSync(unsigned))
  writeFileSync(join(source, 'physical-rtc.sha256'), createHash('sha256').update(unsigned).digest('hex'))
  assert.throws(() => installRtc(source, stage))
  assert.equal(existsSync(join(stage, 'physical-rtc')), false)
  writeFileSync(join(source, 'physical-rtc.br'), archive)
  writeFileSync(join(source, 'physical-rtc.sha256'), createHash('sha256').update(bytes).digest('hex'))
  installRtc(source, stage)
  installRtc(stage, legacy)
  for (const path of [join(stage, 'physical-rtc'), join(legacy, 'physical-rtc'),
    foregroundRtc(legacy, join(root, 'cache'))]) {
    assert.deepEqual(readFileSync(path), bytes)
    assert.ok(statSync(path).mode & 0o100)
  }
})

test('macOS RTC reuses a verified cache, repairs corruption and preserves it on invalid updates', {
  skip: process.platform !== 'darwin',
}, t => {
  const root = mkdtempSync(join(tmpdir(), 'rtc-cache-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = mkdtempSync(join(root, 'source-'))
  const cache = mkdtempSync(join(root, 'cache-'))
  const runtime = join(source, 'runtime')
  mkdirSync(runtime)
  const packed = join(runtime, 'physical-rtc.br')
  const digest = join(runtime, 'physical-rtc.sha256')
  const archive = readFileSync(new URL('../runtime/physical-rtc.br', import.meta.url))
  const bytes = brotliDecompressSync(archive)
  writeFileSync(packed, archive)
  writeFileSync(digest, createHash('sha256').update(bytes).digest('hex'))
  const path = foregroundRtc(source, cache)
  assert.deepEqual(readFileSync(path), bytes)
  assert.ok(statSync(path).mode & 0o100)
  const inode = statSync(path).ino
  assert.equal(foregroundRtc(source, cache), path)
  assert.equal(statSync(path).ino, inode)

  writeFileSync(path, Buffer.alloc(bytes.length))
  assert.equal(foregroundRtc(source, cache), path)
  assert.deepEqual(readFileSync(path), bytes)
  assert.ok(statSync(path).mode & 0o100)

  writeFileSync(digest, createHash('sha256').update('new version').digest('hex'))
  for (const data of [archive, Buffer.from('corrupted')]) {
    writeFileSync(packed, data)
    const stage = mkdtempSync(join(root, 'stage-'))
    assert.throws(() => installRtc(source, stage))
    assert.equal(existsSync(join(stage, 'physical-rtc')), false)
    assert.throws(() => foregroundRtc(source, cache))
    assert.deepEqual(readFileSync(path), bytes)
    assert.ok(statSync(path).mode & 0o100)
  }
})

test('foreground peers and the background snapshot resolve the same built RTC executable', {
  skip: process.platform !== 'darwin',
}, async t => {
  const home = mkdtempSync(join(tmpdir(), 'rtc-resolve-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const source = fileURLToPath(new URL('../', import.meta.url))
  const stage = mkdtempSync(join(home, 'stage-'))
  const agent = installRtc(source, stage)
  const peer = await import('../server/physical-peer.mjs?foreground-test')
  peer.preparePhysicalRtc(home)
  assert.equal(peer.physicalAvailable(), true)
  assert.deepEqual(readFileSync(peer.binary), readFileSync(agent))
  assert.equal(existsSync(join(source, 'runtime/physical-rtc')), false)
  assert.equal(spawnSync(peer.binary, [], { input: '', timeout: 5000 }).status, 0)
})

test('isolated launcher restores a failed tunnel without restarting Codex or changing the pairing code', {
  skip: process.platform !== 'darwin', timeout: 20000,
}, async t => {
  // Use short paths to fit macOS AF_UNIX. No launchctl calls or live Codex/FRP.
  const home = mkdtempSync('/private/tmp/cr-')
  const work = mkdtempSync(join(tmpdir(), 'cr-runtime-'))
  t.after(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  })
  const dir = join(home, 'Library/Application Support/DevLauncher/codex-remote')
  const frp = join(dir, 'frp')
  mkdirSync(frp, { recursive: true, mode: 0o700 })
  const source = fileURLToPath(new URL('../', import.meta.url))
  const snapshot = prepareRuntime(source, work)
  const helper = join(snapshot, 'physical-rtc')
  const digest = readFileSync(join(source, 'runtime/physical-rtc.sha256'), 'utf8').trim()
  assert.equal(createHash('sha256').update(readFileSync(helper)).digest('hex'), digest)
  assert.ok(statSync(helper).mode & 0o100)
  for (const item of ['index.html', 'viewer.js', 'controls.js', 'gestures.js', 'tools.js', 'tools.css', 'pointer.css', 'viewer.css', 'picker.js', 'picker.css']) {
    assert.equal(existsSync(join(snapshot, 'dist', 'desktop', item)), true)
  }
  assert.equal(existsSync(join(snapshot, 'server', 'desktop.mjs')), true)
  assert.equal(existsSync(join(snapshot, 'node_modules', 'react-dom')), false)
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), PATH: process.env.PATH,
    CODEX_APP_RUNTIME_CLI_PATH: join(home, 'mock-codex'), NODE_ENV: 'production' }
  assert.equal(spawnSync(process.execPath, ['-p', 'require("node:os").homedir()'], { env, encoding: 'utf8' }).stdout.trim(), home)
  const code = str => '#!' + process.execPath + '\n' + str
  writeFileSync(env.CODEX_APP_RUNTIME_CLI_PATH, code([
    "if (process.argv.includes('--help')) {console.log('--listen');process.exit(0)}",
    "require('node:fs').appendFileSync(process.env.HOME+'/starts','1')",
    "require('node:readline').createInterface({input:process.stdin}).on('line',raw=>{",
    "const {id}=JSON.parse(raw); if (id) console.log(JSON.stringify({id,result:{data:[]}}))})",
  ].join('\n')), { mode: 0o700 })
  writeFileSync(join(frp, 'frpc'), code([
    "const fs=require('node:fs');fs.appendFileSync('starts','1')",
    "console.log('start proxy success')",
    "setInterval(()=>{if (fs.existsSync('fail')) {fs.unlinkSync('fail');process.exit(1)}},50)",
  ].join('\n')), { mode: 0o700 })
  const temp = createServer()
  temp.listen(0, '127.0.0.1')
  await once(temp, 'listening')
  env.DEVLAUNCHER_REMOTE_ORIGIN = 'https://codex-remote.frp.example.test'
  env.DEVLAUNCHER_REMOTE_PORT = String(temp.address().port)
  await new Promise(r => temp.close(r))
  const child = spawn(process.execPath, [join(snapshot, 'console.mjs'), 'start'], { cwd: work, env, stdio: ['ignore','inherit','inherit'] })
  const exited = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode == null && !child.signalCode) child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 4500)
    await exited
    clearTimeout(timer)
  })
  async function command(request) {
    const peer = createConnection(join(dir, 'control.sock'))
    peer.setTimeout(3000, () => peer.destroy(Error('test control timed out')))
    try {
      await once(peer, 'connect')
      const input = createInterface({ input: peer })
      peer.write(JSON.stringify(request) + '\n')
      for await (const line of input) return line.startsWith('{') ? JSON.parse(line) : line
    } finally { peer.destroy() }
  }
  async function until(fn) {
    for (let i = 0; i < 100; i++) {
      if (child.exitCode != null) throw Error('test service exited early')
      if (await fn().catch(() => false)) return
      await wait(60)
    }
    throw Error('test service timed out')
  }
  const online = async () => (await command({action:'status'})).frp.state === 'online'
  await until(online)
  await command({action:'pair',arg:'readonly'})
  const page = join(dir, 'phone.html')
  const initial = readFileSync(page,'utf8')
  assert.match(initial, /<svg/)
  assert.equal(statSync(page).mode & 0o777, 0o600)
  const desktop = action => command({ action: 'desktop', request: { action } })
  const owner = await desktop('status')
  assert.equal(owner.workspaceSupported, true)
  assert.equal(owner.desktopSupported, true)
  assert.equal(owner.trackpadSupported, true)
  const shared = path => command({ action: 'desktop', request: { action: 'workspace', path } })
  const [chatState, invalid, concurrent] = await Promise.all([shared('state'), shared('retire'), desktop('refresh')])
  assert.equal(chatState.type, 'workspace')
  assert.equal(chatState.status, 200)
  assert.equal(chatState.data.identity, 'local-desktop')
  assert.equal(chatState.data.pair, undefined)
  assert.equal(chatState.data.devices, undefined)
  assert.equal(invalid.status, 404)
  assert.equal(concurrent.pair.code, owner.pair.code)
  assert.equal(owner.guestSupported, true)
  assert.equal(owner.guestPair, undefined)
  const guest = await desktop('guestPair')
  assert.ok(guest.guestPair.code && guest.guestPair.code !== owner.pair.code)
  assert.equal(guest.pair.code, owner.pair.code)
  assert.equal(guest.guestPair.url, owner.url + '/#pair=' + guest.guestPair.code)
  assert(!readFileSync(page, 'utf8').includes(guest.guestPair.code))
  const cancelled = await desktop('cancelGuestPair')
  assert.equal(cancelled.guestPair, undefined)
  assert.equal(cancelled.pair.code, owner.pair.code)
  writeFileSync(join(frp, 'fail'), '')
  await until(async () => readFileSync(join(frp,'starts'),'utf8') === '11' && await online())
  assert.equal(readFileSync(join(home,'starts'),'utf8'), '1')
  assert(readFileSync(page, 'utf8') === initial)
  const state = await command({ action: 'desktop', request: {action:'cancelPair'} })
  assert.equal(state.type, 'state')
  assert.equal(state.pair, undefined)
  const result = await command({action:'stop'})
  assert.equal(typeof result, 'string', 'stop did not acknowledge')
  const deadline = setTimeout(() => child.kill('SIGTERM'), 5500)
  assert.equal((await exited)[0], 0)
  clearTimeout(deadline)
})
