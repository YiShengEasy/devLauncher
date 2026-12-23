// Keep the per-origin wrapping key in the login keychain. The key never
// appears in argv, process environment, launchd configuration or logs.
import { spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { replacePrivate } from '../local-control.mjs'

function wrappingKey(account, create) {
  const service = 'com.yisheng.devlauncher.connect.v1'
  const run = (args, input) => spawnSync('/usr/bin/security', args, {
    input, encoding: 'utf8', timeout: 4000, maxBuffer: 4096,
  })
  const read = () => run(['find-generic-password', '-s', service, '-a', account, '-w'])
  let result = read()
  if (create && result.status === 44) {
    const key = randomBytes(32).toString('hex')
    run(['-i'], 'add-generic-password -s ' + service + ' -a ' + account + ' -w ' + key + '\n')
    result = read()
  }
  if (result.status !== 0 || !/^[0-9a-f]{64}$/.test(result.stdout.trim())) throw Error('Keychain unavailable')
  return Buffer.from(result.stdout.trim(), 'hex')
}

export function connectStore(dir, origin, keyProvider = wrappingKey) {
  const account = createHash('sha256').update(origin).digest('hex')
  const file = join(dir, 'connect-' + account + '.bin')
  let key
  return {
    load() {
      const st = lstatSync(file, { throwIfNoEntry: false })
      if (!st) return
      if (!st.isFile() || st.uid !== process.getuid() || st.mode & 0o077 || st.size > 1024 * 1024) throw Error('Unsafe store')
      const data = readFileSync(file)
      key = keyProvider(account, false)
      const d = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
      d.setAAD(Buffer.from(origin))
      d.setAuthTag(data.subarray(12, 28))
      return JSON.parse(Buffer.concat([d.update(data.subarray(28)), d.final()]).toString())
    },
    prepare() { key ??= keyProvider(account, true) },
    save(state) {
      if (!state) {
        try { unlinkSync(file) } catch (e) { if (e.code !== 'ENOENT') throw e }
        return
      }
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(Buffer.from(origin))
      const data = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()])
      replacePrivate(file, Buffer.concat([iv, cipher.getAuthTag(), data]))
    },
  }
}
