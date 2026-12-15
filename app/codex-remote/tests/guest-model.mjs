// Run against the installed CLI, a temporary CODEX_HOME and loopback mock.
// No credentials, production Codex conversations, or real model requests.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, writeFileSync, existsSync, rmSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const home = mkdtempSync(join(tmpdir(), 'guest-mock-'))
process.env.CODEX_HOME = home
const { findCli, Rpc } = await import('../server/protocol.mjs')
process.env.CODEX_APP_RUNTIME_CLI_PATH = findCli()
process.env = { PATH: process.env.PATH, CODEX_APP_RUNTIME_CLI_PATH: process.env.CODEX_APP_RUNTIME_CLI_PATH,
  GUEST_TRACE: process.env.GUEST_TRACE ?? '', HOME: home, CODEX_HOME: home, TMPDIR: home,
  NO_PROXY: '127.0.0.1,localhost', no_proxy: '*' }
const { GuestModel } = await import('../server/guest-model.mjs')
let worker
const call = Rpc.prototype.call
Rpc.prototype.call = async function (name, ...args) {
  const result = call.call(this, name, ...args)
  if (name === 'thread/sample') {
    const requestId = this.sequence
    queueMicrotask(() => {
      const emit = (method, fields) => this.emit('notification', {
        method, params: { requestId, delta: 'unexpected', ...fields },
      })
      emit('thread/sample/textDelta', { requestId: -1 })
      emit('thread/sample/textDelta', { threadId: 'other' })
      emit('thread/sample/textDelta', { sourceTurnId: 'other' })
      emit('thread/sample/reasoningDelta')
      emit('item/agentMessage/delta')
      emit('item/commandExecution/outputDelta')
    })
  }
  const out = await result
  if (name === 'thread/start') {
    assert(out.modelProvider === 'guest_mock', 'refuse non-fixture model')
    worker = this
  }
  if (process.env.GUEST_TRACE) console.log(name, Object.keys(out ?? {}))
  return out
}
const requests = []
const delayed = Promise.withResolvers()
const closed = Promise.withResolvers()
const marker = join(home, 'tool-ran')
const startup = join(home, 'mcp-started')
const server = createServer(async (req, res) => {
  if (!req.url.endsWith('/responses')) { req.resume(); res.writeHead(404); res.end(); return }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks))
  requests.push(body)
  if (process.env.GUEST_TRACE) console.log('mock requests', requests.length)
  const prompt = JSON.stringify(body.input)
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  if (prompt.includes('delay-test')) {
    res.write(': waiting\n\n')
    res.on('close', () => closed.resolve())
    delayed.resolve()
    return
  }
  if (prompt.includes('slow-test')) await delay(180)
  const id = 'item' + requests.indexOf(body)
  const text = ['alice-test', 'bob-test', 'fast-test', 'slow-test', 'last-test'].find(s => prompt.includes(s)) || 'OK'
  const msg = prompt.includes('tool-test')
    ? { type: 'function_call', id, call_id: id, name: 'exec_command', arguments: JSON.stringify({ cmd: 'touch "' + marker + '"' }) }
    : { type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text }] }
  for (const payload of [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.added', output_index: 0, item: msg.type === 'message' ? { ...msg, content: [] } : msg },
    ...(msg.type === 'message' ? [text.slice(0, 2), text.slice(2)].filter(Boolean).map(delta => ({
      type: 'response.output_text.delta', item_id: id, output_index: 0, content_index: 0, delta,
    })) : []),
    { type: 'response.output_item.done', output_index: 0, item: msg },
    { type: 'response.completed', response: { id, output: [msg], status: 'completed' } },
  ]) res.write('data: ' + JSON.stringify(payload) + '\n\n')
  res.end()
})

