// The installed agent runs the original executable directly. Only packaging
// and staging deal with Brotli, never individual connections or media frames.
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync,
  readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

const name = 'physical-rtc'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

function payload(source) {
  for (const base of [source, join(source, 'runtime')]) {
    const raw = join(base, name)
    if (existsSync(raw + '.br') || existsSync(raw + '.sha256')) {
      const hash = readFileSync(raw + '.sha256', 'utf8').trim()
      if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('远程组件摘要无效')
      return { archive: raw + '.br', hash }
    }
    if (existsSync(raw)) return { raw }
  }
  throw Error('缺少远程连接组件')
}

function unpack({ archive, hash }, target) {
  const bytes = brotliDecompressSync(readFileSync(archive), { maxOutputLength: 32 * 1024 * 1024 })
  if (digest(bytes) !== hash) throw Error('远程组件完整性校验失败')
  const temp = target + '.' + randomUUID()
  try {
    writeFileSync(temp, bytes, { mode: 0o700, flag: 'wx' })
    accessSync(temp, constants.X_OK)
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', temp], { timeout: 5000, stdio: 'pipe' })
    renameSync(temp, target)
  } finally {
    rmSync(temp, { force: true })
  }
}

export function installRtc(source, stage) {
  const item = payload(source)
  const target = join(stage, name)
  if (item.raw) copyFileSync(item.raw, target)
  else unpack(item, target)
  accessSync(target, constants.X_OK)
  return target
}

export function foregroundRtc(source, cache) {
  const item = payload(source)
  if (item.raw) return item.raw
  mkdirSync(cache, { recursive: true, mode: 0o700 })
  const dir = lstatSync(cache)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) {
    throw Error('远程组件缓存目录权限异常')
  }
  const target = join(cache, name + '-' + item.hash)
  const file = lstatSync(target, { throwIfNoEntry: false })
  if (file?.isFile() && file.uid === process.getuid() && (file.mode & 0o777) === 0o700 &&
      file.size <= 32 * 1024 * 1024 && digest(readFileSync(target)) === item.hash) return target
  unpack(item, target)
  return target
}
