import { createHmac, randomBytes } from 'node:crypto'
import { constants, lstatSync, realpathSync } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, normalize } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { check, Problem } from './messages.mjs'

const hubIndex = join(homedir(), 'Library/Application Support/com.yisheng.app/filehub/index.sqlite')
const missing = '文件不存在、已变化或未授权，请刷新列表'
const unavailable = '暂时无法读取文件库，请在 Mac 上检查文件库'
const pageSize = 60
const sections = new Map([['recent', ''], ['favorite', 'favorite'], ['temporary', 'temporary'], ['archive', 'archived']])
const types = {
  文档: 'pdf txt doc docx ppt pptx md rtf pages odt',
  表格: 'xls xlsx csv numbers tsv ods',
  图片: 'png jpg jpeg webp heic heif avif tif gif bmp svg',
  视频: 'mp4 mov mkv avi webm m4v',
  音频: 'mp3 wav aac flac m4a',
  压缩包: 'zip tar gz rar 7z dmg apk pkg jar',
  代码: 'rs py c js jsx ts tsx java json sql xml html css sh go swift',
  其他: '',
}
const byExtension = new Map(Object.entries(types).flatMap(([kind, extensions]) =>
  extensions.split(' ').map(ext => [ext, kind])))
const fold = text => text.normalize('NFKC').toLowerCase()
const absolute = path => process.platform === 'darwin' ? path.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1') : path

// Match filehub/analysis.rs and the hidden/temporary entries skipped by the
// desktop indexer. Explicit folder grants cannot bypass these exclusions.
const privateName = /(?:^|[/\\._-])(?:env|ssh|aws|gnupg|kube|netrc|npmrc|pypirc|secrets?|credentials?|passwords?|passwd|tokens?|auth|keystore|keychains?|config|settings|appsettings|application|id_rsa|id_ed25519|id_ecdsa|id_dsa|private[_-]?key|api[_-]?key)(?:[/\\._-]|$)|密码|私钥|密钥|令牌|登录凭证|证书|验证码/i
const blockedExt = /\.(?:pem|p12|pfx|key|keychain-db|kdbx|jks|crt|cer|der|csr|gpg|asc|ovpn|conf|ini|env|toml|ya?ml|properties|plist|mobileprovision|config|part|download|crdownload|tmp|app|photoslibrary|sqlite(?:3)?(?:-wal|-shm)?|db)$/i
const skippedDirectory = /^(?:node_modules|target|__pycache__|caches|deriveddata|vendor|library)$/
export function isSensitiveFile(path) {
  return excluded(path, false)
}

// An archive is a separate copy. Its original directory is never opened, but
// sensitive names, hidden paths and blocked extensions still apply to both.
function excluded(path, archivedSource) {
  if (typeof path !== 'string' || !path || /[\0-\x1f\x7f\\\u202a-\u202e\u2066-\u2069]/.test(path)) return true
  path = fold(path)
  return privateName.test(path) || path.split('/').some(p => p.startsWith('.') || p.startsWith('~$') ||
    (!archivedSource && skippedDirectory.test(p)) || blockedExt.test(p))
}

function cleanPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path ||
      path.endsWith('/') || path === homedir() || isSensitiveFile(path)) return
  return absolute(path)
}

function stamp(s, folder) {
  if (!s || s.uid !== BigInt(process.getuid())) return
  if (folder) return s.isDirectory() ? [s.dev, s.ino, s.birthtimeNs].join(':') : undefined
  if (s.isFile() && s.nlink === 1n) return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
}

function inspect(path, folder) {
  try {
    if (realpathSync.native(path) !== path) return
    const stat = lstatSync(path, { bigint: true })
    const version = stamp(stat, folder)
    if (version) return { version, size: folder ? 0 : Number(stat.size), modified: Number(stat.mtimeNs / 1000000n) }
  } catch { /* removed, protected, or not local */ }
}

