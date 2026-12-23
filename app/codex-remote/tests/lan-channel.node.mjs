import assert from 'node:assert/strict'
import test from 'node:test'
import { serveChannel } from '../server/lan-channel.mjs'

function fixture(t) {
  const sent = [], requests = []
  const channel = Object.assign(new EventTarget(), {
    bufferedAmount: 0,
    send(data) { sent.push(data) },
  })
  let closed = false
  const stop = serveChannel(channel, () => { closed = true }, async (req, res) => {
    requests.push(res)
    res.writeHead(200, { 'Content-Type': 'application/json' })
  })
  t.after(stop)
  return {
    sent, requests,
    get closed() { return closed },
    send(...command) { channel.onmessage({ data: JSON.stringify(command) }) },
  }
}

test('standby pauses only the channel subscription and resumes it once', t => {
  const link = fixture(t)
  const [events] = link.requests
  assert.equal(events.req.url, '/api/events')
  link.send(1, 'state', 0)
  const state = link.requests[1]
  link.send(0, 'pause')
  link.send(0, 'pause')
  assert.equal(events.destroyed, true)
  events.write('data: stale')
  assert.deepEqual(link.sent, [])
  assert.ok(!state.destroyed)
  link.send(2, 'ping', 0)
  assert.equal(link.requests[2].req.url, '/api/ping')
  link.requests[2].end('{}')
  assert.deepEqual(JSON.parse(link.sent[0]), [2, 200, 'application/json', 2])
  link.send(0, 'resume')
  link.send(0, 'resume')
  assert.equal(link.requests.length, 4)
  const resumed = link.requests[3]
  assert.equal(resumed.req.url, '/api/events')
  resumed.write('data: ready')
  assert.equal(link.sent.at(-1), 'change')
  state.end('{}')
  assert.equal(link.closed, false)
})

test('standby control cannot reset monotonic request IDs', t => {
  const link = fixture(t)
  link.send(1, 'ping', 0)
  link.send(0, 'pause')
  link.send(0, 'resume')
  link.send(1, 'ping', 0)
  assert.equal(link.closed, true)
  assert.ok(link.requests.every(res => res.destroyed))
})

test('standby controls only accept two fields and the reserved ID', t => {
  for (const command of [[0, 'pause', 0], [1, 'pause'], [0, 'events'], [0, 'resume', {}]]) {
    const link = fixture(t)
    link.send(...command)
    assert.equal(link.closed, true)
    assert.equal(link.requests.length, 1)
  }
})
