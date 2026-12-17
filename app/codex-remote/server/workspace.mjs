import { check, Problem } from './messages.mjs'

// This adapter is reachable only over the owner's private control socket.
// Both clients use the same Bridge, including its turn checks and approvals.
export function workspace(bridge, audit) {
  const owner = Object.freeze({ id: 'local-desktop', projects: [], readOnly: false, guest: false })
  let revision = 0
  bridge.on('change', () => { revision++ })
  return async ({ path, body, controlId }) => {
    const reply = { type: 'workspace', controlId }
    try {
      let data
      if (path === 'state' && body == null) {
        data = { ...await bridge.state(owner, true), identity: owner.id, revision }
      } else if (typeof path === 'string' && path.startsWith('thread?id=') && body == null) {
        const query = new URLSearchParams(path.slice('thread?'.length))
        data = await bridge.history(owner, query.get('id'), query.get('cursor'))
      } else {
        check(['send', 'interrupt', 'respond'].includes(path), '未知会话操作', 404)
        check(body && typeof body === 'object' && !Array.isArray(body), '无效的请求')
        data = await bridge.act(owner, path, body)
        audit(path, owner)
      }
      return { ...reply, status: 200, data }
    } catch (err) {
      return err instanceof Problem
        ? { ...reply, status: err.status, error: err.message }
        : { ...reply, status: 502, error: '会话请求失败，请刷新确认当前状态' }
    }
  }
}
