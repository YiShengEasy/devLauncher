import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { dir, origin, control, replacePrivate } from '../codex-remote/local-control.mjs'

const flag = join(dir, 'portal-origin')
const portal = 'https://remote.example.invalid'
async function get(path) {
  const response = await fetch(portal + path, { redirect: 'error', signal: AbortSignal.timeout(10000) })
  if (!response.ok) throw Error('Portal unavailable: ' + response.status)
  return response
}

switch (process.argv[2]) {
  case 'enable': {
    const { connect } = await control({ action: 'desktop', request: { action: 'status' } })
    if (!connect?.owner || !connect.online || !origin) throw Error('Requires an online group owner')
    const health = await (await get('/healthz')).json()
    if (health.status !== 'ok') throw Error('Invalid portal response')
    const local = readFileSync(new URL('../codex-remote/dist/index.html', import.meta.url))
    if (!local.equals(Buffer.from(await (await get('/')).arrayBuffer()))) throw Error('Portal build mismatch')
    replacePrivate(flag, portal + '\n' + origin + '\n')
    break
  }
  case 'disable':
    rmSync(flag, { force: true })
    break
  default:
    throw Error('Usage: node scripts/remote-portal.mjs enable|disable')
}
console.log('Preference saved. Restart the phone service when idle.')
