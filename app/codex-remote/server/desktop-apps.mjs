import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const roots = [
  '/Applications', join(homedir(), 'Applications'), '/System/Applications',
  '/System/Applications/Utilities', '/Applications/Utilities',
]
const finder = '/System/Library/CoreServices/Finder.app'

// Enumerate only the top level of known application directories. Do not
// follow aliases into documents, network shares or application helpers.
async function* installed() {
  yield finder
  // Newer macOS exposes Safari as an alias to a read-only system bundle.
  // Use that exact bundle rather than following aliases in /Applications.
  yield '/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app'
  for (const root of roots) {
    const files = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const file of files) {
      if (file.isDirectory() && !file.name.startsWith('.') && /\.app$/i.test(file.name)) {
        yield join(root, file.name)
      }
    }
  }
}

async function inspect(path) {
  try {
    if (!/\.app$/i.test(path) || await realpath(path) !== path) return
    const stat = await lstat(path)
    if (!stat.isDirectory()) return
    const info = join(path, 'Contents', 'Info.plist')
    if (await realpath(info) !== info || !(await lstat(info)).isFile()) return
    return stat.dev + ':' + stat.ino
  } catch {
    // Deleted, updating or inaccessible applications are not actionable.
  }
}

// Binding the application argument explicitly prevents treating a document,
// URL or executable as an open target. No shell and no caller-supplied args.
const launch = path => execute('/usr/bin/open', ['-a', path], { timeout: 5000, maxBuffer: 16384 })

// State belongs to exactly one authenticated desktop transport. IDs are
// stable for local favorites but only this session's actual list is valid.
export function desktopApps(active, enumerate = installed, open = launch) {
  let catalog = new Map(), busy = false, nextOpen = 0, cached, refresh = 0
  return async msg => {
    const { type, id } = msg
    const failure = reason => type === 'openApp'
      ? { type, ok: false, reason, id: typeof id === 'string' && /^[\w-]{22}$/.test(id) ? id : '' }
      : { type, ok: false, reason }
    if (!active()) return
    if (busy) return failure('busy')
    busy = true
    try {
      if (type === 'apps') {
        if (cached && performance.now() < refresh) return cached
        const items = [], next = new Map()
        let more = false, bytes = 0
        for await (const path of enumerate()) {
          if (!active()) return
          const name = basename(path).slice(0, -4).normalize('NFC')
          if (!name.trim() || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)) continue
          const key = createHash('sha256').update(path).digest('base64url').slice(0, 22)
          if (next.has(key)) continue
          const identity = await inspect(path)
          if (!identity) continue
          const item = { id: key, name }
          bytes += Buffer.byteLength(JSON.stringify(item)) + 1
          if (items.length >= 128 || bytes > 15500) { more = true; break }
          next.set(key, { path, identity })
          items.push(item)
        }
        if (!active()) return
        catalog = next
        refresh = performance.now() + 10000
        cached = { type, ok: true, items, more }
        return cached
      }
      const item = catalog.get(id)
      if (type !== 'openApp' || !item || Object.keys(msg).length !== 2) return failure('invalid')
      if (performance.now() < nextOpen) return failure('busy')
      if (await inspect(item.path) !== item.identity) {
        catalog.delete(id)
        cached = undefined
        return failure('unavailable')
      }
      if (!active()) return
      nextOpen = performance.now() + 500
      await open(item.path)
      return { type, id, ok: true }
    } catch {
      return failure('unavailable')
    } finally {
      busy = false
    }
  }
}
