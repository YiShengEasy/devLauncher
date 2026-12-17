import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { isToolMarkup, readWorkBuddyCatalog, readWorkBuddyHistory, workBuddySource } from '../server/workbuddy-catalog.mjs'
import { fixture, jsonl, question } from './workbuddy-fixture.mjs'

const missing = { status: 404, message: '会话不存在或未授权' }

test('shows named spaces and groups independent chats, preserving their actual CLI cwd', t => {
  const { home, workspace, db, add } = fixture(t)
  const project = add()
  const nested = add(join(workspace, 'nested'))
  const loose = join(home, 'playground')
  add(join(loose, 'one'), null)
  add(join(loose, 'two'), null)
  db.prepare("UPDATE sessions SET custom_title='  Renamed ', last_activity_at=? WHERE id=?").run(Date.now() + 5000, project.id)
  const state = readWorkBuddyCatalog(home)
  assert.equal(state.threads.length, 4)
  assert.equal(state.projects.length, 2)
  assert.deepEqual(state.projects.find(p => p.cwd === workspace), { name: '项目名', cwd: workspace })
  assert.equal(state.threads.filter(t => t.projectCwd === loose).length, 2)
  assert.equal(state.threads[0].title, 'Renamed')
  assert.equal(state.threads[0].provider, 'workbuddy')
  assert.equal(state.threads[0].id, project.threadId)
  assert.equal(state.threads[0].control, 'direct')
  assert.doesNotMatch(JSON.stringify(state), /\.jsonl|test-owner/)
  const focused = readWorkBuddyCatalog(home, { threadId: nested.threadId })
  assert.equal(focused.threads.length, 1)
  assert.equal(focused.threads[0].cwd, join(workspace, 'nested'))
  assert.equal(focused.threads[0].projectCwd, workspace)
  assert.equal(focused.threads[0].updatedAt, Number(statSync(nested.file, { bigint: true }).mtimeNs / 1000000n))
})

test('a missing project stays read-only without using a same-named directory elsewhere', t => {
  const { home, add } = fixture(t)
  const cwd = join(home, 'one', 'same')
  const a = add(cwd, null)
  const b = add(join(home, 'two', 'same'), null)
  renameSync(dirname(cwd), dirname(cwd) + '-gone')
  writeFileSync(dirname(cwd), 'not a directory')
  assert.equal(a.source().thread.control, 'view')
  assert.equal(b.source().thread.control, 'direct')
  renameSync(a.file, join(dirname(b.file), a.id + '.jsonl'))
  assert.throws(a.source, missing)
  assert.equal(readWorkBuddyCatalog(home).threads.length, 1)
})

test('index filters apply equally to direct lookups and listings', t => {
  const { home, db, add } = fixture(t)
  for (const filter of ["transport='cloud'", 'deleted_at=42', "visibility='hidden'", 'is_background_automation=1',
    "conversation_origin='agents'", "source_mode='subagent'", "group_id='other'", "space_id='unknown'", "cwd='/a/../b'"]) {
    const { id, source } = add()
    db.prepare('UPDATE sessions SET ' + filter + ' WHERE id=?').run(id)
    assert.throws(source, missing)
  }
  const { source } = add()
  db.exec("UPDATE spaces SET status='archived'")
  assert.throws(source, missing)
  assert.deepEqual(readWorkBuddyCatalog(home), { projects: [], threads: [] })
  for (const invalid of [undefined, null, true, '../other', 'wb:../folder', 'wb:bad', 'wb:' + randomUUID() + '/src']) {
    assert.throws(() => workBuddySource(home, invalid), missing)
  }
})

test('refuses multi-user indexes and uncertain writer states', t => {
  const { home, db, add } = fixture(t)
  const { source } = add()
  for (const status of ['running', 'waiting', 'pending_approval', 'unrecognized']) {
    db.prepare('UPDATE sessions SET status=?').run(status)
    assert.equal(source().thread.control, 'view')
  }
  db.prepare("UPDATE sessions SET user_id='another' WHERE id=?").run(add().id)
  assert.throws(() => readWorkBuddyCatalog(home), { status: 409 })
  assert.throws(source, { status: 409 })
})

test('no implicit creation, project or transcript symlinks, hard links, or stale sources', t => {
  const { home, add } = fixture(t)
  const empty = join(home, 'empty')
  mkdirSync(empty)
  assert.deepEqual(readWorkBuddyCatalog(empty).threads, [])
  assert.deepEqual(readdirSync(empty), [])
  const { source, file } = add()
  const prior = source()
  renameSync(file, file + '.old')
  symlinkSync(file + '.old', file)
  assert.throws(source, missing)
  assert.throws(() => readWorkBuddyHistory(prior), { status: 409 })
  unlinkSync(file)
  linkSync(file + '.old', file)
  assert.throws(source, missing)
  unlinkSync(file + '.old')
  const folder = dirname(file)
  renameSync(folder, folder + '.old')
  symlinkSync(folder + '.old', folder)
  assert.throws(source, missing)
})

test('projects the user question and assistant output, never context, tools, or private reasoning', t => {
  const { add } = fixture(t)
  const { id, source, file } = add()
  const context = '<system-reminder data-role="user-context">SECRET</system-reminder>'
  const reply = { type: 'message', role: 'assistant', sessionId: id,
    content: [{ type: 'reasoning', text: 'SECRET' }, { type: 'output_text', text: '答复' }], providerData: 'SECRET' }
  writeFileSync(file, jsonl([
    { type: 'file-history-snapshot', snapshot: 'SECRET' },
    question(id, 'SECRET', context, '<user_query>第一问</user_query>'),
    { type: 'reasoning', content: 'SECRET' }, { type: 'tool_call', result: 'SECRET' },
    { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'SECRET' }] },
    reply, question(id, context + '\n<user_query>SECRET</user_query>' + context + '\n<user_query>第二问</user_query>'),
    question(id, context), question(id, context, 'SECRET'),
    { ...question(id, 'SECRET'), isMeta: true }, { ...question(id, 'SECRET'), isSidechain: true },
    question(id, 'CLI 的第三问'), reply,
  ]) + '{"type":"message"')
  const history = readWorkBuddyHistory(source())
  assert.equal(history.nextCursor, null)
  assert.deepEqual(history.items.map(x => x.text), ['第一问', '答复', '第二问', 'CLI 的第三问', '答复'])
  assert.doesNotMatch(JSON.stringify(history), /SECRET/)
})

