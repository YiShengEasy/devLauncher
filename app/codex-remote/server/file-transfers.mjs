import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  realpathSync, unlinkSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { check, Problem } from './messages.mjs'
import { FileCatalog, isSensitiveFile, stagedScreenshot } from './file-catalog.mjs'

const chunk = 512 * 1024
const expired = '传输已过期或文件已改变，请刷新后重试'
const denied = '此设备没有文件访问权限'
const busy = '文件传输中，请稍后再试'
const storage = '无法写入专用收件夹，请检查 Mac 上的目录权限和磁盘空间'

function screenshotName(name, id) {
  const date = new Date()
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString()
  const time = local.slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  const file = `手机截图-${time}-${id.slice(-12)}${extname(name).toLowerCase()}`
  check(stagedScreenshot.test(file), '请选择 PNG、JPEG、WebP 或 HEIC 图片')
  return file
}

function checkInbox(path) {
  check(realpathSync.native(dirname(path)) === dirname(path), storage, 409)
  if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 })
  const stat = lstatSync(path)
  check(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o022) &&
    realpathSync.native(path) === path, storage, 409)
  return stat
}

function matches(fd, path) {
  const handle = fstatSync(fd)
  const named = lstatSync(path, { throwIfNoEntry: false })
  return named?.isFile() && named.ino === handle.ino && named.dev === handle.dev
}

export class FileTransfers {
  #uploads = new Map()
  #reads = new Map()

  constructor({ db, inbox = join(homedir(), 'Downloads', 'DevLauncher 收件夹') } = {}) {
    this.inbox = inbox
    this.catalog = new FileCatalog({ db, inbox })
  }

  prepareInbox() {
    try { checkInbox(this.inbox) } catch { throw new Problem(storage, 409) }
  }

  async read(device, params, verify) {
    const ref = params.get('ref')
    const offset = Number(params.get('offset') ?? 0)
    check(Number.isSafeInteger(offset) && offset >= 0 && offset % chunk === 0 && ref, '文件分段无效')
    const count = this.#reads.get(device) ?? 0
    check(count < 6, busy, 429)
    this.#reads.set(device, count + 1)
    try {
      const { handle, size } = await this.catalog.open(device, ref)
      try {
        verify()
        check(size <= 512 * 1024 * 1024, '单个文件最多下载 512 MB', 413)
        check(offset < size || (!size && !offset), expired, 409)
        const before = await handle.stat({ bigint: true })
        const bytes = Buffer.alloc(Math.min(chunk, size - offset))
        let pos = 0
        while (pos < bytes.length) {
          const { bytesRead } = await handle.read(bytes, pos, bytes.length - pos, offset + pos)
          check(bytesRead > 0, expired, 409)
          pos += bytesRead
        }
        const after = await handle.stat({ bigint: true })
        check(after.size === BigInt(size) && after.ctimeNs === before.ctimeNs && after.nlink === 1n, expired, 409)
        return bytes
      } finally { await handle.close() }
    } finally {
      const left = this.#reads.get(device) - 1
      if (left) this.#reads.set(device, left)
      else this.#reads.delete(device)
    }
  }

  #drop(job) {
    if (!this.#uploads.delete(job.token)) return
    clearTimeout(job.timer)
    try {
      if (matches(job.fd, job.temp)) unlinkSync(job.temp)
    } catch { /* don't touch a replaced file */ }
    finally { closeSync(job.fd) }
  }

  // No user-controlled directories. Keep a partial upload hidden in the
  // private inbox, then publish with an exclusive link, never a replacement.
  upload(device, data, verify) {
    verify()
    check(device.files?.upload && !device.readOnly, denied, 403)
    const { token, name, size, offset, data: encoded } = data
    const temporary = data.temporary === true
    if (temporary) check(device.files.library === true, denied, 403)
    let job = this.#uploads.get(token)
    if (token !== undefined) {
      check(job && job.device === device && job.grant === device.files, expired, 409)
      if (data.cancel === true) {
        this.#drop(job)
        return { cancelled: true }
      }
      check(job.name === name && job.size === size && job.offset === offset && job.temporary === temporary, expired, 409)
    } else {
      check(offset === 0 && typeof name === 'string' && name === name.trim() && !name.startsWith('.') &&
        name.length > 0 && Buffer.byteLength(name) <= 240 && !/[/\\:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name) &&
        !isSensitiveFile(name), '文件名无效或属于敏感文件')
      check(Number.isSafeInteger(size) && size >= 0 && size <= 256 * 1024 * 1024, '单个文件最多上传 256 MB', 413)
      if (temporary) check(size > 0, '图片为空')
      else check(!stagedScreenshot.test(name), '请重命名文件，或使用暂存区上传截图')
      check(this.#uploads.size < 12 && [...this.#uploads.values()].filter(x => x.device === device).length < 2, busy, 429)
    }
    const binary = Buffer.isBuffer(encoded)
    check(binary || (typeof encoded === 'string' && encoded.length <= Math.ceil(chunk / 3) * 4), '文件分段过大', 413)
    const bytes = binary ? encoded : Buffer.from(encoded, 'base64')
    check(bytes.length === Math.min(chunk, size - offset) && (binary || bytes.toString('base64') === encoded), '文件分段无效')
    try {
      const dir = checkInbox(this.inbox)
      if (!job) {
        const id = randomUUID()
        const temp = join(this.inbox, '.upload-' + id)
        const dest = join(this.inbox, temporary ? screenshotName(name, id) : name)
        check(!lstatSync(dest, { throwIfNoEntry: false }), '收件夹已有同名文件，请重命名后上传', 409)
        const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
        job = { device, grant: device.files, fd, temp, dest, size, name, offset, token: id, dir, temporary }
        this.#uploads.set(id, job)
      }
      check(job.dir.ino === dir.ino && job.dir.dev === dir.dev && matches(job.fd, job.temp) &&
        fstatSync(job.fd).nlink === 1 && fstatSync(job.fd).size === offset, expired, 409)
      check(writeSync(job.fd, bytes) === bytes.length, storage, 500)
      job.offset += bytes.length
      clearTimeout(job.timer)
      if (job.offset < size) {
        job.timer = setTimeout(() => this.#drop(job), 120000).unref()
        return { token: job.token, offset: job.offset, done: false }
      }
      fsyncSync(job.fd)
      verify()
      check(matches(job.fd, job.temp), expired, 409)
      linkSync(job.temp, job.dest)
      this.#drop(job)
      return { offset: size, done: true, name: basename(job.dest) }
    } catch (e) {
      if (job) this.#drop(job)
      if (e instanceof Problem) throw e
      if (e.code === 'EEXIST') throw new Problem('收件夹已有同名文件，请重命名后上传', 409)
      throw new Problem(storage, 409)
    }
  }

  revoke(device) {
    this.catalog.revoke(device)
    for (const job of this.#uploads.values()) if (job.device === device) this.#drop(job)
  }

  close() {
    for (const job of this.#uploads.values()) this.#drop(job)
  }
}
