// Read-only smoke test against an installed Codex. Never submit a turn or log a transcript.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
const port = '47839'
const base = 'http://127.0.0.1:' + port
const child = spawn(process.execPath, [fileURLToPath(new URL('../server/main.mjs', import.meta.url)), '--port', port, '--managed'])
const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]()
const deadline = setTimeout(() => child.kill(), 35000)
const read = async () => {
  const line = await lines.next()
  assert(!line.done)
  const state = JSON.parse(line.value)
  if (state.type === 'error') throw Error(state.message)
  return state
}
let cookie
const api = (path, data) => fetch(base + '/api/' + path, {
  headers: { Origin: base, 'Content-Type': 'application/json', 'X-Codex-Remote': '1', ...(cookie && {Cookie:cookie}) },
  ...(data && {method:'POST', body:JSON.stringify(data)}),
})
const command = msg => child.stdin.write(JSON.stringify(msg) + '\n')
try {
  const initial = await read()
  assert.equal((await api('state')).status, 401)
  command({action:'pair',readOnly:true})
  const pairing = await read()
  const pair = await api('pair', {code:pairing.pair.code, name:'Test'})
  assert.equal(pair.status, 200)
  cookie = pair.headers.get('set-cookie').split(';')[0]
  const { devices } = await read()
  const state = await (await api('state')).json()
  assert(state.readOnly)
  assert.equal((await api('send', {})).status, 403)
  const current = state.threads.find(t => t.id === process.env.CODEX_THREAD_ID) || state.threads[0]
  const history = await (await api('thread?id=' + current.id)).json()
  assert(history.items.length)
  assert.equal(history.thread.control, 'view')
  if (history.nextCursor) {
    const page = await api('thread?id=' + current.id + '&cursor=' + encodeURIComponent(history.nextCursor))
    assert.equal(page.status, 200)
  }
  command({action:'revoke',id:devices[0].id})
  assert.equal((await read()).devices.length, 0)
  assert.equal((await api('state')).status, 401)
  console.log({mode:initial.mode, projects:state.projects.length, threads:state.threads.length,
    models:state.models.length, status:current.status, items:history.items.length, pagination:!!history.nextCursor, revoked:true})
} finally {
  clearTimeout(deadline)
  child.stdin.end()
}
