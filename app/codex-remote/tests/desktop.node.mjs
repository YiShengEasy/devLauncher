import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { request } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import WebSocket, { WebSocketServer } from 'ws'
import { Gateway } from '../server/http.mjs'
import { lifetime } from '../server/devices.mjs'

const origin = 'https://phone.example.invalid'
const token = randomBytes(24).toString('base64url')
const instance = randomBytes(24).toString('base64url')
async function setup(t) {
  const bridge = Object.assign(new EventEmitter(), { state: async () => ({}) })
  const gateway = new Gateway(bridge, { origin })
  const local = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/ws' })
  t.after(() => {
    gateway.close()
    for (const client of local.clients) client.terminate()
    local.close()
  })
  local.on('headers', headers => headers.push('X-DevLauncher-Desktop: ' + instance))
  await once(local, 'listening')
  gateway.server.listen(0, '127.0.0.1')
  await once(gateway.server, 'listening')
  const port = gateway.server.address().port
  function add(id, grant) {
    const raw = randomBytes(32).toString('base64url')
    gateway.devices.set(createHash('sha256').update(raw).digest('hex'), {
      id, readOnly: false, projects: [], createdAt: Date.now(), ...grant,
    })
    const headers = { host: new URL(origin).host, origin, cookie: gateway.cookie + '=' + raw }
    return {
      enable(extra = {}) {
        gateway.setDesktop({ id, enabled: true, port: local.address().port, token, instance, ...extra })
      },
      api(path = '/api/desktop') {
        const post = path === '/api/desktop'
        return new Promise((resolve, reject) => {
          request({ hostname: '127.0.0.1', port, path, method: post ? 'POST' : 'GET',
            headers: { ...headers, 'x-codex-identity': id, 'x-codex-remote': '1', 'content-type': 'application/json' },
          }, res => {
            let data = ''
            res.on('data', chunk => { data += chunk })
            res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(data) }))
          }).on('error', reject).end(post ? '{}' : undefined)
        })
      },
      connect(extra = {}) {
        return new WebSocket('ws://127.0.0.1:' + port + '/desktop/ws', { headers: { ...headers, ...extra } })
      },
    }
  }
  return { gateway, local, add }
}

test('desktop grant stays device-local, requires full access and expires with its pairing', { timeout: 5000 }, async t => {
  const { gateway, add } = await setup(t)
  const one = add('one'), two = add('two')
  for (const [name, grant] of Object.entries({
    guest: { guest: true }, restricted: { projects: ['one'] }, reader: { readOnly: true },
    expired: { createdAt: Date.now() - lifetime * 1000 },
  })) assert.throws(() => add(name, grant).enable())
  assert.equal((await one.api()).status, 403)
  one.enable()
  assert.deepEqual(await one.api(), { status: 200, token })
  assert.equal((await one.api('/api/state')).desktop, true)
  assert.equal((await two.api()).status, 403)
  assert(!JSON.stringify([...gateway.devices.values()]).includes(token))
  for (const attempt of [() => two.connect(), () => one.connect({ origin: 'https://wrong.invalid' })]) {
    const ws = attempt()
    ws.on('error', () => {})
    await new Promise(resolve => ws.once('close', resolve))
    assert.equal(ws.readyState, WebSocket.CLOSED)
  }
  assert.throws(() => two.enable(), { status: 403 })
  const other = randomBytes(24).toString('base64url')
  two.enable({ token: other })
  assert.deepEqual(await one.api(), { status: 200, token })
  assert.deepEqual(await two.api(), { status: 200, token: other })
  gateway.setDesktop({ id: 'two', enabled: false })
  assert.equal((await two.api()).status, 403)
  assert.deepEqual(await one.api(), { status: 200, token })
})

test('only approved competitors see busy and the idle controller loses its lease without losing consent', { timeout: 5000 }, async t => {
  const { local, add } = await setup(t)
  const one = add('one'), two = add('two'), unapproved = add('three')
  const other = randomBytes(24).toString('base64url')
  one.enable()
  two.enable({ token: other })
  local.once('connection', ws => ws.once('message', data => {
    assert.equal(JSON.parse(data).token, token)
    ws.send('{"type":"hello"}')
  }))
  const ws = one.connect()
  await once(ws, 'open')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const hello = once(ws, 'message')
  ws.send(JSON.stringify({ token }))
  assert.equal(JSON.parse((await hello)[0]).type, 'hello')
  t.mock.timers.tick(8999)
  assert.deepEqual(await two.api(), { status: 409, error: '桌面正由其他设备控制' })
  assert.equal((await unapproved.api()).status, 403)
  const closed = once(ws, 'close')
  t.mock.timers.tick(1)
  await closed
  assert.deepEqual(await two.api(), { status: 200, token: other })
  assert.deepEqual(await one.api(), { status: 200, token })
})

