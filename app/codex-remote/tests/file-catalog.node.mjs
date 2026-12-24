import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { FileCatalog, isSensitiveFile } from '../server/file-catalog.mjs'
import { FileTransfers } from '../server/file-transfers.mjs'

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mobile-files-')))
  const index = join(root, 'index.sqlite')
  const folder = join(root, '共享')
  const inbox = join(root, '收件夹')
  mkdirSync(folder)
  mkdirSync(inbox)
  const db = new DatabaseSync(index)
  db.exec('CREATE TABLE files(id INTEGER PRIMARY KEY, path TEXT UNIQUE, meta TEXT NOT NULL)')
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const catalog = new FileCatalog({ db: index, inbox })
  const device = { id: 'fixture', projects: [], readOnly: false, files: { library: true, folders: [folder], upload: true } }
  const list = options => catalog.list(device, options)
  const folders = (folder, options) => list({ view: 'folders', folder, ...options })
  const read = async ref => {
    const { handle } = await catalog.open(device, ref)
    try { return await handle.readFile('utf8') } finally { await handle.close() }
  }
  let id = 0
  const add = (name, detail = {}) => {
    const path = join(folder, name)
    writeFileSync(path, 'original')
    const meta = { id: ++id, path, name, modified: id, sensitive: false, ...detail }
    db.prepare('INSERT INTO files VALUES (?,?,?)').run(id, path, JSON.stringify(meta))
    return meta
  }
  return { root, index, folder, inbox, db, catalog, device, list, folders, read, add }
}

test('file library filters only by safe fields, keeps original metadata private and opens the selected version', async t => {
  const { root, list, add, catalog, device } = fixture(t)
  add('产品图.PNG', { project: '机型甲', temporary: true, note: '未公开', summary: '未公开', relatedProjects: ['外观'] })
  add('产品版本.tsx', { project: root, archived: true, favorite: true })
  add('新建表格.csv', { used: 1000 })
  const { items, next } = await list()
  assert.deepEqual(items.map(f => f.kind), ['表格', '代码', '图片'])
  assert(!next)
  assert(!JSON.stringify(items).includes(root))
  assert(!JSON.stringify(items).includes('未公开'))
  assert.equal(items[2].project, '机型甲')
  assert.deepEqual((await list({ view: 'favorite' })).items, [items[1]])
  assert.deepEqual((await list({ view: 'temporary' })).items, [items[2]])
  assert.deepEqual((await list({ view: 'archive' })).items, [items[1]])
  assert.deepEqual((await list({ query: '产品 外观 png', kind: '图片' })).items, [items[2]])
  assert.deepEqual((await list({ query: '未公开' })).items, [])
  const file = await catalog.open(device, items[2].ref)
  try {
    assert.equal(file.name, '产品图.PNG')
    assert.equal(file.modified, items[2].modified)
    assert.equal(file.size, Buffer.byteLength('original'))
    assert.equal(await file.handle.readFile('utf8'), 'original')
  } finally { await file.handle.close() }
})

test('island references open the live original from Archive and Recent under a library grant', async t => {
  const { folder, add, device, list, read } = fixture(t)
  device.files.folders = []
  const original = join(folder, 'report.pdf')
  add('report.pdf', { referenced: true, archived: false, original, project: 'Design' })
  add('numeric.pdf', { referenced: 1 })
  add('hidden.pdf', { referenced: true, sensitive: true })
  mkdirSync(join(folder, 'target'))
  add('target/build.pdf', { referenced: true })
  const archive = () => list({ view: 'archive' })
  const { items } = await archive()
  assert.deepEqual(items.map(item => item.name), ['report.pdf'])
  assert.deepEqual((await list({ view: 'recent', query: 'Design' })).items, items)
  assert(!JSON.stringify(items).includes(folder))
  assert.equal(await read(items[0].ref), 'original')
  writeFileSync(original, 'updated on host')
  await assert.rejects(read(items[0].ref), { status: 404 })
  const [updated] = (await archive()).items
  assert.equal(await read(updated.ref), 'updated on host')
  renameSync(original, join(folder, 'moved.pdf'))
  await assert.rejects(read(updated.ref), { status: 404 })
  assert.deepEqual((await archive()).items, [])
})

