import { check } from './messages.mjs'

const expired = '请求已变化，请刷新设备列表'

// Only the local desktop control socket calls this broker. Its public snapshot
// contains no tickets, host generations or reusable pairing credentials.
export class GroupRoutes {
  #client
  #changed
  #timer
  #snapshot
  #until = 0
  #poll
  #busy = false

  constructor(client, { changed = () => {} } = {}) {
    this.#client = client
    this.#changed = changed
    this.#timer = setInterval(() => {
      if (!this.#busy) void this.refresh().catch(() => {})
    }, 3000).unref()
  }

  status() {
    if (this.#timer && Date.now() < this.#until) return this.#snapshot
  }

  #publish(snapshot) {
    const changed = JSON.stringify(this.#snapshot) !== JSON.stringify(snapshot)
    this.#snapshot = snapshot
    this.#until = Date.now() + 10000
    if (changed) this.#changed()
  }

  async refresh() {
    check(this.#timer, expired, 403)
    if (this.#poll) return this.#poll
    const poll = this.#poll = this.#client.sessions()
    try {
      const next = await poll
      if (this.#poll === poll) this.#publish(next)
    } catch (error) {
      if (this.#poll === poll) this.#publish(undefined)
      throw error
    } finally {
      if (this.#poll === poll) this.#poll = undefined
    }
  }

  async run({ operation, id, purpose }) {
    check(!this.#busy, '设备请求处理中', 409)
    const snapshot = this.status()
    check(snapshot, expired, 403)
    // A poll issued before a decision must never roll back the newer result.
    this.#poll = undefined
    this.#busy = true
    try {
      if (operation === 'routeRequest') {
        check(snapshot.targets.includes(id) && ['desktop', 'pair'].includes(purpose), '目标不可用', 403)
        check(!snapshot.outgoing.some(row => row.target === id && row.purpose === purpose &&
          !row.redeemed && row.expiresAt > Date.now()), '已有待处理的连接请求', 409)
        const row = await this.#client.request(id, purpose)
        // Reflect the acknowledged mutation in the local IPC reply. A
        // background refresh then reconciles any decision on the remote Mac.
        if (this.#timer) this.#publish(Object.freeze({ ...snapshot, outgoing: Object.freeze([
          ...snapshot.outgoing, Object.freeze({ id: row.id, target: id, source: row.source,
            purpose, expiresAt: row.expiresAt, approved: false, redeemed: false }),
        ]) }))
        return { id: row.id }
      }
      const incoming = snapshot.incoming.find(row => row.id === id)
      const outgoing = snapshot.outgoing.find(row => row.id === id)
      const row = incoming ?? outgoing
      check(row && row.expiresAt > Date.now(), expired, 403)
      if (operation === 'routeClose') {
        await this.#client.closeSession(id)
        const key = incoming ? 'incoming' : 'outgoing'
        if (this.#timer) this.#publish(Object.freeze({ ...snapshot,
          [key]: Object.freeze(snapshot[key].filter(item => item.id !== id)) }))
      } else if (operation === 'routeApprove') {
        check(incoming && !row.approved, expired, 403)
        await this.#client.approve(incoming)
        if (this.#timer) this.#publish(Object.freeze({ ...snapshot,
          incoming: Object.freeze(snapshot.incoming.map(item =>
            item === row ? Object.freeze({ ...row, approved: true }) : item)) }))
      } else {
        check(operation === 'routeOpen' && outgoing && row.approved && !row.redeemed, expired, 403)
        const handoff = await this.#client.handoff(id)
        check(this.#timer && row.expiresAt > Date.now(), expired, 403)
        return { routeHandoff: { id, code: handoff.code, target: row.target, purpose: row.purpose } }
      }
    } finally {
      this.#busy = false
      // The next periodic poll verifies the remote decision. Do not block
      // IPC on it or re-send a command whose response was lost.
    }
  }

  close() {
    clearInterval(this.#timer)
    this.#timer = this.#poll = this.#snapshot = undefined
    this.#client.stop()
  }
}