test('desktop loopback relay validates host identity, forwards messages and ends on revocation', { timeout: 5000 }, async t => {
  const { gateway, local, add } = await setup(t)
  const one = add('one')
  let received = 0
  local.on('connection', (ws, req) => {
    assert.equal(req.headers.cookie, undefined)
    assert.equal(req.headers.origin, 'http://127.0.0.1:' + local.address().port)
    ws.on('message', data => {
      received++
      assert.equal(JSON.parse(data).token, token)
      ws.send(Buffer.from('sample frame'))
    })
  })
  one.enable({ instance: randomBytes(24).toString('base64url') })
  const stale = one.connect()
  await once(stale, 'open')
  stale.send(JSON.stringify({ token }))
  await once(stale, 'close')
  assert.equal(received, 0)
  one.enable({ minutes: 10080 })
  const phone = one.connect()
  await once(phone, 'open')
  phone.send(JSON.stringify({ token }))
  const [frame, binary] = await once(phone, 'message')
  assert(binary)
  assert.equal(frame.toString(), 'sample frame')
  const closed = once(phone, 'close')
  gateway.revoke('one')
  await closed
  assert.equal(received, 1)
})

test('mobile startup drains pre-negotiation frames and unblocks a stuck ACK window', { timeout: 5000 }, async t => {
  const { local, add } = await setup(t)
  const device = add('startup')
  device.enable()
  const controls = []
  local.on('connection', host => {
    host.once('message', login => {
      assert.equal(JSON.parse(login).token, token)
      host.send(JSON.stringify({ type: 'hello', keyframe: true, videoOptions: true, video: true }))
      host.send(Buffer.from('oversized default JPEG'))
      host.on('message', raw => {
        const msg = JSON.parse(raw)
        controls.push(msg)
        if (msg.type === 'ping') host.send(JSON.stringify({ type: 'pong', id: msg.id }))
        if (msg.type === 'display' && msg.enabled) host.send(Buffer.from('negotiated frame'))
      })
    })
  })
  const phone = device.connect()
  await once(phone, 'open')
  const received = []
  phone.on('message', (raw, binary) => received.push(binary ? raw.toString() : JSON.parse(raw).type))
  phone.send(JSON.stringify({ token }))
  await once(phone, 'message')
  phone.send(JSON.stringify({ type: 'quality', mode: 'smooth' }))
  await once(phone, 'message')
  assert.deepEqual(received, ['hello', 'negotiated frame'])
  assert.deepEqual(controls, [
    { type: 'display', enabled: false },
    { type: 'ping', id: 0 },
    { type: 'quality', mode: 'smooth' },
    { type: 'display', enabled: true },
  ])

  // Acknowledged static images and hidden tabs are allowed to stay still.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const control = async msg => {
    const pending = once(phone, 'message')
    phone.send(JSON.stringify(msg))
    await pending
  }
  phone.send('{"type":"ack"}')
  await control({ type: 'ping', id: 1 })
  t.mock.timers.tick(6100)
  await control({ type: 'display', enabled: true })
  phone.send('{"type":"display","enabled":false}')
  await control({ type: 'ping', id: 2 })
  t.mock.timers.tick(6100)
  await control({ type: 'display', enabled: true })
  t.mock.timers.tick(3500)
  await control({ type: 'ping', id: 3 })
  const closed = once(phone, 'close')
  t.mock.timers.tick(2500)
  await closed
})

