import { createHmac, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import { check, Problem } from './messages.mjs'
import { codexHome } from './protocol.mjs'

const missing = '图片不存在或不可访问'
const maxBytes = 12 * 1024 * 1024
const absolute = path => process.platform === 'darwin' ? path.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1') : path

function localImage(source, thread) {
  let path
  try { path = decodeURIComponent(source.trim().replace(/^file:\/\/(?=\/)/i, '')) }
  catch { return }
  if (!/\.(png|jpe?g|webp|gif)$/i.test(path) || /[\0-\x1f\\]/.test(path) || path.startsWith('//') ||
      /^[a-z][\w+.-]*:/i.test(path) || path.split('/').includes('..') || !isAbsolute(thread.cwd)) return
  path = absolute(resolve(thread.cwd, path))
  const roots = [thread.cwd, thread.projectCwd, tmpdir(), '/tmp']
  if (!thread.id.startsWith('wb:')) {
    for (const dir of ['visualizations', 'generated_images']) {
      const root = join(codexHome, dir)
      if (path.startsWith(root + sep) && path.slice(root.length + 1).split(sep).includes(thread.id)) roots.push(root)
    }
  }
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue
    const base = absolute(resolve(root))
    if (base === sep || base === homedir() || !path.startsWith(base + sep)) continue
    if (path.slice(base.length + 1).split(sep).some(part => part.startsWith('.') && part !== '.playwright-mcp')) continue
    return path
  }
}

// Accept explicit Markdown links, inline paths and standalone absolute paths.
// Never interpret user messages, command output or fenced examples as files.
const links = /!?\[([^\]\n]{0,250})\]\(\s*(?:<([^>]{1,2048})>|([^<>\[\]\n]{1,2048}?\.(?:png|jpe?g|webp|gif)))\s*(?:"[^"]*")?\s*\)|\x60([^\x60]{1,2048})\x60|^\s*(\/[^<>]{1,2048}?)\s*$/gi
function candidates(item, thread) {
  const files = new Map()
  if (item.kind !== 'assistant' || !/\.(png|jpe?g|webp|gif)\b/i.test(item.text)) return files
  let fence
  for (const line of item.text.split('\n')) {
    const marker = line.match(/^\s*(\x60{3}|~~~)/)?.[1]
    if (marker) {
      if (!fence || fence === marker) fence = fence ? undefined : marker
      continue
    }
    if (fence) continue
    for (const match of line.matchAll(links)) {
      const path = localImage(match[2] ?? match[3] ?? match[4] ?? match[5], thread)
      if (!path || files.has(path)) continue
      files.set(path, match[1]?.trim().slice(0, 120) || basename(path).slice(0, 120))
      if (files.size === 10) return files
    }
  }
  return files
}

function imageType(data) {
  if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
  if (data.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg'
  if (/^GIF8[79]a$/.test(data.toString('latin1', 0, 6))) return 'image/gif'
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
}

async function readImage(path) {
  let file
  try {
    if (await realpath(path) !== path) throw Error()
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes ||
        info.uid !== process.getuid() || await realpath(path) !== path) throw Error()
    const current = await stat(path)
    if (current.dev !== info.dev || current.ino !== info.ino) throw Error()
    const data = Buffer.alloc(info.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset)
      if (!bytesRead) throw Error()
      offset += bytesRead
    }
    const type = imageType(data)
    if (type) return { data, type }
  } catch { /* Do not disclose the filesystem or paths in failures. */ }
  finally { await file?.close() }
  throw new Problem(missing, 404)
}

export class ReplyImages {
  #secret = randomBytes(32)
  #devices = new WeakMap()

  #ref(device, thread, item, path) {
    return createHmac('sha256', this.#secret).update(JSON.stringify([device.id, thread.id, item.id, path])).digest('base64url')
  }

  attach(device, page, cursor) {
    if (device.guest || device.readOnly || device.projects.length) return page
    const index = this.#devices.get(device) ?? new Map()
    this.#devices.set(device, index)
    const items = page.items.map(item => {
      const images = []
      for (const [path, alt] of candidates(item, page.thread)) {
        const ref = this.#ref(device, page.thread, item, path)
        index.delete(ref)
        index.set(ref, { id: page.thread.id, itemId: item.id, cursor })
        if (index.size > 1024) index.delete(index.keys().next().value)
        images.push({ ref, alt })
      }
      return images.length ? { ...item, images } : item
    })
    return { ...page, items }
  }

  async read(device, ref, authorize) {
    const record = this.#devices.get(device)?.get(ref)
    check(record && !device.guest && !device.readOnly && !device.projects.length, missing, 404)
    const { id, itemId, cursor } = record
    // Reauthorize through the provider, including for older pages and WorkBuddy.
    const page = await authorize(id).history(device, id, cursor)
    authorize(id)
    const item = page.items.find(i => i.id === itemId)
    if (item) for (const path of candidates(item, page.thread).keys()) {
      if (this.#ref(device, page.thread, item, path) !== ref) continue
      const result = await readImage(path)
      authorize(id)
      return result
    }
    throw new Problem(missing, 404)
  }
}
