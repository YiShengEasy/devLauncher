// Chromium fallback on a browser without a WebRTC constructor.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
const {chromium}=createRequire(import.meta.url)('playwright')
const browser=await chromium.launch({ executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
try {
  const page=await browser.newPage({viewport:{width:390,height:844}})
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>{
    const {origin,pathname}=new URL(route.request().url())
    if(origin!=='https://fixture.invalid')return route.abort()
    if(pathname==='/api/state')return route.fulfill({json:{desktop:true,identity:'test'}})
    if(pathname==='/api/desktop') {
      assert.equal(route.request().postDataJSON().rtc,false)
      return route.fulfill({json:{token:'x'.repeat(32),direct:true,chunks:true,warmWss:true}})
    }
    if(pathname.startsWith('/desktop/'))return route.fulfill({path:fileURLToPath(new URL('../dist'+(pathname==='/desktop/'?'/desktop/index.html':pathname),import.meta.url))})
    return route.abort()
  })
  await page.addInitScript(()=>{
    window.RTCPeerConnection=undefined
    window.received=[]
    window.modes=[]
    window.WebSocket=class {
      static OPEN=1
      readyState=0
      constructor(){window.link=this;setTimeout(()=>{if(!this.readyState){this.readyState=1;this.onopen?.()}},0)}
      close(){this.readyState=3}
      send(data){
        const msg=JSON.parse(data)
        if(msg.type)window.received.push(msg.type)
        if(msg.type==='quality')window.modes.push(msg.mode)
        if(msg.type==='ping')window.pingID=msg.id
        if(!msg.token||!msg.chunks)return
        this.onmessage({data:JSON.stringify({type:'hello',video:!!sessionStorage.getItem('buffered'),keyframe:true,screen_w:800,screen_h:600})})
        if(sessionStorage.getItem('buffered'))return
        const c=document.createElement('canvas')
        c.width=800;c.height=600
        const ctx=c.getContext('2d')
        const pixels=ctx.createImageData(800,600)
        for(let i=0;i<pixels.data.length;i++)pixels.data[i]=i%4===3?255:Math.random()*255
        ctx.putImageData(pixels,0,0)
        c.toBlob(async blob=>{
          const raw=new Uint8Array(8+blob.size)
          raw.set([3,32,2,88])
          raw.set(new Uint8Array(await blob.arrayBuffer()),8)
          window.jpeg = raw
          this.onmessage({data:'frame:'+raw.length})
          for(let i=0;i<raw.length;i+=16384)this.onmessage({data:raw.slice(i,i+16384).buffer})
        },'image/jpeg')
      }
    }
  })
  await page.goto('https://fixture.invalid/desktop/')
  await page.waitForFunction(()=>window.received.includes('ack'),null,{timeout:5000})
  assert.equal(await page.evaluate(()=>document.querySelector('#screen').width),800)
  assert.match(await page.locator('#stat-route').textContent(),/WebRTC/)
  await page.evaluate(()=>{
    document.getElementById('quality').value='sharp'
    const pong=ackMs=>window.link.onmessage({data:JSON.stringify({type:'pong',id:window.pingID,stats:{ackMs}})})
    pong(111)
    pong(1000)
    pong(1100)
  })
  assert.deepEqual(await page.evaluate(()=>window.modes.slice(-2)),['sharp','smooth'])
  assert.equal(await page.locator('#quality').getAttribute('value'),'sharp')
  // During active input two slow JPEG transfers reduce the load before
  // waiting for two additional periodic pings. Keep the user's selection.
  await page.reload()
  await page.waitForFunction(()=>window.received.includes('ack'),null,{timeout:4000})
  await page.evaluate(async()=>{
    document.getElementById('quality').value='sharp'
    window.link.onmessage({data:JSON.stringify({type:'pong',id:window.pingID,stats:{ackMs:60}})})
    window.dispatchEvent(new PointerEvent('pointerdown',{pointerId:88}))
    for (let i=0;i<2;i++) {
      window.link.onmessage({data:'frame:'+window.jpeg.length})
      await new Promise(resolve=>setTimeout(resolve,215))
      window.link.onmessage({data:window.jpeg.buffer})
    }
    window.dispatchEvent(new PointerEvent('pointerup',{pointerId:88}))
  })
  await page.waitForFunction(()=>window.received.filter(x=>x==='ack').length===3,null,{timeout:2000})
  assert.deepEqual(await page.evaluate(()=>window.modes.slice(-2)),['sharp','smooth'])
  assert.equal(await page.locator('#quality').getAttribute('value'),'sharp')
  await page.addInitScript(()=>{
    window.VideoDecoder=class {
      static async isConfigSupported(){return {supported:true}}
      constructor({output}){this.output=output;this.inputs=[]}
      configure(){this.state='configured'}
      close(){this.state='closed'}
      decode(chunk){
        this.inputs.push(chunk)
        if(this.inputs.length<2)return
        const c=document.createElement('canvas')
        c.width=800;c.height=600
        c.getContext('2d').fillRect(0,0,800,600)
        const hold=sessionStorage.getItem('pipeline') && !window.drain
        for(const {timestamp} of this.inputs.splice(0,hold ? 1 : this.inputs.length))this.output(new VideoFrame(c,{timestamp}))
      }
    }
  })
  await page.evaluate(()=>{sessionStorage.setItem('buffered','yes')})
  await page.reload()
  await page.waitForFunction(()=>window.received.includes('video'),null,{timeout:4000})
  await page.evaluate(()=>{
    for(const key of [1,0]){
      const data=new Uint8Array([3,32,2,88,255,255,0,key,1])
      window.link.onmessage({data:'frame:9'})
      window.link.onmessage({data:data.buffer})
    }
  })
  await page.waitForFunction(()=>window.received.filter(s=>s==='ack').length===2,null,{timeout:3500})
  assert.equal(await page.evaluate(()=>window.received.includes('keyframe')),false)
  // Simulate a decoder that holds one sample continuously but keeps
  // delivering frames. The stall watchdog must not fire at 600 ms.
  await page.evaluate(()=>sessionStorage.setItem('pipeline','1'))
  await page.reload()
  await page.waitForFunction(()=>window.received.includes('video'),null,{timeout:4000})
  await page.evaluate(async()=>{
    for(let i=0;i<6;i++){
      window.drain=i===5
      const data=new Uint8Array([3,32,2,88,255,255,0,i===0?1:0,1])
      window.link.onmessage({data:'frame:9'})
      window.link.onmessage({data:data.buffer})
      await new Promise(resolve=>setTimeout(resolve,160))
    }
  })
  assert.equal(await page.evaluate(()=>window.received.filter(s=>s==='ack').length),6)
  assert.equal(await page.evaluate(()=>window.received.includes('keyframe')),false)
  assert.deepEqual(errors,[])
  console.log('PASS Chromium WSS-only JPEG reassembly, rendering and acknowledgment')
}finally{await browser.close()}
