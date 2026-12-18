// Ship just the pairing renderer and its production dependencies. Keep it
// outside the phone's web root and leave the desktop React build untouched.
import { build } from 'esbuild'
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../codex-remote/', import.meta.url))
const dest = join(root, 'runtime')
mkdirSync(dest, { recursive: true })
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
