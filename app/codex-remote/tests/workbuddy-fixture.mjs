import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { workBuddySource } from '../server/workbuddy-catalog.mjs'

export const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
const input = text => ({ type: 'input_text', text })
export const question = (sessionId, ...texts) => ({ type: 'message', role: 'user', sessionId, content: texts.map(input) })

export function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'workbuddy-catalog-'))
  const workspace = join(home, '中文项目')
  const db = new DatabaseSync(join(home, 'workbuddy.db'))
  t.after(() => { db.close(); rmSync(home, { recursive: true, force: true }) })
  db.exec(`
    CREATE TABLE spaces(id TEXT PRIMARY KEY, user_id TEXT DEFAULT 'test-owner', name TEXT, primary_folder_path TEXT,
      create_folder_path TEXT, transport TEXT DEFAULT 'local', status TEXT DEFAULT 'active', deleted_at INTEGER DEFAULT -1);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT DEFAULT 'test-owner', title TEXT DEFAULT 'Old', custom_title TEXT,
      cwd TEXT, space_id TEXT, is_playground INTEGER DEFAULT 0, status TEXT DEFAULT 'completed',
      created_at INTEGER DEFAULT 10, updated_at INTEGER DEFAULT 20, last_activity_at INTEGER,
      transport TEXT DEFAULT 'local', is_background_automation INTEGER, visibility TEXT, deleted_at INTEGER,
      conversation_origin TEXT, group_id TEXT, source_mode TEXT);
  `)
  db.prepare("INSERT INTO spaces(id,name,create_folder_path) VALUES('s1','项目名',?)").run(workspace)
  const add = (cwd = workspace, space = 's1') => {
    const id = randomUUID()
    const dir = join(home, 'projects', cwd.slice(1).replaceAll('/', '-'))
    const file = join(dir, id + '.jsonl')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(dir, { recursive: true })
    db.prepare('INSERT INTO sessions(id,cwd,space_id,is_playground) VALUES(?,?,?,?)').run(id, cwd, space, space ? 0 : 1)
    writeFileSync(file, jsonl([question(id, 'Hello')]))
    return { id, file, threadId: 'wb:' + id, source: () => workBuddySource(home, 'wb:' + id) }
  }
  return { home, db, add, workspace }
}
