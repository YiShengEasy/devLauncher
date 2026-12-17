import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// This installation is independent of the desktop application and of the user's
// normal CodeBuddy profile. Use the same CLI release as WorkBuddy 5.13.1.
export const cliVersion = '2.185.0'
export const cliOptions = ['--tools', '', '--strict-mcp-config', '--setting-sources', 'user']
export const runtimePath = 'workbuddy'

export function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const st = lstatSync(path)
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o022)) {
    throw Error('WorkBuddy 专用目录权限不安全')
  }
  // The CLI creates its own projects folder with the interactive shell's
  // umask. Tighten it before staging any transcript.
  if (st.mode & 0o077) chmodSync(path, 0o700)
}

export function workBuddyRuntime(runtime) {
  const root = join(runtime, runtimePath)
  const home = join(root, 'home')
  const config = join(home, '.codebuddy')
  const temp = join(root, 'tmp')
  const login = join(root, 'login')
  const pkg = join(root, 'node_modules/@tencent-ai/codebuddy-code')
  const script = join(pkg, 'bin/codebuddy')
  const marker = join(root, 'configured')
  const env = {
    HOME: home, TMPDIR: temp, LANG: 'en_US.UTF-8', TERM: 'xterm-256color',
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    CODEBUDDY_CONFIG_DIR: config, CODEBUDDY_DISABLE_COMPILE_CACHE: '1', DISABLE_AUTOUPDATER: '1',
  }
  const directories = [root, home, config, temp, login]
  function installed() {
    try {
      const info = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
      return info.name === '@tencent-ai/codebuddy-code' && info.version === cliVersion && lstatSync(script).isFile() &&
        ['codebuddy.js', 'codebuddy-headless.js'].every(bundle => lstatSync(join(pkg, 'dist', bundle)).isFile())
    } catch { return false }
  }
  function ready() {
    try {
      return directories.every(path => {
        const s = lstatSync(path)
        return s.isDirectory() && s.uid === process.getuid() && !(s.mode & 0o077)
      }) && installed() && lstatSync(marker).isFile() && readFileSync(marker, 'utf8') === cliVersion
    } catch { return false }
  }
  return {
    root, login, config, script, env, installed, ready,
    prepare() { directories.forEach(privateDirectory) },
    clear() { rmSync(marker, { force: true }) },
    confirm() { writeFileSync(marker, cliVersion, { mode: 0o600, flag: 'wx' }) },
  }
}
