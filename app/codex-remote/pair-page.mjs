import { randomBytes } from 'node:crypto'
import { renameSync, writeFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QRCodeSVG } from 'qrcode.react'

// Only the private Mac file contains this code. No browser-side access to
// the management socket, no remote scripts, and no HTTP pairing-code endpoint.
export function renderPairPage(pair) {
  const nonce = randomBytes(16).toString('base64')
  const start = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<title>配对手机 · Codex Remote</title>
<style>
*{box-sizing:border-box}
body{margin:0;padding:28px 16px;min-height:100dvh;display:grid;place-items:center;text-align:center;background:#fafbf9;color:#172c26;font:16px/1.55 system-ui,sans-serif}
main{max-width:460px}header{font-weight:650;color:#00634e}h1{font-size:24px;margin:14px 0 4px}
p{margin:6px 0;color:#475d56}svg{display:block;width:min(268px,78vw);height:auto;margin:16px auto;border:1px solid #dce6e0;border-radius:12px;background:white}
code{display:block;font-size:23px;font-weight:600;letter-spacing:.1em}
small{display:block;max-width:380px;margin:20px auto 0;padding-top:16px;border-top:1px solid #dce6e0;color:#586a63}
time{font-variant-numeric:tabular-nums;color:#00634e}a{color:#00634e}
</style></head><body><main><header>Codex Remote</header>`
  const end = '</main></body></html>'
  if (!pair) return start + '<h1>配对已关闭</h1><p>在 Mac 上双击「配对手机.command」重新开启。</p>' + end
  const { code, expiresAt, readOnly, url } = pair
  const origin = new URL(url).origin
  if (!/^[A-Z2-9]{12}$/.test(code) || !Number.isSafeInteger(expiresAt) || !origin.startsWith('https://')) {
    throw Error('无效的配对数据')
  }
  const qr = renderToStaticMarkup(createElement(QRCodeSVG, {
    value: url, size: 268, marginSize: 4, title: '手机浏览器扫码配对',
  }))
  return start + `<h1>用手机浏览器扫码</h1>
<p>${pair.autoRenew === false ? '同一码在一小时内可多次使用，到期后请在设置中重新生成。' : '同一码可多次使用，页面每小时自动换码。'}</p>
<section>${qr}
<p>或在 ${origin} 输入</p>
<code>${code.match(/.{4}/g).join(' ')}</code></section>
<p id="timer"><time></time> 后${pair.autoRenew === false ? '到期' : '自动换码'}</p>
<small>扫码可${readOnly ? '查看' : '操作'}${pair.projects?.length ? '已选的 ' + pair.projects.length + ' 个项目' : '全部本机 Codex 项目'}${readOnly ? '' : '，包括发送消息和审批'}。请勿分享二维码、配对码或截图。换码不影响已连接的设备。</small>
<script nonce="${nonce}">
const expiresAt = ${expiresAt}
const openedAt = Date.now()
let refreshing = false
function tick() {
  if (refreshing) return
  const remaining = Math.ceil((expiresAt - Date.now()) / 1000)
  if (remaining <= 0) {
    refreshing = true
    document.querySelector('section').hidden = true
    const timer = document.getElementById('timer')
    if (openedAt - expiresAt > 30000) {
      timer.textContent = '配对码已过期，请刷新页面或双击「配对手机.command」。'
      return
    }
    timer.textContent = '正在更新配对码…'
    setTimeout(() => location.reload(), 2500)
    return
  }
  document.querySelector('time').textContent =
    Math.floor(remaining / 60) + ' 分 ' + String(remaining % 60).padStart(2, '0') + ' 秒'
}
tick()
setInterval(tick, 1000)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() >= expiresAt) location.reload()
})
window.addEventListener('pageshow', event => { if (event.persisted) location.reload() })
</script>` + end
}

export function writePairPage(path, pair) {
  const file = path + '.' + randomBytes(8).toString('hex')
  writeFileSync(file, renderPairPage(pair), { mode: 0o600, flag: 'wx' })
  renameSync(file, path)
}
