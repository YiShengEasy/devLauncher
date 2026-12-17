import { spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'

// frpc can keep running after a failed login or proxy registration. Consume
// both pipes privately and retain only a bounded fragment of an unfinished line.
function observe(stream, consume) {
  let pending = ''
  stream.setEncoding('utf8')
  stream.on('data', chunk => {
    const lines = (pending + chunk).split(/[\r\n]/)
    pending = lines.pop().slice(-4096)
    for (const line of lines) consume(line.replace(/\x1b\[[0-9;]*m/g, ''))
  })
  stream.on('end', () => { if (pending) consume(pending) })
}

export class FrpSupervisor {
  #dir
  #onChange
  #spawn
  #enabled = false
  #current
  #timer
  #attempt = 0
  #status = Object.freeze({ state: 'stopped', attempt: 0 })

  constructor({ dir, onChange = () => {} }, spawnProcess = spawn) {
    if (!isAbsolute(dir)) throw new TypeError('FRP 目录必须是绝对路径')
    this.#dir = dir
    this.#onChange = onChange
    this.#spawn = spawnProcess
  }

  get status() { return this.#status }

  #report(state, details) {
    this.#status = Object.freeze({ state, attempt: this.#attempt, ...details })
    this.#onChange(this.#status)
  }

  start() {
    if (this.#enabled) return
    this.#enabled = true
    // An explicit restart while stop() is waiting must still wait for close.
    if (this.#current) this.#current.restart = true
    else this.#launch()
  }

  reconnect() {
    if (!this.#enabled || this.#status.state === 'starting') return
    clearTimeout(this.#timer)
    const run = this.#current
    if (!run) return this.#launch()
    if (run.ending) return
    run.restart = true
    this.#terminate(run)
    this.#report('starting')
  }

  async stop() {
    this.#enabled = false
    this.#attempt = 0
    clearTimeout(this.#timer)
    const run = this.#current
    if (run) {
      this.#terminate(run)
      await run.promise
    } else if (this.#status.state !== 'stopped') {
      this.#report('stopped')
    }
  }

  #retry(error) {
    const delay = Math.min(60000, 1000 * 2 ** Math.min(this.#attempt, 6))
    this.#attempt++
    this.#timer = setTimeout(() => this.#launch(), delay)
    this.#report('retrying', { nextRetryAt: Date.now() + delay, error })
  }

  #launch() {
    if (!this.#enabled || this.#current) return
    let child
    try {
      child = this.#spawn(join(this.#dir, 'frpc'), ['-c', './frpc.ini'], {
        cwd: this.#dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      })
    } catch {
      return this.#retry('无法启动 FRP 客户端')
    }
    const run = { child, ...Promise.withResolvers() }
    this.#current = run
    child.once('exit', () => {
      // A descendant accidentally inheriting a pipe must not keep the
      // parent waiting forever after the actual frpc process was reaped.
      run.drain = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
      }, 250)
    })
    // close follows both a normal exit and an asynchronous spawn failure.
    // It is the only point where a replacement process may be launched.
    child.once('close', () => {
      clearTimeout(run.deadline)
      clearTimeout(run.stable)
      clearTimeout(run.kill)
      clearTimeout(run.drain)
      this.#current = undefined
      run.resolve()
      if (!this.#enabled) this.#report('stopped')
      else if (run.restart) this.#launch()
      else this.#retry(run.error ?? 'FRP 客户端已退出')
    })
    const fail = error => {
      if (this.#current !== run || run.ending) return
      run.error = error
      this.#terminate(run)
    }
    child.on('error', () => fail('无法启动或运行 FRP 客户端'))
    run.deadline = setTimeout(() => fail('FRP 代理注册超时'), 30000)
    for (const pipe of [child.stdout, child.stderr]) {
      pipe.on('error', () => fail('FRP 客户端通信中断'))
      observe(pipe, line => {
        if (this.#current !== run || run.ending) return
        if (/login to server (failed|error)|failed to login|connect to server error/i.test(line)) {
          fail('FRP 登录失败')
        } else if (/start (?:proxy )?(error|failed)|failed to start proxy|register proxy (failed|error)/i.test(line)) {
          fail('FRP 代理注册失败')
        } else if (/start proxy success/i.test(line) && !run.online) {
          run.online = true
          clearTimeout(run.deadline)
          run.stable = setTimeout(() => {
            if (this.#attempt) {
              this.#attempt = 0
              this.#report('online')
            }
          }, 30000)
          this.#report('online')
        }
      })
    }
    this.#report('starting')
  }

  #terminate(run) {
    if (run.ending) return
    run.ending = true
    clearTimeout(run.deadline)
    clearTimeout(run.stable)
    const { child } = run
    if (!child.pid || child.exitCode != null || child.signalCode != null) return
    run.kill = setTimeout(() => {
      if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL')
    }, 2000)
    child.kill('SIGTERM')
  }
}
