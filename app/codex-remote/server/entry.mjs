import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const portal = 'https://remote.example.invalid'

// Opt in per installation. Keep the FRP origin as the store namespace and
// management identity, independently of the QR address a browser sees.
export function portalEnabled(runtime, origin) {
  return enabled(runtime, origin, 'portal-origin')
}

// Hosting a v2 route is a separate opt-in. It does not switch a QR address,
// change pairing scope, or imply consent for a particular desktop.
export function desktopRoutesEnabled(runtime, origin) {
  return enabled(runtime, origin, 'desktop-routes-origin')
}

function enabled(runtime, origin, name) {
  try {
    const path = join(runtime, name)
    const stat = lstatSync(path)
    return stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077) &&
      stat.size < 512 && readFileSync(path, 'utf8').trim() === portal + '\n' + origin
  } catch { return false }
}

export function entryState(gateway, autoRenew) {
  const portalOrigin = gateway.portalOrigin === portal ? portal : undefined
  const entry = pair => pair && (portalOrigin
    ? { ...pair, url: portalOrigin + '/#pair=' + pair.code } : pair)
  return {
    portalOrigin,
    guestPair: entry(gateway.guestPair),
    pair: gateway.pair && { ...entry(gateway.pair), autoRenew },
  }
}
