import assert from 'node:assert/strict'
import test from 'node:test'
import { pageThreads } from '../server/thread-page.mjs'

const snapshot = {
  projects: [{ name: 'Alpha', cwd: '/a' }, { name: 'Beta', cwd: '/b' }],
  requests: [{ threadId: '1' }],
  threads: Array.from({ length: 55 }, (_, i) => ({
    id: String(i), updatedAt: i, title: 'Chat ' + i, projectCwd: i < 5 ? '/a' : '/b',
    cwd: '/dir/' + i, status: i === 2 ? 'active' : i === 51 ? 'failed' : 'completed',
  })),
}
const read = (query, data = snapshot) => pageThreads(data, new URLSearchParams(query))
const ids = query => read(query).threads.map(t => t.id)

test('bounded pages preserve priority, alerts and legacy unpaged responses', () => {
  assert.equal(read(''), snapshot)
  const first = read('limit=20')
  assert.equal(first.threads.length, 20)
  assert.equal(first.threadPage.total, 55)
  assert.deepEqual(ids('limit=3'), ['1', '2', '54'])
  assert.deepEqual(ids('limit=2&offset=3'), ['53', '52'])
  assert.equal(new Set([0, 20, 40].flatMap(n => ids('limit=20&offset=' + n))).size, 55)
  assert.equal(snapshot.threads[1].status, 'completed')
  assert.throws(() => read('limit=101'))
  assert.throws(() => read('limit=5&offset=-1'))
})

test('search and project/status filters cover later pages and preserve global busy indicators', () => {
  assert.deepEqual(ids('limit=2&q=CHAT+0'), ['0'])
  assert.deepEqual(ids('limit=2&q=alpha&filter=inbox'), ['1', '4'])
  assert.deepEqual(ids('limit=2&cwd=/dir/2'), ['2'])
  const page = read('limit=2&cwd=/b&filter=failed')
  assert.equal(page.threadPage.total, 1)
  assert.equal(page.threadPage.counts.all, 50)
  assert.equal(page.threadPage.projects['/a'], 2)
  assert.deepEqual(page.threadPage.busy, [{ id: '1', status: 'waiting' }, { id: '2', status: 'active' }])
  assert.equal(read('limit=2&q=alpha', { ...snapshot, guest: true }).threadPage.total, 0)
  assert.equal(read('limit=2', { ...snapshot, requests: undefined }).threads[0].id, '2')
})