test('an archived build can be downloaded without sharing its build tree or sensitive sources', async t => {
  const { folder, db, add, list, folders, read } = fixture(t)
  const original = join(folder, 'target', 'release', 'Setup.exe')
  mkdirSync(join(folder, 'target', 'release'), { recursive: true })
  writeFileSync(original, 'build tree')
  const copy = add('Setup.exe', { archived: true, favorite: true, original })
  add('unarchived.exe', { original })
  add('renamed.exe', { archived: true, original: join(folder, 'target', 'secret.txt') })
  add('hidden.exe', { archived: true, original: join(folder, '.hidden', 'target', 'app.exe') })
  add('blocked.exe', { archived: true, original: join(folder, 'target', 'key.pem') })
  add('target/direct.exe', { archived: true, original })
  for (const view of ['recent', 'favorite', 'archive']) {
    const { items } = await list({ view })
    assert.deepEqual(items.map(i => i.name), ['Setup.exe'])
    assert.equal(await read(items[0].ref), 'original')
    assert(!JSON.stringify(items).includes(original))
  }
  const parent = (await folders()).items[0]
  assert.deepEqual((await folders(parent.ref)).items.map(i => i.name), ['Setup.exe'])
  const [item] = (await list({ query: 'setup.exe' })).items
  for (const change of [{ archived: false }, { sensitive: true }, { missing: true }]) {
    db.prepare('UPDATE files SET meta=? WHERE id=?').run(JSON.stringify({ ...copy, ...change }), copy.id)
    await assert.rejects(read(item.ref), { status: 404 })
    assert.deepEqual((await list()).items, [])
  }
})

test('opaque references and directory navigation are scoped to a live personal grant', async t => {
  const { catalog, device, folder, inbox, add, list, folders, read } = fixture(t)
  add('first.json')
  mkdirSync(join(folder, '内层'))
  writeFileSync(join(folder, '内层', 'data.csv'), 'internal')
  writeFileSync(join(inbox, 'hello.md'), 'from phone')
  const { items: [home, uploads] } = await folders()
  assert(home.folder && uploads.folder)
  const { items: [child, file] } = await folders(home.ref)
  assert(child.folder)
  assert.equal(await read(file.ref), 'original')
  assert.equal(await read((await folders(child.ref)).items[0].ref), 'internal')
  assert.equal(await read((await folders(uploads.ref)).items[0].ref), 'from phone')
  assert.deepEqual((await folders(home.ref, { kind: '代码', query: 'FIRST' })).items, [file])
  await assert.rejects(read(home.ref), { status: 404 })
  await assert.rejects(read(join(folder, 'first.json')), { status: 404 })
  await assert.rejects(folders('../'), { status: 404 })
  await assert.rejects(folders(file.ref), { status: 404 })
  await assert.rejects(catalog.open({ ...device }, file.ref), { status: 404 })
  for (const bad of [{ revoked: true }, { guest: true }, { projects: ['/one'] }, { files: undefined }]) {
    await assert.rejects(catalog.list({ ...device, ...bad }, {}), { status: 403 })
    await assert.rejects(catalog.open({ ...device, ...bad }, file.ref), { status: 403 })
  }
  catalog.revoke(device)
  await assert.rejects(read(file.ref), { status: 404 })
  const before = (await list()).items[0]
  device.files.version = 'new-grant'
  await assert.rejects(read(before.ref), { status: 404 })
  const { items: [library] } = await list()
  device.files.library = false
  await assert.rejects(read(library.ref), { status: 404 })
  await assert.rejects(list(), { status: 403 })
  const fresh = (await folders()).items[0]
  device.files.folders = []
  await assert.rejects(folders(fresh.ref), { status: 404 })
})

test('sensitive index entries, secrets, temporary files, symbolic links and hard links stay hidden in both views', async t => {
  const { root, folder, add, list, folders } = fixture(t)
  add('OK.txt')
  add('被标记.pdf', { sensitive: true })
  add('已归档.txt', { original: join(root, 'api-key.txt') })
  for (const name of ['.env', 'id_ed25519', 'secret.txt', '私钥.docx', 'customer.p12', 'c.ini',
    'safe.md.download', 'credentials.csv', '测试.token.json', 'config.yml', '~$document.docx']) {
    assert(isSensitiveFile(name))
    add(name)
  }
  const linked = add('external.txt')
  linkSync(linked.path, join(root, 'another.txt'))
  const symlink = add('link.txt')
  renameSync(symlink.path, join(root, 'outside'))
  symlinkSync(join(root, 'outside'), symlink.path)
  symlinkSync(root, join(folder, 'child'))
  mkdirSync(join(folder, '.hidden'))
  assert.deepEqual((await list()).items.map(i => i.name), ['OK.txt'])
  assert.deepEqual((await folders((await folders()).items[0].ref)).items.map(i => i.name), ['OK.txt'])
})

