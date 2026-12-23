import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import WebSocket, { WebSocketServer } from 'ws'
import { DesktopAccess } from '../server/desktop.mjs'

test('warm WSS probes share one grant and switch only on validated login', { timeout: 5000 }, async t => {
  const origin = new URL('https://phone.example.invalid')
  const access = new DesktopAccess(origin, () => {})
  const device = { readOnly: false, projects: [], createdAt: Date.now() }
  const instance = 'i'.repeat(32), token = 't'.repeat(32)
  const host = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/ws' })
  const server = createServer()
  t.after(() => {
    access.close()
    for (const client of host.clients) client.terminate()
    host.close()
    server.close()
  })
  await once(host, 'listening')
  host.on('headers', headers => headers.push('X-DevLauncher-Desktop: ' + instance))
  host.on('connection', ws => ws.once('message', data => {
    assert.equal(JSON.parse(data).token, token)
    ws.send('{"type":"hello"}')
  }))
  access.set(device, true, host.address().port, token, instance)
  server.on('upgrade', (req, socket, head) => access.upgrade(req, socket, head, device))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  async function open() {
    const ws = new WebSocket('ws://127.0.0.1:' + server.address().port + '/desktop/ws', {
      headers: { host: origin.host, origin: origin.origin },
    })
    await once(ws, 'open')
    return ws
  }
  async function exchange(ws, payload, expected) {
    ws.send(payload)
    const [data, binary] = await once(ws, 'message')
    assert.equal(binary, false)
    assert.equal(data.toString(), expected)
  }
  const first = await open()
  await exchange(first, JSON.stringify({token}), '{"type":"hello"}')
  const excess = await open()
  await exchange(excess, 'warm', 'ready')
  for (let i = 0; i < 3; i++) await exchange(excess, 'latency', 'latency')
  excess.send('latency')
  await once(excess, 'close')
  const invalid = await open()
  await exchange(invalid, 'warm', 'ready')
  invalid.send(JSON.stringify({ token: 'x'.repeat(32) }))
  await once(invalid, 'close')
  assert.ok(access.connected(device))
  assert.equal(first.readyState, WebSocket.OPEN)
  const stale = await open(), winner = await open()
  await exchange(stale, 'warm', 'ready')
  await exchange(winner, 'warm', 'ready')
  const closed = once(first, 'close')
  await exchange(winner, JSON.stringify({token}), '{"type":"hello"}')
  await closed
  stale.send(JSON.stringify({token}))
  await once(stale, 'close')
  assert.equal(winner.readyState, WebSocket.OPEN)
  const pending = await open()
  const done = Promise.all([once(winner, 'close'), once(pending, 'close')])
  access.revoke(device)
  await done
})
