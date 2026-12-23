// Offline Chromium exercise of the actual paired viewer, with controlled link delays.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const { chromium } = createRequire(import.meta.url)('playwright')
const viewer = new URL('../../src/builtins/remotedesk/viewer/', import.meta.url)
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
try {
  for (const scenario of ['lan', 'p2p', 'turn', 'wss', 'late-p2p', 'late-turn', 'standby', 'fair-wss', 'fair-turn', 'minor', 'tiny', 'clear', 'busy']) {
    const fair = ['fair-wss','fair-turn','minor','tiny','clear','busy'].includes(scenario)
    const timed = fair || scenario==='standby'
    const first = fair ? (scenario==='fair-turn' ? 'turn' : 'wss')
      : ({'late-p2p':'turn', 'late-turn':'wss', standby:'p2p'})[scenario] ?? scenario
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/*', route => {
      const {origin, pathname} = new URL(route.request().url())
      if (origin !== 'https://fixture.invalid') return route.abort()
      if (pathname === '/api/state') return route.fulfill({ json:{desktop:true, identity:'test'} })
      if (pathname === '/api/desktop') return route.fulfill({ json:{
        token:'x'.repeat(32), direct:true, warmWss:true, p2pAvailable:true, turnAvailable:true,
        standbyTurn: scenario.startsWith('late-') || timed, chunks: fair,
        activeEcho: scenario.startsWith('late-') || fair,
      } })
      if (pathname === '/desktop/lan.js') return route.fulfill({
        contentType:'text/javascript', body:'export const openLan = window.openLan',
      })
      if (pathname.startsWith('/desktop/')) return route.fulfill({
        path:fileURLToPath(new URL(pathname.slice('/desktop/'.length) || 'index.html', viewer)),
      })
      return route.abort()
    })
    if (timed) {
      const time = new Date('2026-01-01T00:00:00Z')
      await page.clock.install({ time })
      await page.clock.pauseAt(new Date(time.getTime()+1000))
    }
    await page.addInitScript(({first,scenario,fair}) => {
      Object.defineProperty(navigator, 'connection', { value:Object.assign(new EventTarget(), { type: scenario==='lan' ? 'wifi' : 'cellular' }) })
      window.links = []
      window.logins = []
      window.probes = []
      window.bound = []
      window.turnMeasurements = []
      window.comparisons = []
      window.echoes = []
      window.acks = 0
      const linkMs = { wss:90, turn:48, p2p:68, [first]:15 }
      if (scenario==='lan') Object.assign(linkMs, {lan:16, turn:15})
      if (scenario==='late-p2p') Object.assign(linkMs, {turn:55,p2p:17})
      if (scenario==='late-turn') Object.assign(linkMs, {wss:59,turn:17,p2p:35})
      if (scenario==='standby') Object.assign(linkMs, {turn:54,p2p:40})
      if (fair) Object.assign(linkMs, {wss:46,turn:65,p2p:150})
      window.WebSocket = class {
        static OPEN=1
        readyState=1
        constructor(url, route) {
          this.route = route
          window.links.push(this)
          if (route==='turn') this.expiresAt=Date.now()+240000
          if (!route) setTimeout(() => this.onopen?.(), 0)
          window.probes.push(route || 'wss')
        }
        send(data) {
          const send = msg => this.onmessage?.({ data:msg })
          if (data==='warm') return send('ready')
          if (data==='latency') {
            const active = this.active
            const ms = !fair ? linkMs.wss : active ? ({minor:46,tiny:37,clear:73})[scenario] ?? 36
              : window.logins.length ? 36 : first==='wss' ? 30 : 49
            if (active && fair) {
              window.echoes.push({path:'wss',at:performance.now()})
              send('frame:9')
              send(Uint8Array.of(0,64,0,48).buffer)
            }
            return setTimeout(() => {
              send('latency')
              if (active && fair) send(Uint8Array.of(0,0,0,0,0).buffer)
            },ms)
          }
          const packet = JSON.parse(data)
          if (packet.type==='standby') window.bound.push(packet)
          if (packet.type==='pathStats') window.comparisons.push(packet)
          if (packet.type==='ack') window.acks++
          if (packet.token) {
            this.active=true
            window.logins.push({route:this.route || 'wss', measured:packet.measured,
              standbyTurn:packet.standbyTurn, handoff:packet.handoff})
            send(JSON.stringify({type:'hello',screen_w:800,screen_h:600,mac:true,
              handoff:packet.standbyTurn ? 'test-proof-'+window.logins.length : undefined}))
            if (scenario==='standby' || scenario==='late-turn' || fair) {
              window.createImageBitmap = async () => document.createElement('canvas')
              send(Uint8Array.of(0,64,0,48,0,0,0,0,0).buffer)
            }
          }
          // WSS can still complete its short handshake while the first frame and pong stall.
          if (packet.type==='ping' && (this.route || scenario==='late-turn' || fair)) {
            setTimeout(() => send(JSON.stringify({type:'pong', id:packet.id})),linkMs[this.route || 'wss'])
          }
        }
        close() { this.readyState=3 }
        async measure() {
          if (this.route==='turn') {
            window.turnMeasurements.push(performance.now())
            if (fair) {
              if (this.active) {
                window.echoes.push({path:'turn',at:performance.now()})
                return scenario==='fair-turn' ? 36 : 65
              }
              return window.logins.length ? 36 : first==='turn' ? 30 : 49
            }
            if (scenario==='standby') return [54,39,39,19][window.turnMeasurements.length-1] ?? 19
          }
          return linkMs[this.route]
        }
      }
      window.openLan = async (identity, signal, p2p, turn, warm) => {
        if (warm && !p2p && scenario==='lan') return new WebSocket('', 'lan')
        if (!warm || !p2p) throw Error('Unexpected legacy or cellular LAN probe')
        const link = new WebSocket('', turn ? 'turn' : 'p2p')
        if (scenario==='busy' && turn && window.probes.filter(path=>path==='turn').length===1) {
          link.close()
          throw Object.assign(Error('old page negotiating'), {turnBusy:true})
        }
        if (!turn && scenario==='late-p2p') link.ipv6=true
        if (!turn && scenario==='wss') {
          return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('timeout'))))
        }
        // Let the slower TURN path win the initial handshake in the P2P case.
        if (scenario==='late-turn') await new Promise(resolve => setTimeout(resolve, turn ? 1200 : 950))
        else if (!turn) await new Promise(resolve => setTimeout(resolve, scenario==='late-p2p' ? 950 : 75))
        // Also return on abort to simulate a late native open callback.
        return link
      }
    }, {first,scenario,fair})
    await page.goto('https://fixture.invalid/desktop/')
    if (timed) {
      await page.waitForFunction(() => window.probes.length===3, null, {polling:50})
      await page.clock.runFor(1200)
    }
    await page.waitForFunction(() => window.logins.length > 0)
    const {logins, probes} = await page.evaluate(() => ({logins,probes}))
    assert.deepEqual(probes.sort(), scenario==='lan' ? ['lan','p2p','turn','wss'] : ['p2p','turn','wss'])
    assert.equal(logins.length,1)
    assert.equal(logins[0].route,first)
    assert.equal(logins[0].measured[0].path,first)
    if (scenario==='wss') {
      await page.waitForFunction(() => window.logins.length===2)
      assert.equal(await page.evaluate(() => window.logins[1].route),'turn')
    }
    if (scenario.startsWith('late-')) {
      await page.waitForFunction(() => window.logins.length===2)
      const switched = await page.evaluate(() => window.logins[1])
      assert.equal(switched.route,scenario.slice(5))
      if (scenario==='late-p2p') assert.match(await page.locator('#status').textContent(), /IPv6/)
      assert.equal(switched.handoff,'test-proof-1')
      assert.equal(switched.standbyTurn,true)
      assert.equal(await page.evaluate(() => window.probes.length),3)
    }
    if (scenario==='standby') {
      assert.deepEqual(await page.evaluate(() => window.bound), [{type:'standby',handoff:'test-proof-1'}])
      await page.clock.runFor(22000)
      assert.equal(await page.evaluate(() => window.logins.length),1,'ignore a 1 ms improvement')
      await page.clock.runFor(9000)
      const report = await page.evaluate(() => ({ logins, probes, turnMeasurements, bound }))
      assert.equal(report.probes.filter(p=>p==='turn').length,1)
      assert.equal(report.bound.length,1)
      assert.equal(report.turnMeasurements.length,4)
      for (let i=1; i<4; i++) assert.ok(report.turnMeasurements[i]-report.turnMeasurements[i-1]>=5000)
      assert.equal(report.logins[1]?.route,'turn')
      assert.equal(report.logins[1].handoff,'test-proof-1')
    }
    if (scenario==='busy') {
      await page.clock.runFor(8500)
      assert.equal(await page.evaluate(() => window.probes.length),3)
      await page.clock.runFor(6000)
      assert.deepEqual(await page.evaluate(() => window.probes.slice().sort()),['p2p','turn','turn','wss'])
      assert.equal(await page.evaluate(() => window.logins.length),1)
    } else if (fair) {
      await page.clock.runFor(10500)
      assert.equal(await page.evaluate(() => window.logins.length),scenario==='clear' ? 2 : 1)
      if (scenario==='tiny') {
        await page.clock.runFor(9000)
        assert.equal(await page.evaluate(() => window.logins.length),1,'two tiny wins must not trigger a handoff')
      }
      await page.clock.runFor(scenario==='tiny' ? 14000 : 23000)
      const {logins,comparisons,echoes,acks,turnMeasurements} = await page.evaluate(() =>
        ({logins,comparisons,echoes,acks,turnMeasurements}))
      const measured = comparisons.filter(record=>record.rttMs != null)
      assert.ok(measured.length>0, 'a matched comparison must have been made')
      if (scenario.startsWith('fair-')) {
        assert.equal(logins.length,1,'loaded heartbeat must not replace the active route')
        assert.equal(measured[0].rttMs,36)
        assert.equal(measured[0].baselineMs,first==='wss' ? 46 : 65)
        assert.equal(measured[0].candidateMs,36)
        assert.equal(measured[0].decision,'keep')
      } else {
        assert.equal(logins.length,2,'a matching idle RTT should not immediately reverse the handoff')
        assert.equal(logins[1].route,'turn')
        assert.equal(measured[0].decision,scenario==='clear' ? 'switch' : 'keep')
        assert.equal(measured.some(item=>item.decision==='switch'),true)
      }
      if (first==='wss') {
        const active = echoes.filter(record=>record.path==='wss')
        assert.ok(active.length>=3)
        assert.equal(active[0].at,turnMeasurements[1], 'measure both links concurrently')
        assert.ok(acks>=4, 'WSS frame fragments survive interleaved echoes')
      }
    }
    if (scenario==='fair-wss') {
      const openLinks = () => page.evaluate(() => window.links.filter(link=>link.readyState===1).map(link=>link.route || 'wss').sort())
      assert.deepEqual(await openLinks(),['turn','wss'])
      await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
      assert.deepEqual(await openLinks(),[])
      await page.evaluate(() => {
        window.logins.length=0 // Restore the initial WSS win on the fresh session.
        for (const name of ['pageshow','online','online','pageshow']) window.dispatchEvent(new Event(name))
      })
      await page.clock.runFor(1200)
      assert.deepEqual(await openLinks(),['turn','wss'])
      assert.equal(await page.evaluate(() => window.probes.filter(path=>path==='turn').length),2)
      await page.evaluate(() => {
        navigator.connection.type='wifi'
        navigator.connection.dispatchEvent(new Event('change'))
      })
      assert.deepEqual(await openLinks(),['wss'])
      await page.clock.runFor(375)
      await page.evaluate(() => window.dispatchEvent(new Event('offline')))
      await page.clock.runFor(1500)
      assert.deepEqual(await openLinks(),[])
    }
    assert.deepEqual(errors,[])
    await page.close()
  }
  console.log('PASS concurrent desktop selection, stalled WSS recovery, late winners, standby TURN reuse and matched live echoes')
} finally {
  await browser.close()
}
