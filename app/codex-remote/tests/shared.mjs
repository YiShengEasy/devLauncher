// Exercise two clients against one real Codex, with a temporary home and
// a local test model endpoint. No login, user conversations or billable API calls.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const home = mkdtempSync('/private/tmp/dl-cr-test-')
process.env.CODEX_HOME = home
const { connect, findCli } = await import('../server/protocol.mjs')
const { Bridge } = await import('../server/bridge.mjs')
let streaming = false
const server = createServer((req, res) => {
  if (req.url.includes('/responses')) streaming = true
  req.resume()
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write(': waiting\n\n')
})
let host, first, second
async function until(fn, hint) {
  for (let i = 0; i < 320; i++) {
    if (await fn()) return
    await delay(50)
  }
  throw Error(hint)
}
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  writeFileSync(join(home, 'config.toml'), [
    'model_provider = "local_test"', 'model = "gpt-5.4"', 'cli_auth_credentials_store="file"',
    'features.plugins=false', 'features.apps=false', 'features.hooks=false',
    'skills.bundled.enabled=false', 'web_search="disabled"', '[model_providers.local_test]',
    'name = "Test"', 'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
    'wire_api = "responses"', 'supports_websockets = false',
  ].join('\n'))
  const socket = join(home, 'test.sock')
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, TMPDIR: home, NO_PROXY: '127.0.0.1,localhost', no_proxy: '*' }
  host = spawn(findCli(), ['app-server', '--listen', 'unix://' + socket], { cwd: home, env, stdio: 'ignore' })
  await until(() => existsSync(socket), 'socket did not start')
  first = await connect({ socket })
  second = await connect({ socket })
  const started = await first.call('thread/start', { cwd: home, sandbox: 'read-only', ephemeral: false })
  const threadId = started.thread.id
  first.on('notification', msg => {
    if (msg.method === 'turn/completed' && msg.params.turn.error) console.log('Test error',msg.params.turn.error.message.slice(0,150))
  })
  const { turn } = await first.call('turn/start', { threadId, input: [{ type: 'text', text: 'test', text_elements: [] }] })
  await until(() => streaming, 'turn did not reach local model')
  const device = { readOnly: false, projects: [home] }
  const b = new Bridge(second, () => ({ projects: [{ cwd: home, name: 'test' }], threads: [
    { id: threadId, title: 'active', status: 'active', cwd: home, projectCwd: home, turnId: turn.id, updatedAt: 1 },
  ] }))
  if (process.env.REMOTE_TEST_TRACE) {
    const call = second.call.bind(second)
    second.call = async (name, params) => {
      try {
        const result = await call(name, params)
        console.log(name, result.data?.length, result.data?.[0]?.status, result.thread?.status, result.thread?.canAcceptDirectInput, result.thread?.cwd === home)
        return result
      } catch (e) { console.log(name, e.message); throw e }
    }
  }
  const state = await b.state(device, true)
  assert.equal(state.threads[0].control, 'direct')
  assert.equal(state.threads[0].turnId, turn.id)
  await b.act(device, 'send', { threadId, turnId: turn.id, text: 'continue' })
  let completed = false
  first.on('notification', m => {
    if (m.method === 'turn/completed' && m.params.turn.id === turn.id) completed = true
  })
  await b.act(device, 'interrupt', { threadId, turnId: turn.id })
  await until(() => completed, 'first client did not see interrupt')
  console.log('PASS shared Codex: attach / steer / interrupt / other client completion')
  // Exercise creation and same-ID resume via the actual bridge. Retain the
  // isolated test model that never completes automatically.
  const inserted = []
  const localBridge = new Bridge(second, () => ({
    projects: [{ cwd: home, name: 'test' }], threads: structuredClone(inserted),
  }))
  streaming = false
  const created = await localBridge.act(device, 'send', { cwd: home, text: 'mobile session' })
  await until(() => streaming, 'new turn did not reach local test model')
  const id = created.threadId
  const current = (await localBridge.state(device)).threads[0]
  assert.equal(current.id, id)
  assert(current.turnId)
  assert.equal(current.control, 'direct')
  inserted.push({ id, cwd: home, projectCwd: home, updatedAt: Date.now(), status: 'interrupted' })
  await localBridge.act(device, 'interrupt', { threadId: id, turnId: current.turnId })
  await until(() => !localBridge.sessions.has(id) && !localBridge.changing.has(id), 'new turn did not release')
  const history = await localBridge.history(device, id)
  assert(history.items.some(item => item.kind === 'user' && item.text === 'mobile session'))
  streaming = false
  const resumed = await localBridge.act(device, 'send', { threadId: id, text: 'resume same conversation' })
  assert.equal(resumed.threadId, id)
  await until(() => streaming, 'resumed turn did not reach local test model')
  const active = (await localBridge.state(device)).threads[0]
  assert.notEqual(active.turnId, current.turnId)
  await localBridge.act(device, 'interrupt', { threadId: id, turnId: active.turnId })
  console.log('PASS mobile: new / read / interrupt / release / resume original ID')
} finally {
  first?.close()
  second?.close()
  if (host && host.exitCode == null) {
    const exited = once(host, 'exit')
    host.kill('SIGTERM')
    const timer = setTimeout(() => host.kill('SIGKILL'), 1500)
    await exited
    clearTimeout(timer)
  }
  server.close()
  server.closeAllConnections()
  rmSync(home, { recursive: true, force: true })
}