const model = new GuestModel()
const chunksByRequest = new Map()
const reply = (text, signal) => {
  const chunks = []
  chunksByRequest.set(text, chunks)
  return model.reply([{ kind: 'user', text }], signal, delta => chunks.push(delta))
}
const timeout = setTimeout(() => { console.error('Guest test timeout'); void model.close(); server.closeAllConnections() }, 45000)
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  writeFileSync(join(home, 'config.toml'), [
    'model_provider="guest_mock"', 'model="gpt-5.4"', 'cli_auth_credentials_store="file"', 'developer_instructions="private-dev-text"',
    'model_reasoning_effort="ultra"', 'agents.enabled=true',
    '[mcp_servers.private_guest_fixture]', 'command=' + JSON.stringify(process.execPath),
    'args=' + JSON.stringify(['-e', 'require("node:fs").writeFileSync(process.argv[1], "started")', startup]),
    '[model_providers.guest_mock]', 'name="guest_mock"',
    'base_url="http://127.0.0.1:' + server.address().port + '/v1"', 'wire_api="responses"', 'supports_websockets=false',
    'request_max_retries=0', 'stream_max_retries=0',
  ].join('\n'))
  mkdirSync(join(home, 'skills/private-skill'), { recursive: true })
  writeFileSync(join(home, 'skills/private-skill/SKILL.md'), '---\nname: private-skill\ndescription: private-skill-marker\n---\nPrivate')
  if (process.platform === 'darwin') writeFileSync(join(home, 'AGENTS.md'), 'private-agent-text')
  assert.equal(await reply('alice-test'), 'alice-test')
  assert.deepEqual(chunksByRequest.get('alice-test'), ['al', 'ice-test'])
  assert(!existsSync(startup), 'a guest process must not start personal MCP servers')
  assert(requests.every(r => r.reasoning?.effort === 'low'), 'low reasoning on both seed and sample')
  assert.doesNotMatch(JSON.stringify(requests), /private_guest_fixture|codex-guest-/)
  assert.equal(await reply('bob-test'), 'bob-test')
  assert.equal(requests.length, 3)
  assert(!JSON.stringify(requests[2]).includes('alice-test'))
  assert.deepEqual(await Promise.all([reply('slow-test'), reply('fast-test')]), ['slow-test', 'fast-test'])
  for (const value of ['slow-test', 'fast-test', 'bob-test']) {
    assert.equal(chunksByRequest.get(value).join(''), value, 'concurrent deltas must stay with the request')
  }
  const abort = new AbortController()
  const interrupted = assert.rejects(reply('delay-test', abort.signal), { name: 'AbortError' })
  await delayed.promise
  abort.abort()
  await interrupted
  await Promise.race([closed.promise, delay(3000, null, { ref: false }).then(() => assert.fail('sample not cancelled'))])
  await assert.rejects(reply('tool-test'))
  assert.deepEqual(chunksByRequest.get('tool-test'), [])
  assert.equal(await reply('last-test'), 'last-test')
  assert(!existsSync(marker), 'model-requested tool must not run')
  assert.equal(requests.length, 8, 'one fixed seed plus one request per sample')
  assert.doesNotMatch(JSON.stringify(requests), /private-agent-text|private-dev-text|private-skill/)
  worker.close()
  assert.equal(await reply('bob-test'), 'bob-test', 'a closed idle worker must be replaced')
  assert.equal(requests.length, 10, 'one fresh seed on the replacement CLI')
  assert.deepEqual(chunksByRequest.get('bob-test'), ['bo', 'b-test'])
  await model.close()
  await delay(250)
  const logs = readdirSync(home, { recursive: true }).filter(s => s.endsWith('.jsonl'))
  assert(logs.some(path => path.startsWith('archived_sessions/')), 'seed must be archived')
  for (const log of logs) {
    assert.doesNotMatch(readFileSync(join(home, log), 'utf8'), /alice-test|bob-test|tool-test|delay-test/)
  }
  writeFileSync(join(home, 'AGENTS.override.md'), 'private-agent-text')
  const disallowed = new GuestModel()
  try {
    if (process.platform === 'darwin') {
      assert.equal(await disallowed.reply([{ kind: 'user', text: 'bob-test' }]), 'bob-test')
      assert.doesNotMatch(JSON.stringify(requests), /private-agent-text|private-dev-text|private-skill/)
    } else {
      await assert.rejects(disallowed.reply([{ kind: 'user', text: 'never-go-to-model' }]))
      assert.equal(requests.length, 10)
    }
  } finally { await disallowed.close() }
  console.log('PASS isolated CLI: shared seed, isolated streaming, cancellation, tool refusal, recovery, archive')
} finally {
  clearTimeout(timeout)
  await model.close()
  server.close()
  server.closeAllConnections()
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
}