const rawCall = '<tool_calls:6124c78e><tool_call:6124c78e>Read<arg_key:6124c78e>file_path</arg_key:6124c78e>' +
  '<arg_value:6124c78e>SECRET</arg_value:6124c78e></tool_call:6124c78e></tool_calls:6124c78e>'

test('recognizes tool protocol printed as text, preserving explanations and Markdown examples', () => {
  assert.equal(isToolMarkup(rawCall), true)
  assert.equal(isToolMarkup('我先检查一下。\n' + rawCall.replaceAll(':6124c78e', '') + '\n'), true)
  assert.equal(isToolMarkup('<tool_call>Read\n<arg_key>file_path</arg_key>'), true)
  assert.equal(isToolMarkup('<tool_call>{"name":"Read","arguments":{}}</tool_call>'), true)
  for (const answer of [undefined, '', '执行完毕', '标签 <tool_calls> 表示工具调用。', '示例 ' + rawCall + ' 表示读取文件。',
    '`' + rawCall + '`', '```xml\n' + rawCall + '\n```', '~~~xml\n' + rawCall + '\n~~~']) {
    assert.equal(isToolMarkup(answer), false)
  }
})

test('marks unexecuted assistant calls incomplete without exposing arguments or modifying the transcript', t => {
  const { add } = fixture(t)
  const { id, source, file } = add()
  const reply = (...parts) => ({ type: 'message', role: 'assistant', sessionId: id,
    content: parts.map(text => ({ type: 'output_text', text })) })
  const user = '请解释 <tool_call>Read</tool_call>'
  const transcript = jsonl([question(id, user), reply('我先读取文件。', rawCall.replace('SECRET', 'SECRET'.repeat(12000)))])
  writeFileSync(file, transcript)
  const { items } = readWorkBuddyHistory(source())
  assert.deepEqual(items[0], { id: 'wb-0', kind: 'user', text: user })
  assert.equal(items.at(-1).kind, 'info')
  assert.equal(items.at(-1).incomplete, true)
  assert.match(items.at(-1).text, /未实际执行/)
  assert.doesNotMatch(JSON.stringify(items), /SECRET|file_path|6124c78e/)
  assert.equal(readFileSync(file, 'utf8'), transcript)
  appendFileSync(file, jsonl([reply('最终答复')]))
  const next = readWorkBuddyHistory(source()).items
  assert.deepEqual(next.slice(0, -1), items)
  assert.equal(next.at(-1).kind, 'assistant')
  assert.equal(next.at(-1).incomplete, undefined)
})

test('oversized tool content is omitted without dropping either side of the conversation', t => {
  const { add } = fixture(t)
  const { id, source, file } = add()
  appendFileSync(file, jsonl([
    { type: 'function_call_output', result: 'x'.repeat(4 * 1024 * 1024) },
    question(id, '中文结尾'),
  ]).trimEnd())
  assert.deepEqual(readWorkBuddyHistory(source()).items.map(i => i.text), ['Hello', '中文结尾'])
})

test('rejects a mismatched record even when it is absent from the requested page', t => {
  const { add } = fixture(t)
  const { id, source, file } = add()
  const wrong = question(randomUUID(), 'unexpected')
  const right = question(id, 'expected')
  writeFileSync(file, jsonl([wrong, ...Array(60).fill(right)]))
  assert.throws(source, missing)
  writeFileSync(file, jsonl([right, wrong]))
  assert.throws(() => readWorkBuddyHistory(source()), missing)
})

test('append-stable history pages, UTF-8 chunk boundaries and version changes on file and DB edits', t => {
  const { db, add } = fixture(t)
  const { id, source, file } = add()
  const rows = Array.from({ length: 102 }, (_, n) => question(id, n + '题' + '茶'.repeat(n === 0 ? 30000 : 1353)))
  writeFileSync(file, jsonl(rows))
  const snapshot = source()
  const first = readWorkBuddyHistory(snapshot)
  assert.equal(first.items.length, 50)
  for (const cursor of ['abc', '0', '1', '-2', '99999999999999', '1e6']) {
    assert.throws(() => readWorkBuddyHistory(snapshot, cursor), { status: 400 })
  }
  appendFileSync(file, jsonl([question(id, 'new')]))
  assert.throws(() => readWorkBuddyHistory(snapshot), { status: 409 })
  const after = source()
  assert.notEqual(after.thread.writeVersion, snapshot.thread.writeVersion)
  const fresh = readWorkBuddyHistory(after)
  assert.deepEqual(fresh.items.slice(0, -1), first.items.slice(1))
  const second = readWorkBuddyHistory(after, first.nextCursor)
  const third = readWorkBuddyHistory(after, second.nextCursor)
  assert.equal(third.nextCursor, null)
  assert.deepEqual([...third.items, ...second.items, ...first.items].map(i => i.text), rows.map(r => r.content[0].text))
  db.exec('UPDATE sessions SET updated_at = updated_at + 1')
  assert.notEqual(after.thread.writeVersion, source().thread.writeVersion)
})