test('download revalidates live file, parent, library membership and sensitivity after listing', async t => {
  const { db, folder, root, add, list, folders, read } = fixture(t)
  const meta = add('visible.txt')
  const { items: [library] } = await list()
  const { items: [parent] } = await folders()
  const { items: [child] } = await folders(parent.ref)
  db.prepare('UPDATE files SET meta=?').run(JSON.stringify({ ...meta, sensitive: true }))
  await assert.rejects(read(library.ref), { status: 404 })
  await assert.rejects(read(child.ref), { status: 404 })
  db.exec('DELETE FROM files')
  await assert.rejects(read(library.ref), { status: 404 })
  await assert.rejects(read(child.ref), { status: 404 })
  const before = (await folders(parent.ref)).items[0]
  renameSync(meta.path, join(root, 'moved'))
  writeFileSync(meta.path, 'replaced')
  await assert.rejects(read(before.ref), { status: 404 })
  const replacement = (await folders(parent.ref)).items[0]
  renameSync(folder, join(root, 'moved-folder'))
  symlinkSync(join(root, 'moved-folder'), folder)
  await assert.rejects(folders(parent.ref), { status: 404 })
  await assert.rejects(read(replacement.ref), { status: 404 })
})

test('missing database permits explicit folder grants, with safe pagination and invalid filters rejected', async t => {
  const { catalog, root, add, list, folders } = fixture(t)
  for (let i = 0; i < 127; i++) add(i + '.md', { sensitive: i % 17 === 0 })
  const page = await list()
  assert.equal(page.items.length, 60)
  const all = page.items.concat((await list({ offset: page.next })).items)
  assert.equal(new Set(all.map(i => i.name)).size, 119)
  for (const args of [{ offset: -1 }, { query: {} }, { kind: 'none' }, { view: 'folders/../' }]) {
    await assert.rejects(list(args), { status: 400 })
  }
  catalog.db = join(root, 'missing.sqlite')
  assert.deepEqual((await list()).items, [])
  const home = (await folders()).items[0]
  const first = await folders(home.ref)
  const second = await folders(home.ref, { offset: first.next })
  const third = await folders(home.ref, { offset: second.next })
  assert.equal(new Set([...first.items, ...second.items, ...third.items].map(i => i.name)).size, 127)
  assert.equal(third.next, undefined)
})

test('inbox search is immediate, scoped to its grant, and never overrides the desktop index', async t => {
  const { root, inbox, add, db, device, list, read, folders } = fixture(t)
  const file = join(inbox, '手机行程.PDF')
  writeFileSync(file, 'from phone')
  writeFileSync(join(inbox, '.upload-incomplete'), 'hidden')
  writeFileSync(join(inbox, 'secret.txt'), 'hidden')
  symlinkSync(file, join(inbox, 'shortcut.pdf'))
  writeFileSync(join(inbox, 'linked.pdf'), 'hidden')
  linkSync(join(inbox, 'linked.pdf'), join(root, 'second.pdf'))
  mkdirSync(join(inbox, 'sub'))
  writeFileSync(join(inbox, 'sub', '手机行程2.pdf'), 'nested')
  const search = { query: '手机 pdf', kind: '文档' }
  const { items } = await list(search)
  assert.deepEqual(items.map(i => i.name), ['手机行程.PDF'])
  assert(items[0].inbox)
  assert.equal(await read(items[0].ref), 'from phone')
  assert.deepEqual((await list()).items, items)
  assert.deepEqual((await folders('', search)).items, items)
  assert.deepEqual((await list({ kind: '图片' })).items, [])
  for (const view of ['favorite', 'temporary', 'archive']) assert.deepEqual((await list({ view })).items, [])

  device.files.upload = false
  assert.deepEqual((await list(search)).items, [])
  assert.deepEqual((await folders('', search)).items, [])
  await assert.rejects(read(items[0].ref), { status: 404 })
  device.files.upload = true
  const pending = list()
  device.files.version = 'changed'
  await assert.rejects(pending, { status: 404 })

  const meta = add('../收件夹/手机行程.PDF', { project: '春游' })
  assert.deepEqual((await list()).items.map(i => i.project), ['春游'])
  assert.equal((await list({ query: '春游' })).items.length, 1)
  const hit = (await list(search)).items[0]
  db.prepare('UPDATE files SET meta=?').run(JSON.stringify({ ...meta, sensitive: true }))
  assert.deepEqual((await list()).items, [])
  assert.deepEqual((await folders('', search)).items, [])
  await assert.rejects(read(hit.ref), { status: 404 })
})

