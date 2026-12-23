// Isolated, authorized smoke test. Browser only receives the phone lease.
// Exercise the deployed WebRTC implementation without production devices.
import { createRequire } from 'node:module'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { LanPeers } from '../server/lan-peer.mjs'
import { iceLease } from '../server/relay.mjs'
const { chromium } = createRequire(import.meta.url)('playwright')
const pair = JSON.parse((await text(process.stdin)).split('\n').find(x=>x.startsWith('{')) || '{}')
const browser = await chromium.launch({
  // Process-local diagnostic for DNS proxies. TLS still checks the hostname.
  args:process.env.TURN_TEST_PIN_DNS ? ['--host-resolver-rules=MAP turn.example.invalid 192.0.2.10'] : [],
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH})
const page = await browser.newPage()
const device = {}
const pool = new LanPeers((_,ch)=>{ ch.onmessage = e => ch.send('echo:' + e.data) })
const lease = iceLease(pair.phone)
const host = iceLease(pair.host)
let mode
try {
  await page.route('**/*', async route=>{
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== 'https://fixture.invalid') return route.abort()
    if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:'<!doctype html><title>ICE check</title>'})
    if (url.pathname === '/lan.js') return route.fulfill({path:fileURLToPath(new URL('../public/desktop/lan.js',import.meta.url))})
    if (url.pathname === '/api/turn') {
      const urls = mode==='auto' ? lease.ice.urls : [lease.ice.urls[mode]]
      return route.fulfill({json:{...lease,ice:{...lease.ice,urls}}})
    }
    if (url.pathname === '/api/direct') {
      const answer = await pool.answer(device,req.postDataJSON(),undefined,true,host).catch(()=>null)
      return route.fulfill({status:answer ? 200 : 503,json:answer||{}})
    }
    return route.abort()
  })
  await page.goto('https://fixture.invalid/')
  for (mode of process.argv.slice(2)) {
    const result = await page.evaluate(async()=>{
      const {openLan}=await import('/lan.js')
      const signal=AbortSignal.timeout(10000)
      let link
      try {
        link=await openLan('test',signal,true,true)
        const received=new Promise(resolve=>{
          link.onmessage=e=>resolve(e.data==='echo:probe')
          signal.onabort=()=>resolve(false)
        })
        link.send('probe')
        return (await received) && link.route==='turn' ? 'verified' : 'no echo'
      } catch(e){return e.message==='TURN candidate unavailable'?'no candidate':'negotiation failed'}
      finally{link?.close()}
    })
    console.log('Chrome to Mac TURN',mode,result)
    if(result!=='verified') process.exitCode=1
  }
} finally {pool.close();await browser.close()}
