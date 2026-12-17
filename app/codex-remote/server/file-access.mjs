import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, normalize, resolve } from 'node:path'
import { check } from './messages.mjs'

export function validFileGrant(device, grant) {
  return !device.guest && !device.projects.length && grant &&
    typeof grant.library === 'boolean' && typeof grant.upload === 'boolean' &&
    !(device.readOnly && grant.upload) && Array.isArray(grant.folders) && grant.folders.length <= 8 &&
    grant.folders.every(path => typeof path === 'string' && path.length <= 4096 &&
      isAbsolute(path) && normalize(path) === path && path !== '/' && path !== homedir() &&
      !/[\u0000-\u001f]|\/\.|\/Library(?:\/|$)/i.test(path))
}

// Called only through the local desktop control pipe. The mobile device
// never supplies an absolute path, even when it opens a subdirectory.
export function fileGrant(device, { library, folders, upload }) {
  check(validFileGrant(device, { library, folders, upload }), '文件访问范围无效，请检查设备权限和目录')
  if (!library && !folders.length && !upload) return
  const unique = new Set()
  for (const path of folders) {
    let st, real
    try {
      st = lstatSync(path)
      real = realpathSync.native(path)
    } catch { /* a missing or protected folder cannot be granted */ }
    check(st?.isDirectory() && st.uid === process.getuid() && real === resolve(path),
      '请选择当前用户拥有的真实目录，不能包含符号链接')
    unique.add(real)
  }
  return { library, folders: [...unique], upload, version: randomUUID() }
}

export function fileSummary(device) {
  const grant = device.files
  if (validFileGrant(device, grant)) return {
    version: grant.version, library: grant.library, upload: grant.upload,
    folders: !!grant.folders.length || grant.upload,
  }
}