test('recent pages merge inbox and indexed files by time without gaps or duplicates', async t => {
  const { inbox, add, list } = fixture(t)
  for (let i = 0; i < 66; i++) {
    writeFileSync(join(inbox, '合同-' + i + '.pdf'), 'upload')
    add('合同-本地-' + i + '.pdf', { used: i < 33 ? 1 : Date.now() + 60000 })
  }
  const all = []
  let offset = 0
  do {
    const page = await list({ offset, query: '合同', kind: '文档' })
    all.push(...page.items)
    offset = page.next
  } while (offset && all.length < 150)
  assert.equal(all.length, 132)
  assert.equal(new Set(all.map(i => i.name)).size, 132)
  assert(all.slice(33, 99).every(i => i.inbox))
})

test('Mac indexing cannot share inbox files through library-only grants', async t => {
  const { add, list, read, device } = fixture(t)
  add('普通资料.pdf')
  add('../收件夹/上传资料.pdf', { source: '手动修改来源', favorite: true })
  const hit = (await list({ query: '上传' })).items[0]
  assert(hit.inbox)
  assert.equal(await read(hit.ref), 'original')
  device.files.upload = false
  assert.deepEqual((await list()).items.map(item => item.name), ['普通资料.pdf'])
  assert.deepEqual((await list({ view: 'favorite' })).items, [])
  await assert.rejects(read(hit.ref), { status: 404 })
})

test('staged phone images appear immediately, survive indexing once and respect tray removal', async t => {
  const { inbox, index, list, db, device } = fixture(t)
  const transfers = new FileTransfers({ inbox, db: index })
  t.after(() => transfers.close())
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
  const upload = (props = {}) => transfers.upload(device, {
    temporary: true, name: '截图.PNG', size: Buffer.from(png, 'base64').length, offset: 0, data: png, ...props,
  }, () => {})
  const tray = async () => (await list({ view: 'temporary' })).items
  device.files.library = false
  assert.throws(() => upload(), { status: 403 })
  device.files.library = true
  assert.throws(() => upload({ name: 'notes.pdf' }), { status: 400 })
  assert(upload({ temporary: false }).done)
  assert.equal((await tray()).length, 0)
  const first = upload(), second = upload()
  assert(first.done && second.done)
  const items = await tray()
  assert.equal(items.length, 2)
  assert.deepEqual(items.map(item => item.name).sort(), [first.name, second.name].sort())
  assert.notEqual(items[0].name, items[1].name)
  const name = items[0].name
  assert.match(name, /^手机截图-\d{8}-\d{6}-[a-f0-9]{12}\.png$/)
  const path = join(inbox, name)
  const meta = { id: 1, name, path, sensitive: false, temporary: true }
  db.prepare('INSERT INTO files VALUES(?,?,?)').run(1, path, JSON.stringify(meta))
  assert.equal((await tray()).length, 2)
  device.files.upload = false
  assert.equal((await tray()).length, 0)
  device.files.upload = true
  db.prepare('UPDATE files SET meta=?').run(JSON.stringify({ ...meta, temporary: false }))
  assert.deepEqual((await tray()).map(i => i.name), [items[1].name])
  db.exec('CREATE TABLE ignored(path TEXT PRIMARY KEY); INSERT INTO ignored SELECT path FROM files; DELETE FROM files')
  assert.equal((await tray()).length, 1)
})

test('an upload cannot switch into screenshot staging between chunks', t => {
  const { inbox, index, device } = fixture(t)
  const transfers = new FileTransfers({ inbox, db: index })
  t.after(() => transfers.close())
  const chunk = 512 * 1024
  const base = { name: '截图.png', size: chunk + 1 }
  const { token } = transfers.upload(device, { ...base, offset: 0, data: Buffer.alloc(chunk).toString('base64') }, () => {})
  const last = { ...base, token, offset: chunk, data: 'AA==' }
  assert.throws(() => transfers.upload(device, { ...last, temporary: true }, () => {}), { status: 409 })
  assert(transfers.upload(device, last, () => {}).done)
})