function withIndex(file, operation) {
  let db
  try {
    if (lstatSync(file, { throwIfNoEntry: false })) {
      check(inspect(absolute(file), false), unavailable, 503)
      db = new DatabaseSync(file, { readOnly: true })
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=100; BEGIN')
    }
    return operation(db)
  } catch (e) {
    throw e instanceof Problem ? e : new Problem(unavailable, 503)
  } finally { db?.close() }
}

// Never search notes, excerpts or summaries. Only send a project label, not
// a path, even if the desktop user entered an absolute path as the label.
const label = s => typeof s === 'string' && !/[/\\\0-\x1f]/.test(s) ? s.trim().slice(0, 120) : ''
function visible(row) {
  if (typeof row?.meta !== 'string' || !Number.isSafeInteger(row.id) || row.id < 1) return
  let meta
  try { meta = JSON.parse(row.meta) } catch { return }
  if (meta?.path !== row.path || meta.id !== row.id || meta.missing || meta.sensitive !== false ||
      (meta.original && excluded(meta.original, meta.archived === true))) return
  return meta
}

function* library(db, section, offset, inbox, canUpload) {
  if (!db) return
  // References belong in Archive but still open the original under the
  // stricter source rules in visible(). Section keys come only from sections.
  const filter = section === 'archived'
    ? " AND (json_extract(meta,'$.archived')=1 OR json_type(meta,'$.referenced')='true')"
    : section ? " AND json_extract(meta,'$." + section + "')=1" : ''
  const rows = db.prepare('SELECT id,path,meta FROM files WHERE json_valid(meta)' +
    filter +
    " ORDER BY max(coalesce(json_extract(meta,'$.used'),0), coalesce(json_extract(meta,'$.modified'),0)," +
    " coalesce(json_extract(meta,'$.added'),0)) DESC, id DESC LIMIT -1 OFFSET ?")
  for (const row of rows.iterate(offset)) {
    const meta = visible(row)
    const path = meta && cleanPath(row.path)
    // Desktop discovery must not turn a library-only grant into inbox access.
    const inInbox = !!path && dirname(path) === inbox
    if (path && (!inInbox || canUpload)) yield { path, id: row.id, indexed: row.path,
      inbox: inInbox, project: label(meta.project),
      time: Math.max(meta.used ?? 0, meta.modified ?? 0, meta.added ?? 0),
      related: Array.isArray(meta.relatedProjects) ? meta.relatedProjects.map(label) : [] }
    else yield undefined
  }
}

// A file marked sensitive in the desktop index stays hidden when browsing
// its parent, even if the device was granted that folder separately.
function lookup(db) {
  const stmt = db?.prepare('SELECT id,path,meta FROM files WHERE path=?')
  return path => {
    const row = stmt?.get(path)
    return !row ? 0 : visible(row)?.id
  }
}

