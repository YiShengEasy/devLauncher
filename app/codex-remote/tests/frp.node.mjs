import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { FrpSupervisor } from '../frp-supervisor.mjs'

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  const changes = []
  const children = []
  const dir = join(tmpdir(), 'mock frp')
  const supervisor = new FrpSupervisor({ dir, onChange: status => changes.push(status) }, (bin, args, opts) => {
    assert.equal(bin, join(dir, 'frpc'))
    assert.deepEqual(args, ['-c', './frpc.ini'])
    assert.equal(opts.cwd, dir)
    assert.deepEqual(opts.stdio, ['ignore', 'pipe', 'pipe'])
    assert.ok(children.every(c => c.closed), 'overlapping processes')
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), signals: [],
      pid: 1000 + children.length,
      kill(signal) { this.signals.push(signal) },
      online() { this.stdout.write('[I] start proxy success\n') },
      close() {
        this.closed = true
        this.exitCode = 0
        this.emit('exit', 0)
        this.emit('close', 0)
      },
    })
    children.push(child)
    return child
  })
  return { supervisor, children, changes, tick: ms => t.mock.timers.tick(ms) }
}

test('only proxy registration indicates readiness and private output never reaches status', async t => {
  const { supervisor, changes, children } = fixture(t)
  assert.deepEqual(supervisor.status, { state: 'stopped', attempt: 0 })
  supervisor.start()
  supervisor.start()
  assert.equal(children.length, 1)
  const [child] = children
  child.stdout.write('[private] login to server success\r\n')
  child.stderr.write('[private] \x1b[32mstart pro')
  assert.equal(supervisor.status.state, 'starting')
  child.stderr.write('xy success\x1b[0m\n')
  assert.equal(supervisor.status.state, 'online')
  child.stderr.write('[private] login to server failed: private\n')
  child.stdout.write('start proxy success\n')
  assert.deepEqual(child.signals, ['SIGTERM'])
  child.close()
  assert.equal(supervisor.status.state, 'retrying')
  assert.match(supervisor.status.error, /登录/)
  assert.ok(!JSON.stringify(changes).includes('private'))
  await supervisor.stop()
})

test('retry delays grow after crashes, are capped and reset only after stable operation', async t => {
  const { supervisor, children, tick } = fixture(t)
  supervisor.start()
  for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    const n = children.length
    const child = children.at(-1)
    child.online()
    tick(500)
    child.close()
    assert.equal(supervisor.status.attempt, n)
    assert.equal(supervisor.status.nextRetryAt, Date.now() + delay)
    tick(delay - 1)
    assert.equal(children.length, n)
    tick(1)
    assert.equal(children.length, n + 1)
  }
  const live = children.at(-1)
  live.online()
  tick(29999)
  assert.equal(supervisor.status.attempt, 8)
  tick(1)
  assert.deepEqual(supervisor.status, { state: 'online', attempt: 0 })
  live.close()
  assert.equal(supervisor.status.nextRetryAt, Date.now() + 1000)
  await supervisor.stop()
  tick(120000)
  assert.equal(supervisor.status.state, 'stopped')
  assert.equal(children.length, 9)
})

test('registration failures and silent startup timeouts terminate stuck clients before retrying', async t => {
  const { supervisor, children, tick } = fixture(t)
  supervisor.start()
  const [first] = children
  first.stderr.write('[W] start error: proxy already exists\n')
  assert.deepEqual(first.signals, ['SIGTERM'])
  tick(2000)
  assert.deepEqual(first.signals, ['SIGTERM', 'SIGKILL'])
  tick(60000)
  assert.equal(children.length, 1)
  first.close()
  assert.match(supervisor.status.error, /注册/)
  tick(1000)
  const second = children[1]
  tick(30000)
  assert.deepEqual(second.signals, ['SIGTERM'])
  second.close()
  assert.match(supervisor.status.error, /超时/)
  await supervisor.stop()
})

test('reconnect and stop are idempotent during termination and never overlap children', async t => {
  const { supervisor, children, tick } = fixture(t)
  supervisor.start()
  const [one] = children
  one.online()
  supervisor.reconnect()
  supervisor.reconnect()
  supervisor.start()
  assert.deepEqual(one.signals, ['SIGTERM'])
  assert.equal(children.length, 1)
  one.close()
  assert.equal(children.length, 2)
  children[1].close()
  assert.equal(supervisor.status.state, 'retrying')
  supervisor.reconnect()
  supervisor.reconnect()
  assert.equal(children.length, 3)
  const last = children[2]
  let finished = false
  const stopping = Promise.all([supervisor.stop(), supervisor.stop()]).then(() => { finished = true })
  supervisor.reconnect()
  tick(2000)
  await Promise.resolve()
  assert.equal(finished, false)
  assert.deepEqual(last.signals, ['SIGTERM', 'SIGKILL'])
  last.close()
  await stopping
  supervisor.reconnect()
  tick(90000)
  assert.equal(children.length, 3)
  assert.deepEqual(supervisor.status, { state: 'stopped', attempt: 0 })
})

test('spawn errors report no local paths and a subsequent start can recover', async t => {
  const { supervisor, children, tick } = fixture(t)
  supervisor.start()
  const [failed] = children
  failed.pid = undefined
  failed.emit('error', new Error('private path'))
  failed.close()
  assert.deepEqual(failed.signals, [])
  assert.equal(supervisor.status.state, 'retrying')
  assert.ok(!JSON.stringify(supervisor.status).includes('private'))
  tick(1000)
  const next = children[1]
  const stopped = supervisor.stop()
  supervisor.start()
  next.close()
  await stopped
  assert.equal(children.length, 3)
  const last = supervisor.stop()
  children[2].close()
  await last
})

test('a temporary mock executable runs in its own directory and is reaped on stop', {
  skip: process.platform === 'win32', timeout: 8000,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mock-frp-'))
  const ready = Promise.withResolvers()
  const supervisor = new FrpSupervisor({ dir, onChange(status) {
    if (status.state === 'online') ready.resolve()
    if (status.state === 'retrying') ready.reject(Error(status.error))
  } })
  t.after(async () => {
    await supervisor.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  writeFileSync(join(dir, 'frpc.ini'), 'fixture')
  writeFileSync(join(dir, 'frpc'), `#!/usr/bin/env node
    const fs = require('node:fs')
    const [flag, file] = process.argv.slice(2)
    if (flag !== '-c' || file !== './frpc.ini' || fs.readFileSync(file, 'utf8') !== 'fixture') process.exit(1)
    console.log('start proxy success')
    setInterval(() => {}, 1000)
  `, { mode: 0o700 })
  supervisor.start()
  await ready.promise
  await supervisor.stop()
  assert.equal(supervisor.status.state, 'stopped')
})
