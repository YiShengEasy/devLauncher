// Ship just the pairing renderer and its production dependencies. Keep it
// outside the phone's web root and leave the desktop React build untouched.
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'

const root = fileURLToPath(new URL('../codex-remote/', import.meta.url))
const dest = join(root, 'runtime')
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
    const bytes = readFileSync(exe)
    const hash = createHash('sha256').update(bytes).digest('hex')
    // Avoid repeating quality-11 compression on every dev/frontend build.
    let reuse = false
    if (existsSync(rtc + '.br') && existsSync(rtc + '.sha256') &&
        readFileSync(rtc + '.sha256', 'utf8').trim() === hash) {
      try {
        reuse = brotliDecompressSync(readFileSync(rtc + '.br'), { maxOutputLength: bytes.length }).equals(bytes)
      } catch { /* regenerate a partial build */ }
    }
    if (!reuse) {
      writeFileSync(rtc + '.br', brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }))
      writeFileSync(rtc + '.sha256', hash + '\n')
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
} else {
  for (const suffix of ['.br', '.sha256']) rmSync(rtc + suffix, { force: true })
}
// Tauri bundles this entire generated folder, including leftovers from old builds.
rmSync(rtc, { force: true })
for (const name of ['console', 'service', 'local-control', 'frp-supervisor', 'workbuddy-login']) {
  copyFileSync(join(root, name + '.mjs'), join(dest, name + '.mjs'))
}
const licenses = ['react', 'react-dom', 'qrcode.react'].map(pkg =>
  readFileSync(join(root, '../node_modules', pkg, 'LICENSE'), 'utf8')).join('\n')
await build({
  entryPoints: [join(root, 'pair-page.mjs')],
  outfile: join(dest, 'pair-page.mjs'),
  platform: 'node', target: 'node22', format: 'esm', bundle: true, minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  banner: { js: 'import {createRequire as makeRequire} from "node:module";const require=makeRequire(import.meta.url);' },
  footer: { js: '/*!\n' + licenses + '\n*/' },
})

// Bundle the small JS adapter only. Inject the already verified native addon,
// bypassing the upstream loader's search through arbitrary node_modules trees.
const wrtc = join(root, '../node_modules/@roamhq/wrtc')
const license = readFileSync(join(wrtc, 'LICENSE.md'), 'utf8')
await build({
  entryPoints: [join(wrtc, 'lib/index.js')],
  outfile: join(dest, 'wrtc.cjs'),
  platform: 'node', target: 'node22', format: 'iife', globalName: 'adapter', bundle: true,
  banner: { js: 'module.exports = function(nativeBinding) {' },
  footer: { js: 'return adapter;\n};\n/*!\n' + license + '\n*/' },
  plugins: [{
    name: 'verified-webrtc-addon',
    setup(builder) {
      builder.onLoad({ filter: /[/\\]wrtc[/\\]lib[/\\]binding\.js$/ },
        () => ({ contents: 'module.exports = nativeBinding' }))
      builder.onLoad({ filter: /[/\\]wrtc[/\\]lib[/\\]index\.js$/ }, ({ path }) => ({
        contents: readFileSync(path, 'utf8').replace('require("domexception")', 'globalThis.DOMException'),
      }))
    },
  }],
})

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
