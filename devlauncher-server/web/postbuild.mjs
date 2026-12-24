import { readFileSync, writeFileSync } from 'node:fs'

const html = readFileSync('dist/index.html', 'utf8')
const css = html.match(/<link rel="stylesheet"[^>]+>/)?.[0]
if (!css) throw Error('Missing mobile stylesheet')
// Runtime configuration must execute before any module. Keep it out of the SW cache.
writeFileSync('dist/index.html', html
  .replace('<head>', '<head>\n    <script src="/runtime-config.js"></script>')
  .replace(css, '').replace('</body>', css + '\n  </body>'))
const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/g)].map(match => match[1])
const worker = readFileSync('public/sw.js', 'utf8')
writeFileSync('dist/sw.js', worker.replace('const entries = []', 'const entries = ' + JSON.stringify(assets)))
