import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { desktopApps } from '../server/desktop-apps.mjs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'

async function fixture(t) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'desktop-apps-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bundle = async name => {
    const path = join(dir, name)
    await mkdir(join(path, 'Contents'), { recursive: true })
    await writeFile(join(path, 'Contents', 'Info.plist'), '<plist/>')
    return path
  }
  const good = await bundle('Editor & Main.app')
  const bad = join(dir, 'Alias.app')
  await symlink(good, bad)
  const fake = await bundle('Misleading.file')
  const incomplete = join(dir, 'Empty.app')
  await mkdir(incomplete)
  const opened = []
  const session = desktopApps(() => true, () => [good, bad, fake, incomplete, good], path => opened.push(path))
  return { dir, good, bundle, session, opened }
}

test('desktop apps returns opaque IDs only and opens exclusively the enumerated bundle', async t => {
  const { good, session, opened } = await fixture(t)
  const result = await session({ type: 'apps' })
  assert.equal(result.items.length, 1)
  const { id } = result.items[0]
  assert.match(id, /^[\w-]{22}$/)
  assert.deepEqual(result.items, [{ id, name: 'Editor & Main' }])
  for (const invalid of [good, '../any', '-a', 'file:///test', 'A'.repeat(22), [id], null, 123]) {
    assert.equal((await session({ type: 'openApp', id: invalid })).reason, 'invalid')
  }
  assert.equal((await session({ type: 'openApp', id, args: ['foo'] })).reason, 'invalid')
  const other = desktopApps(() => true, () => [good], path => opened.push(path))
  assert.equal((await other({ type: 'openApp', id })).reason, 'invalid')
  assert.equal(opened.length, 0)
  assert.deepEqual(await session({ type: 'openApp', id }), { type: 'openApp', id, ok: true })
  assert.equal((await session({ type: 'openApp', id })).reason, 'busy')
  assert.deepEqual(opened, [good])
})

test('desktop apps rejects a stale bundle and cancels launch on access loss', async t => {
  const { good, session, opened, bundle } = await fixture(t)
  const { id } = (await session({ type: 'apps' })).items[0]
  await rename(good, good + '.old')
  await bundle('Editor & Main.app')
  assert.equal((await session({ type: 'openApp', id })).reason, 'unavailable')
  let active = true
  const guarded = desktopApps(() => active, () => [good], path => opened.push(path))
  await guarded({ type: 'apps' })
  const pending = guarded({ type: 'openApp', id })
  active = false
  assert.equal(await pending, undefined)
  assert.equal(await guarded({ type: 'apps' }), undefined)
  assert.equal(opened.length, 0)
})

test('desktop apps keeps errors local and bounds control messages', async t => {
  const { bundle } = await fixture(t)
  const paths = []
  for (let i = 0; i < 130; i++) paths.push(await bundle('a'.repeat(120) + i + '.app'))
  const call = desktopApps(() => true, () => paths, path => { throw Error(path) })
  const result = await call({ type: 'apps' })
  assert.equal(result.more, true)
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 16384)
  const { id } = result.items[0]
  assert.deepEqual(await call({ type: 'openApp', id }), { type: 'openApp', ok: false, reason: 'unavailable', id })
})
