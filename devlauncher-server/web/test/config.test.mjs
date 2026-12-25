import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const values = { REMOTE_HOST: 'remote.example.org', TURN_HOST: 'turn.example.org', PUBLIC_IP: '203.0.113.18' }

function configure(overrides = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'web-test-'))
  const target = join(temp, 'runtime-config.js')
  try {
    const result = spawnSync('sh', ['configure.sh', target], {
      env: { PATH: process.env.PATH, ...values, ...overrides, TURN_SECRET: 'must-stay-local' },
    })
    if (result.error) throw result.error
    return result.status === 0 ? readFileSync(target, 'utf8') : null
  } finally {
    rmSync(temp, { recursive: true })
  }
}

test('publish only validated server endpoints', () => {
  const js = configure()
  assert.doesNotMatch(js, /must-stay-local/)
  const window = {}
  runInNewContext(js, { window })
  assert.equal(Object.isFrozen(window.devLauncherServer), true)
  assert.deepEqual({ ...window.devLauncherServer }, {
    origin: 'https://remote.example.org', publicIP: values.PUBLIC_IP, turnHost: values.TURN_HOST,
  })
  for (const invalid of [
    { PUBLIC_IP: '' }, { PUBLIC_IP: '192.168.0.256' }, { PUBLIC_IP: '012.2.3.4' },
    { REMOTE_HOST: values.PUBLIC_IP }, { TURN_HOST: values.PUBLIC_IP },
    { REMOTE_HOST: values.PUBLIC_IP, TURN_HOST: '203.0.113.20' },
    { REMOTE_HOST: '203.0.113.18:443', TURN_HOST: values.PUBLIC_IP },
    { REMOTE_HOST: values.PUBLIC_IP, TURN_HOST: '203.0.113.18:5349' },
    { REMOTE_HOST: 'https://remote.example.org' }, { TURN_HOST: '-invalid.example.org' },
    { TURN_HOST: 'ice.example.org";' }, { REMOTE_HOST: 'remote.example.org\n' },
  ]) assert.equal(configure(invalid), null)
})

for (const [mode, hosts] of Object.entries({
  dns: { REMOTE_HOST: values.REMOTE_HOST, TURN_HOST: values.TURN_HOST },
  ipv4: { REMOTE_HOST: values.PUBLIC_IP, TURN_HOST: values.PUBLIC_IP },
})) test(`${mode}: HTTPS, STUN, TURN and relay candidates match only this deployment`, async t => {
  globalThis.window = {}
  t.after(() => { delete globalThis.window })
  runInNewContext(configure(hosts), { window })
  assert.equal(window.devLauncherServer.origin, `https://${hosts.REMOTE_HOST}`)
  assert.equal(window.devLauncherServer.turnHost, hosts.TURN_HOST)
  const { iceConfig, turnConfig, relayPorts } = await import(`../public/desktop/lan.js?${mode}`)
  assert.deepEqual(iceConfig(true).iceServers, [{ urls: 'stun:203.0.113.18:3478' }])
  const signal = new AbortController().signal
  const ice = { username: 'test', credential: 'test', urls: [
    'turn:203.0.113.18:3478?transport=udp', `turns:${hosts.TURN_HOST}:5349?transport=tcp`,
  ] }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ice, expiresAt: Date.now() + 60000 }))
  assert.deepEqual((await turnConfig('demo', signal)).ice, ice)
  ice.urls.push('turns:203.0.113.19:5349?transport=tcp')
  await assert.rejects(turnConfig('demo', signal), /Invalid TURN/)
  ice.urls.pop()
  ice.urls.push('turn:203.0.113.19:3478?transport=tcp')
  await assert.rejects(turnConfig('demo', signal), /Invalid TURN/)
  const peer = Object.assign(new EventTarget(), { iceGatheringState: 'complete', localDescription: { sdp: [
    'a=candidate:1 1 udp 1 203.0.113.18 49160 typ relay',
    'a=candidate:2 1 udp 1 203.0.113.19 49161 typ relay',
    'a=candidate:3 1 udp 1 203.0.113.18 49260 typ relay',
  ].join('\r\n') } })
  assert.deepEqual(await relayPorts(peer, signal), [49160])
})

test('standard mode uses host candidates without opening TURN or STUN connections', async t => {
  globalThis.window = { devLauncherServer: { origin: 'https://office.example.org',
    turnHost: 'office.example.org', publicIP: values.PUBLIC_IP, turnEnabled: false } }
  t.after(() => { delete globalThis.window })
  const { iceConfig, turnConfig } = await import('../public/desktop/lan.js?standard')
  assert.deepEqual(iceConfig(true), { iceServers: [] })
  assert.deepEqual(iceConfig(true, { urls: ['turn:203.0.113.18:3478'] }), { iceServers: [] })
  await assert.rejects(turnConfig('demo', new AbortController().signal), /TURN unavailable/)
})
