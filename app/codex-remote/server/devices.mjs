import { validFileGrant } from './file-access.mjs'
import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, normalize } from 'node:path'

export const lifetime = 7 * 86400
const limit = 4 * 1024 * 1024
const validHash = /^[0-9a-f]{64}$/
const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function checkPrivate(stats, directory = false) {
  const valid = directory
    ? stats.isDirectory() && (stats.mode & 0o777) === 0o700
    : stats.isFile() && (stats.mode & 0o777) === 0o600 && stats.nlink === 1
  if (!valid || stats.uid !== process.getuid()) throw Error('设备授权目录或文件权限不安全')
}

function validRecord(row, now) {
  return row && typeof row.hash === 'string' && validHash.test(row.hash) &&
    typeof row.id === 'string' && validId.test(row.id) &&
    ['Android', 'iOS', '浏览器'].includes(row.name) && typeof row.readOnly === 'boolean' &&
    Number.isSafeInteger(row.createdAt) && row.createdAt <= now && row.createdAt + lifetime * 1000 > now &&
    Array.isArray(row.projects) && row.projects.every(path =>
      typeof path === 'string' && isAbsolute(path) && !path.includes('\0'))
}

// One private file belongs to a single HTTPS endpoint. Neither the cookie
// itself nor a QR code is part of the device snapshot.
export class DeviceStore {
  constructor(file, url) {
    if (!isAbsolute(file) || normalize(file) !== file || url.protocol !== 'https:') {
      throw Error('设备授权持久化需要 HTTPS 和绝对文件路径')
    }
    this.file = file
    this.origin = url.origin
  }

  checkPath() {
    checkPrivate(lstatSync(dirname(this.file)), true)
    const file = lstatSync(this.file, { throwIfNoEntry: false })
    if (file) checkPrivate(file)
    return !!file
  }

  load() {
    const devices = new Map()
    if (!this.checkPath()) return devices
    const fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW)
    let data
    try {
      const info = fstatSync(fd)
      checkPrivate(info)
      if (info.size > limit) return devices
      const bytes = readFileSync(fd)
      try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
      catch { return devices }
    } finally { closeSync(fd) }
    if (data?.version !== 1 || data.origin !== this.origin || !Array.isArray(data.devices)) return devices
    const ids = new Set()
    const now = Date.now()
    const guests = Array.isArray(data.guests) ? data.guests : []
    for (const [index, row] of [...data.devices, ...guests].entries()) {
      if (!validRecord(row, now)) continue
      const guest = index >= data.devices.length
      if (guest ? row.guest !== true || row.projects.length || row.readOnly : row.guest !== undefined) continue
      if (devices.has(row.hash) || ids.has(row.id)) return new Map()
      const { id, name, readOnly, projects, createdAt } = row
      ids.add(id)
      const workbuddy = !guest && !projects.length && row.workbuddy === true
      const files = !guest && validFileGrant(row, row.files) && { ...row.files, version: randomUUID() }
      devices.set(row.hash, { id, name, readOnly, projects, createdAt, ...(files && { files }),
        ...(guest ? { guest: true } : workbuddy ? { workbuddy: true } : {}) })
    }
    if (devices.size !== data.devices.length + guests.length) this.save(devices)
    return devices
  }

  save(devices) {
    this.checkPath()
    // Older clients ignore the separate array. A downgrade must never load a
    // guest as a controlling device with an unrestricted project list.
    const rows = [], guests = []
    for (const [hash, { id, name, readOnly, projects, createdAt, guest, workbuddy, files }] of devices) {
      const row = { hash, id, name, readOnly, projects, createdAt }
      if (validFileGrant({ guest, projects, readOnly }, files)) {
        row.files = { library: files.library, folders: files.folders, upload: files.upload }
      }
      if (guest) guests.push({ ...row, guest: true })
      else rows.push(workbuddy === true && !projects.length ? { ...row, workbuddy: true } : row)
    }
    const content = JSON.stringify({ version: 1, origin: this.origin, devices: rows, guests })
    if (Buffer.byteLength(content) > limit) throw Error('设备授权记录过多')
    const temp = this.file + '.' + randomUUID() + '.tmp'
    const fd = openSync(temp, 'wx', 0o600)
    try {
      try {
        writeFileSync(fd, content)
        fsyncSync(fd)
      } finally { closeSync(fd) }
      renameSync(temp, this.file)
    } catch (error) {
      try { unlinkSync(temp) } catch { /* the only possible leftover is a private temporary file */ }
      throw error
    }
  }
}
