// Local terminal only. The phone never receives a login URL or CLI credentials.
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { dir, ensurePrivateDir } from './local-control.mjs'
import { cliOptions, cliVersion, workBuddyRuntime } from './server/workbuddy-runtime.mjs'

async function configure() {
  if (process.platform !== 'darwin') throw Error('目前仅支持 macOS 上的 WorkBuddy')
  process.umask(0o077)
  ensurePrivateDir()
  const profile = workBuddyRuntime(dir)
  profile.prepare()
  const { env, root, script, login } = profile
  if (!profile.installed()) {
    console.log('正在安装独立的腾讯 CodeBuddy CLI ' + cliVersion + '，仅供 DevLauncher 使用。')
    const npmEnv = { ...env }
    for (const [key, value] of Object.entries(process.env)) {
      if (/^(https?|no|all)_proxy$/i.test(key)) npmEnv[key] = value
    }
    const npm = spawnSync('npm', ['install', '--ignore-scripts', '--no-save', '--no-package-lock',
      '--no-audit', '--no-fund', '--fetch-retries=1', '--fetch-timeout=60000', '--registry=https://registry.npmjs.org/',
      '--prefix', root, '@tencent-ai/codebuddy-code@' + cliVersion],
    { cwd: root, stdio: 'inherit', env: npmEnv, timeout: 300000, killSignal: 'SIGKILL' })
    if (npm.status !== 0 || !profile.installed()) throw Error('安装失败，请检查 npm 及网络后重试')
  }
  if (process.argv[2] === '--install-only') return
  if (!process.stdin.isTTY) throw Error('请在本机终端登录')
  console.log('请仅信任当前空目录，选择国内站 Chinese Site，用 WorkBuddy 同一账号授权。')
  console.log('登录成功后输入 /exit 返回此处。已有登录需要更换时，先输入 /login。')
  profile.clear()
  const result = spawnSync(process.execPath, [script, '--no-session-persistence', ...cliOptions],
    { cwd: login, env, stdio: 'inherit' })
  if (result.status !== 0) throw Error('登录已取消，请重新打开登录入口')
  const input = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await input.question('已在腾讯 CLI 登录成功？输入 y 启用文字续聊，直接回车取消 [y/N] ')
    if (answer.trim().toLowerCase() !== 'y') return
    profile.confirm()
    console.log('登录配置已保存。在 DevLauncher 远程访问窗口刷新，并为自己的设备单独开启 WorkBuddy。')
  } finally { input.close() }
}
configure().catch(error => { console.error(error.message); process.exitCode = 1 })
