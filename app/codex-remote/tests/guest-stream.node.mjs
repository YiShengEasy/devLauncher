import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { GuestChats } from '../server/guest-chats.mjs'

function fixture(t) {
  const pending = []
  const notices = []
  const chats = new GuestChats({
    close() {},
    reply(messages, signal, onText) {
      const result = Promise.withResolvers()
      pending.push({ ...result, messages, signal, onText })
      return result.promise
    },
  }, undefined, id => notices.push(id))
  t.after(() => chats.close())
  function send(id, threadId) {
    const device = { id, createdAt: Date.now() }
    const result = chats.act(device, 'send', { threadId, text: id })
    const history = () => chats.history(device, result.threadId)
    return { ...pending.at(-1), history, id: result.threadId,
      stop: () => chats.act(device, 'interrupt', { threadId: result.threadId, turnId: history().thread.turnId }) }
  }
  return { send, notices, chats }
}

test('guest history exposes one stable, owner-scoped preview and commits only final text', async t => {
  const { send, notices, chats } = fixture(t)
  const a = send('alice'), b = send('bob')
  notices.length = 0
  a.onText('one')
  const first = a.history().items.at(-1)
  assert.equal(first.kind, 'assistant')
  assert.equal(first.text, 'one')
  assert.equal(b.history().items.length, 1)
  assert.throws(() => chats.history({ id: 'bob' }, a.id), { status: 404 })
  for (let i = 0; i < 120; ++i) a.onText('x')
  assert.deepEqual(notices, ['alice'])
  await delay(200)
  assert.deepEqual(notices, ['alice', 'alice'])
  assert.equal(a.history().items.at(-1).text, 'one' + 'x'.repeat(120))
  assert.equal(a.history().items.at(-1).id, first.id)
  b.onText('different')
  a.resolve('final')
  await Promise.resolve()
  assert.equal(a.history().thread.status, 'completed')
  assert.deepEqual(a.history().items.at(-1), { ...first, text: 'final' })
  assert.equal(a.history().items.length, 2)
  assert.equal(b.history().items.at(-1).text, 'different')
  const next = send('alice', a.id)
  a.onText('late')
  assert.deepEqual(next.messages.map(m => m.text), ['alice', 'final', 'alice'])
  assert.equal(next.history().items.length, 3)
})

test('interrupt, revocation and failure discard drafts and delayed notifications', async t => {
  const { send, notices, chats } = fixture(t)
  const a = send('alice'), b = send('bob'), c = send('carol')
  for (const job of [a, b, c]) {
    job.onText('partial')
    job.onText('x'.repeat(70000))
    assert.equal(job.history().items.at(-1).text.length, 65536)
  }
  a.stop()
  chats.forget('bob')
  c.reject(Error('private diagnostic'))
  await Promise.resolve()
  assert(a.signal.aborted && b.signal.aborted)
  assert.equal(a.history().thread.status, 'interrupted')
  assert.equal(a.history().items.length, 1)
  assert.throws(b.history, { status: 404 })
  assert.equal(c.history().thread.status, 'failed')
  assert.equal(c.history().items.at(-1).kind, 'error')
  assert.doesNotMatch(JSON.stringify(c.history()), /private diagnostic|partial/)
  notices.length = 0
  for (const job of [a, b, c]) job.onText('late')
  a.resolve('late')
  b.resolve('late')
  await delay(200)
  assert.deepEqual(notices, [])
  assert.equal(chats.pending, 0)
})
