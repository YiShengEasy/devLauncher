import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const root = fileURLToPath(new URL('../codex-remote/', import.meta.url))
const dest = join(root, 'runtime')
rmSync(dest, { recursive: true, force: true })
mkdirSync(dest, { recursive: true })
const rtc = join(dest, 'physical-rtc')
if (process.platform === 'darwin') {
  const work = mkdtempSync(join(tmpdir(), 'devlauncher-rtc-'))
  try {
    const exe = join(work, 'physical-rtc')
    execFileSync('go', ['build', '-mod=readonly', '-trimpath', '-buildvcs=false', '-ldflags=-s -w',
      '-o', exe, '.'], {
      cwd: join(root, '../scripts/physical-rtc'), stdio: 'inherit',
      env: { ...process.env, GOARCH: process.arch === 'arm64' ? 'arm64' : 'amd64' },
    })
    // Go's arm64 linker signs by default. Intel binaries also need a signature.
    if (process.arch === 'x64') execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', exe])
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', exe])
    copyFileSync(exe, rtc)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
} else {
  writeFileSync(join(dest, '.keep'), '')
}

// Share the desktop client with the native gateway. Load it only on demand.
const desktop = join(root, 'dist/desktop')
mkdirSync(desktop, { recursive: true })
for (const file of ['index.html', 'viewer.css', 'viewer.js', 'picker.js', 'picker.css', 'controls.js', 'gestures.js', 'tools.js', 'tools.css', 'pointer.css']) {
  copyFileSync(join(root, '../src/builtins/remotedesk/viewer', file), join(desktop, file))
}

// Paint the startup indicator before a slow stylesheet blocks rendering.
// Stamp the worker with the exact static entry points for this build.
const htmlPath = join(root, 'dist/index.html')
const html = readFileSync(htmlPath, 'utf8')
const css = html.match(/<link rel="stylesheet"[^>]+>/)?.[0]
if (!css) throw Error('Missing mobile stylesheet')
writeFileSync(htmlPath, html.replace(css, '').replace('</body>', css + '\n  </body>'))
const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/g)].map(match => match[1])
const worker = readFileSync(join(root, 'public/sw.js'), 'utf8')
writeFileSync(join(root, 'dist/sw.js'), worker.replace('const entries = []', 'const entries = ' + JSON.stringify(assets)))
