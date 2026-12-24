// Ship just the pairing renderer and its production dependencies. Keep it
// outside the phone's web root and leave the desktop React build untouched.
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../codex-remote/', import.meta.url))
const dest = join(root, 'runtime')
mkdirSync(dest, { recursive: true })
if (process.platform === 'darwin') {
  execFileSync('go', ['build', '-mod=readonly', '-trimpath', '-ldflags=-s -w',
    '-o', join(dest, 'physical-rtc'), '.'], {
    cwd: join(root, '../scripts/physical-rtc'), stdio: 'inherit',
    env: { ...process.env, GOARCH: process.arch === 'arm64' ? 'arm64' : 'amd64' },
  })
}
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
