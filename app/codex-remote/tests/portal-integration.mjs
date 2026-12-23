// Run from connect with go test -tags portalintegration -run TestNodePortalPairing
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import https from 'node:https'
import { randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import WebSocket, { WebSocketServer } from 'ws'
import wrtc from '@roamhq/wrtc'
import { Gateway } from '../server/http.mjs'
import { entryState } from '../server/entry.mjs'

const {owner,token,address,ca}=JSON.parse(readFileSync(0,'utf8'))
assert.match(address,/^127\.0\.0\.1:\d+$/)
// The Go httptest certificate has an example.com SAN. Use this name for TLS
// only. Every request still goes to the local test server's loopback address.
const tls={ca,servername:'example.com'}
const host='remote.example.invalid'
const origin='https://'+host
const bridge=Object.assign(new EventEmitter(),{catalog:()=>({threads:[],projects:[]})})
globalThis.fetch=async (url,options)=>{
  const target=new URL(url)
  assert.equal(target.origin,'https://connect.example.invalid')
  const req=https.request('https://'+address+target.pathname,{
    ...options,...tls,headers:{...options.headers,Host:target.host}
  })
  const response=once(req,'response')
  req.end(options.body)
  const [res]=await response
  let body=''
  for await(const data of res) body+=data
  return new Response(body||null,{status:res.statusCode})
}
const opening=new Set()
const gateway=new Gateway(bridge,{origin:'https://fallback.invalid',portalEnabled:true,
  connectStore:{load:()=>({host:{...owner,token},phones:[]}),save(){}},
  portalDial:options=>{
    const slot=new WebSocket('wss://'+address+'/v1/portal',{...options,...tls,headers:{...options.headers,Host:host}})
    opening.add(slot)
    slot.once('open',()=>opening.delete(slot))
    return slot
  }})
let cookie,identity
async function api(path,body){
  const headers={Host:host,Origin:origin,'X-Codex-Remote':'1','Content-Type':'application/json'}
  if(cookie) headers.Cookie=cookie
  if(identity) headers['X-Codex-Identity']=identity
  const req=https.request('https://'+address+'/api/'+path,{...tls,method:body?'POST':'GET',headers,signal:AbortSignal.timeout(3500)})
  const response=once(req,'response')
  req.end(body?JSON.stringify(body):undefined)
  const [res]=await response
  let text=''
  for await(const data of res) text+=data
  if(res.headers['set-cookie']) cookie=res.headers['set-cookie'][0].split(';')[0]
  return {status:res.statusCode,body:text?JSON.parse(text):{}}
}
async function desktopFrames(){
  const desktop=new WebSocketServer({host:'127.0.0.1',port:0,path:'/ws'})
  const instance='i'.repeat(32), invitation='t'.repeat(32)
  const payloads=[100*1024+17,250*1024+31,1024*1024+1].map(n=>randomBytes(n))
  // First fill the native JPEG window (two frames), then send a single
  // frame larger than the outer transport's per-message limit. A final
  // empty round trip confirms the host got every ACK in order.
  const expected=[2,3,3]
  let phone, resume, sent=0, received=0, acked=0, pongs=0
  const done=Promise.withResolvers()
  const timer=setTimeout(()=>done.reject(Error(
    'Desktop WSS timed out: '+JSON.stringify({sent,received,acked,pongs}))),5000)
  try {
    desktop.on('headers',headers=>headers.push('X-DevLauncher-Desktop: '+instance))
    desktop.on('connection',socket=>{
      socket.on('error',done.reject)
      socket.once('message',login=>{
        assert.equal(JSON.parse(login).token,invitation)
        socket.send('{"type":"hello"}')
        socket.on('message',raw=>{
          const msg=JSON.parse(raw)
          if(msg.type==='ack')return acked++
          assert.equal(msg.type,'ping')
          assert.equal(msg.id,pongs+1)
          assert.equal(acked,sent)
          // Exercise the ordered byte stream across many 32 KiB portal
          // writes. A truncated frame must not hide the following pong.
          while(sent<expected[msg.id-1])socket.send(payloads[sent++])
          socket.send(JSON.stringify({type:'pong',id:msg.id}))
        })
      })
    })
    await once(desktop,'listening')
    gateway.setDesktop({id:identity,enabled:true,port:desktop.address().port,token:invitation,instance})
    phone=new WebSocket('wss://'+address+'/desktop/ws',{
      ...tls,headers:{Host:host,Origin:origin,Cookie:cookie},perMessageDeflate:false,
    })
    phone.on('error',done.reject)
    phone.on('close',()=>done.reject(Error('Desktop WSS closed before the last pong')))
    phone.on('open',()=>phone.send(JSON.stringify({token:invitation})))
    phone.on('message',(data,binary)=>{
      if(binary){
        assert.ok(payloads[received]?.equals(data),'corrupt desktop binary frame')
        received++
        phone.send('{"type":"ack"}')
        return
      }
      const msg=JSON.parse(data)
      if(msg.type==='pong'){
        assert.equal(msg.id,++pongs)
        assert.equal(received,expected[pongs-1])
        if(pongs===expected.length)return done.resolve()
      }else{
        assert.equal(msg.type,'hello')
        phone.pause()
        resume=setTimeout(()=>phone.resume(),75)
      }
      phone.send(JSON.stringify({type:'ping',id:pongs+1}))
    })
    await done.promise
    assert.equal(acked,payloads.length)
  }finally{
    clearTimeout(timer)
    clearTimeout(resume)
    phone?.terminate()
    gateway.setDesktop({id:identity,enabled:false})
    for(const client of desktop.clients)client.terminate()
    desktop.close()
  }
}
try {
  const pair=gateway.issue(false)
  assert.ok(entryState(gateway,false).pair.url.startsWith('https://fallback.invalid/'))
  while (!gateway.portalOrigin) await once(gateway,'state',{signal:AbortSignal.timeout(3000)})
  const qr=new URL(entryState(gateway,true).pair.url)
  assert.equal(qr.origin,origin)
  const res=await api('pair',{code:new URLSearchParams(qr.hash.slice(1)).get('pair')})
  assert.equal(res.status,200)
  identity=res.body.identity
  assert.ok(identity && cookie?.startsWith('__Host-codex-remote-'))
  assert.equal((await api('ping')).status,200)
  assert.equal((await api('desktop',{direct:true})).status,403)
  assert.equal((await api('direct',{p2p:true})).status,403)
  const link={operation:'link',id:identity}
  assert.equal((await api('connect',link)).status,403)
  assert.equal((await api('connect')).body.canLink,true)
  // The Mac binds the group command to the actual one-use redemption,
  // including a rescan by the same previously paired browser.
  const ticket='1'.repeat(32)
  gateway.files.prepareInbox=()=>{} // Avoid touching the developer's Downloads directory.
  const anytime=gateway.issueAnytime(ticket)
  const redeemed=await api('pair',{code:anytime.code})
  assert.equal(redeemed.body.identity,identity)
  const claim=gateway.anytimeClaim
  assert.equal(claim.ticket,ticket)
  assert.equal(claim.id,identity)
  assert.equal((await api('pair',{code:anytime.code})).status,401)
  await gateway.connect.run({operation:'link',id:claim.id})
  await gateway.connect.run(link)
  await gateway.connect.run({operation:'refresh'})
  const group=(await api('connect')).body
  assert.equal(group.online,true)
  assert.equal(group.devices.length,2)
  assert.equal((await api('ping')).body.p2pAvailable,true)
  assert.equal((await api('desktop',{direct:true})).status,403)
  await desktopFrames()
  console.info('Desktop WSS frames, ACKs and pongs passed')
  // Both peers live on this Mac. The host uses its default physical
  // interface policy and the test supplies no STUN or TURN service.
  const peer=new wrtc.RTCPeerConnection({iceServers:[]})
  try {
    const ch=peer.createDataChannel('devlauncher',{ordered:true})
    const reply=new Promise(resolve=>{
      ch.onopen=()=>ch.send(JSON.stringify([1,'ping',0]))
      ch.onmessage=({data})=>{if(typeof data!=='string')resolve(JSON.parse(Buffer.from(data).subarray(4).toString()))}
    })
    const offer=await peer.createOffer()
    await peer.setLocalDescription(offer)
    const negotiated=await api('direct',{
      ufrag:/^a=ice-ufrag:(\S+)/m.exec(offer.sdp)[1],
      pwd:/^a=ice-pwd:(\S+)/m.exec(offer.sdp)[1],
      fingerprint:/^a=fingerprint:sha-256 (\S+)/mi.exec(offer.sdp)[1],
    })
    assert.equal(negotiated.status,200)
    await peer.setRemoteDescription({type:'answer',sdp:negotiated.body.sdp})
    const timeout=AbortSignal.timeout(5000)
    const direct=await Promise.race([reply,new Promise((resolve,reject)=>{
      timeout.onabort=()=>reject(Error('LAN reply timeout: '+peer.connectionState+' / '+ch.readyState))
    })])
    assert.equal(direct.route,'lan')
    assert.equal(direct.p2pAvailable,true)
  } finally {peer.close()}
  assert.equal((await api('logout',{})).status,200)
  assert.equal((await api('ping')).status,401)
  // The last request also replenishes the pool. Finish its TLS handshake
  // before tearing down the test so the server sees a clean disconnect.
  await Promise.all(Array.from(opening,slot=>once(slot,'open',{signal:AbortSignal.timeout(2000)})))
  gateway.connect.close()
  assert.equal(entryState(gateway,true).pair,undefined)
} finally {gateway.close()}
console.info('Local portal WebRTC and shutdown passed')