test('split relay starts in the negotiated video mode without sending the initial JPEG', { timeout: 5000 }, async t => {
  const { gateway, local, add } = await setup(t)
  add('video').enable()
  const [device] = gateway.devices.values()
  const controls = [], media = []
  const done = Promise.withResolvers()
  local.on('connection', host => {
    host.once('message', login => {
      assert.equal(JSON.parse(login).token, token)
      host.send(JSON.stringify({ type: 'hello', keyframe: true, videoOptions: true, video: true }))
      host.send(Buffer.from('JPEG'))
      host.on('message', raw => {
        const msg = JSON.parse(raw)
        controls.push(msg)
        if (msg.type === 'ping') host.send(JSON.stringify({ type: 'pong', id: msg.id }))
        if (msg.type === 'display' && msg.enabled) host.send(Buffer.from('IDR'))
      })
    })
  })
  const channel = {
    readyState: 'open', bufferedAmount: 0,
    send(data) {
      assert.equal(JSON.parse(data).type, 'hello')
      channel.onmessage({ data: '{"type":"quality","mode":"smooth"}' })
      channel.onmessage({ data: '{"type":"video","route":"p2p"}' })
    },
  }
  const frames = {
    readyState: 'open', bufferedAmount: 0,
    send(data) {
      media.push(typeof data === 'string' ? data : Buffer.from(data).toString())
      if (media.length === 2) done.resolve()
    },
  }
  const dispose = gateway.desktop.handler(device, true)(device, channel, () => {}, frames, false, 7)
  channel.onmessage({ data: JSON.stringify({ token }) })
  await done.promise
  assert.deepEqual(media, ['frame:3', 'IDR'])
  assert.deepEqual(controls.slice(-3), [
    { type: 'quality', mode: 'smooth' },
    { type: 'video', route: 'turn' },
    { type: 'display', enabled: true },
  ])
  dispose()
})

test('paired WSS reconstructs large frames in bounded messages and retains control feedback', {timeout:5000}, async t => {
  const {local,add}=await setup(t)
  const phone=add('chunks')
  phone.enable()
  const payload=randomBytes(217635)
  local.once('connection',host=>host.once('message',()=>{
    host.send('{"type":"hello"}')
    host.send(payload)
    host.once('message',data=>{
      assert.deepEqual(JSON.parse(data),{type:'ack'})
      host.send('{"type":"pong"}')
    })
  }))
  const link=phone.connect()
  const parts=[]
  let echoes=0
  const done=new Promise(resolve=>link.on('message',(data,binary)=>{
    if(binary) {
      assert.ok(data.length<=16384)
      parts.push(data)
      if(Buffer.concat(parts).length===payload.length)link.send('{"type":"ack"}')
    } else if(data.toString()==='latency')echoes++
    else if(data.toString()==='{"type":"pong"}')resolve()
    else if(data.toString().startsWith('frame:')){
      assert.equal(data.toString(),'frame:'+payload.length)
      link.send('{"type":"frameProgress","binary":false}')
      for(let i=0;i<4;i++)link.send('latency')
    }
  }))
  await once(link,'open')
  link.send(JSON.stringify({token,chunks:true}))
  await done
  assert.equal(echoes,3)
  assert.deepEqual(Buffer.concat(parts),payload)
  link.close()
})

test('app requests require a verified Mac hello and never reach the desktop input handler', { timeout: 5000 }, async t => {
  const { local, add } = await setup(t)
  const phone = add('apps')
  phone.enable()
  const hostOpened = once(local, 'connection')
  const socket = phone.connect()
  await once(socket, 'open')
  socket.send(JSON.stringify({ token }))
  const [host] = await hostOpened
  await once(host, 'message')
  const forwarded = []
  host.on('message', data => forwarded.push(JSON.parse(data).type))
  const barrier = once(host, 'message')
  socket.send('{"type":"apps"}')
  socket.send('{"type":"ping"}')
  await barrier
  assert.deepEqual(forwarded, ['ping'])
  const hello = once(socket, 'message')
  host.send('{"type":"hello","mac":true}')
  assert.equal(JSON.parse((await hello)[0]).apps, process.platform === 'darwin' || undefined)
  if (process.platform === 'darwin') {
    const rejected = once(socket, 'message')
    socket.send('{"type":"openApp","id":"/Applications/Untrusted.app"}')
    assert.equal(JSON.parse((await rejected)[0]).reason, 'invalid')
    const list = once(socket, 'message')
    socket.send('{"type":"apps"}')
    const apps = JSON.parse((await list)[0])
    assert.equal(apps.type, 'apps')
    assert.ok(apps.ok && Array.isArray(apps.items))
    assert.ok(apps.items.every(item => !item.path && typeof item.name === 'string'))
    assert.deepEqual(forwarded, ['ping'])
  }
  socket.terminate()
})