// The upload service publishes files in one dedicated directory, independently
// of desktop indexing. Read just that level, including uploads from older runs.
async function inboxFiles(dir) {
  const version = inspect(dir, true)?.version
  if (!version) return []
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) }
  catch { return [] }
  const files = []
  for (let i = 0; i < entries.length; i += 32) {
    await Promise.all(entries.slice(i, i + 32).map(async entry => {
      if (!entry.isFile() || isSensitiveFile(entry.name)) return
      const path = join(dir, entry.name)
      const stat = await lstat(path).catch(() => null)
      if (stat?.isFile()) files.push({ path, time: Math.floor(stat.mtimeMs), inbox: true })
    }))
  }
  if (inspect(dir, true)?.version !== version) return []
  return files.sort((a, b) => b.time - a.time || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

// Reserved by FileTransfers. The Mac checks this only at first import.
export const stagedScreenshot = /^手机截图-\d{8}-\d{6}-[a-f0-9]{12}\.(?:png|jpe?g|webp|heic|heif)$/

function* merged(db, uploads, offset, indexed, inbox, section) {
  // Only supplement the index. A row marked private or missing must never
  // reappear via the inbox, and indexed files keep their project metadata.
  const ignored = section === 'temporary' && db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ignored'").get()
    ? db.prepare('SELECT 1 FROM ignored WHERE path=?') : null
  const extra = uploads.filter(item => indexed(item.path) === 0 && !ignored?.get(item.path))
  if (!extra.length) return yield* library(db, section, offset, inbox, true)
  let i = 0
  let cursor = 0
  for (const row of library(db, section, 0, inbox, true)) {
    while (row && i < extra.length && extra[i].time >= row.time) {
      const file = extra[i++]
      if (cursor++ >= offset) yield file
    }
    if (cursor++ >= offset) yield row
  }
  yield* extra.slice(i + Math.max(0, offset - cursor))
}

function grant(device) {
  const files = device?.files
  check(files && !device.revoked && !device.guest && Array.isArray(device.projects) && device.projects.length === 0 &&
    Array.isArray(files.folders) && (files.library === true || files.folders.length || files.upload === true),
    '未授权文件访问', 403)
  return JSON.stringify([device.id, files.version, files.library, files.folders, files.upload, device.readOnly])
}

function select(candidates, criteria, allowed, remember) {
  const { offset, terms, kind } = criteria
  const items = []
  let cursor = offset
  for (const item of candidates) {
    const next = cursor++
    if (!item) continue
    const { path, folder, project, related = [] } = item
    const name = basename(path)
    const category = folder ? '文件夹' : byExtension.get(extname(path).slice(1).toLowerCase()) ?? '其他'
    if (kind && kind !== category) continue
    const text = fold([name, category, project, ...related].join(' '))
    if (!terms.every(term => text.includes(term))) continue
    const info = inspect(path, folder)
    if (!info) continue
    const id = folder ? 0 : item.id ?? allowed(path)
    if (id === undefined) continue
    if (items.length === pageSize) return { items, next }
    const ref = remember({ path, folder, id, indexed: item.indexed ?? path, version: info.version })
    items.push({ ref, name, kind: category, size: info.size, modified: info.modified,
      ...(folder && { folder: true }), ...(project && { project }), ...(item.inbox && { inbox: true }) })
  }
  return { items }
}

export class FileCatalog {
  #grants = new WeakMap()

  constructor({ db = hubIndex, inbox } = {}) {
    this.db = db
    this.inbox = inbox
  }

  revoke(device) { this.#grants.delete(device) }

  #access(device) {
    const policy = grant(device)
    let state = this.#grants.get(device)
    if (state?.policy !== policy) {
      state = { policy, refs: new Map(), key: randomBytes(32) }
      this.#grants.set(device, state)
    }
    return state
  }

  #remember(state, item) {
    const ref = createHmac('sha256', state.key).update(JSON.stringify(item)).digest('base64url')
    state.refs.delete(ref)
    state.refs.set(ref, item)
    if (state.refs.size > 4096) state.refs.delete(state.refs.keys().next().value)
    return ref
  }

  // This scope is held only by the local gateway. Never install it on the
  // paired device or accept it as a listing/upload permission.
  offer(path, id) {
    check(cleanPath(path) === path && dirname(path) !== this.inbox &&
      Number.isSafeInteger(id) && id > 0 && withIndex(this.db, db => lookup(db)(path)) === id, missing, 404)
    const scope = { projects: [], files: { library: true, folders: [] } }
    const state = this.#access(scope)
    const [item] = select([{ path, id }], { terms: [], offset: 0 }, null,
      entry => this.#remember(state, entry)).items
    check(item, missing, 404)
    check(item.size <= 512 * 1024 * 1024, '单个文件最多下载 512 MB', 413)
    return { scope, item }
  }

  async list(device, { view = 'recent', folder = '', query = '', kind = '', offset = 0 } = {}) {
    const state = this.#access(device)
    check((sections.has(view) || view === 'folders') && typeof query === 'string' && query.length <= 256 &&
      typeof folder === 'string' && (!folder || view === 'folders') &&
      typeof kind === 'string' && (!kind || Object.hasOwn(types, kind)) &&
      Number.isSafeInteger(offset) && offset >= 0, '无效的文件筛选条件')
    const criteria = { terms: fold(query).trim().split(/\s+/), kind, offset }
    const remember = item => this.#remember(state, item)
    const { files } = device
    const inboxPath = cleanPath(this.inbox)
    const inbox = files.upload === true && !device.readOnly && inboxPath
    if (view !== 'folders') check(files.library === true, '未授权文件库', 403)
    const searchRoots = view === 'folders' && !folder && (query.trim() || kind)
    const uploads = inbox && (view === 'recent' || view === 'temporary' || searchRoots) ? await inboxFiles(inbox) : []
    check(this.#access(device) === state, missing, 404)
    if ((view === 'recent' || view === 'temporary') && uploads.length) {
      return withIndex(this.db, db => {
        const indexed = lookup(db)
        const pending = view === 'temporary' ? uploads.filter(item => stagedScreenshot.test(basename(item.path))) : uploads
        return select(merged(db, pending, offset, indexed, inbox, sections.get(view)), criteria, indexed, remember)
      })
    }
    if (view !== 'folders') {
      return withIndex(this.db, db => {
        const rows = library(db, sections.get(view), offset, inboxPath, !!inbox)
        return select(rows, criteria, null, remember)
      })
    }
    if (!folder) {
      const roots = new Set(files.folders.map(cleanPath).filter(Boolean))
      if (inbox) roots.add(inbox)
      const candidates = [...roots].map(path => ({ path, folder: true }))
      if (!uploads.length) return select(candidates.slice(offset), criteria, null, remember)
      return withIndex(this.db, db => select([...candidates, ...uploads].slice(offset), criteria, lookup(db), remember))
    }

    const parent = state.refs.get(folder)
    const available = () => parent?.folder && inspect(parent.path, true)?.version === parent.version
    check(available(), missing, 404)
    let entries
    try { entries = await readdir(parent.path, { withFileTypes: true }) }
    catch { throw new Problem(missing, 404) }
    check(this.#access(device) === state && available(), missing, 404)
    const sorted = entries.filter(e => (e.isFile() || e.isDirectory()) && !isSensitiveFile(e.name))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, 'zh-CN'))
    const children = function* () {
      for (let i = offset; i < sorted.length; i++) {
        const entry = sorted[i]
        yield { path: join(parent.path, entry.name), folder: entry.isDirectory() }
      }
    }
    const page = withIndex(this.db, db => select(children(), criteria, lookup(db), remember))
    check(available(), missing, 404)
    return page
  }

  // A reference grants no path access of its own. Recheck the exact grant,
  // the live index row (including sensitivity), and both the opened descriptor
  // and canonical path. The caller owns the descriptor only after all checks.
  async open(device, ref) {
    const state = this.#access(device)
    const item = state.refs.get(ref)
    check(item && !item.folder && inspect(item.path, false)?.version === item.version, missing, 404)
    let handle
    try {
      handle = await open(item.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const stat = await handle.stat({ bigint: true })
      check(stamp(stat, false) === item.version && this.#access(device) === state, missing, 404)
      const info = inspect(item.path, false)
      check(info?.version === item.version, missing, 404)
      withIndex(this.db, db => {
        if (item.id) {
          const row = db?.prepare('SELECT id,path,meta FROM files WHERE id=? AND path=?').get(item.id, item.indexed)
          check(visible(row), missing, 404)
        } else check(lookup(db)(item.path) !== undefined, missing, 404)
      })
      return { handle, name: basename(item.path), size: info.size, modified: info.modified }
    } catch (e) {
      await handle?.close().catch(() => {})
      throw e instanceof Problem ? e : new Problem(missing, 404)
    }
  }
}
