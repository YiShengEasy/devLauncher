import { check } from './messages.mjs'

const rank = status => status === 'waiting' ? 0 : status === 'active' ? 1 : 2
const inbox = new Set(['waiting', 'completed', 'interrupted', 'failed'])

// Operate only on a provider's authorized snapshot. Keep pending alerts and
// project badges independent of the page the phone is currently reading.
export function pageThreads(snapshot, params) {
  if (!params.has('limit')) return snapshot
  const limit = Number(params.get('limit'))
  const offset = Number(params.get('offset'))
  const filter = params.get('filter') || 'all'
  check(Number.isInteger(limit) && limit >= 1 && limit <= 100 &&
    Number.isSafeInteger(offset) && offset >= 0 &&
    ['all', 'waiting', 'active', 'failed', 'inbox'].includes(filter), '无效的会话分页参数', 400)
  const cwd = params.get('cwd')
  const query = (params.get('q') || '').trim().toLowerCase()
  const prompts = new Set(snapshot.requests?.map(p => p.threadId))
  const names = new Map(snapshot.projects.map(p => [p.cwd, p.name]))
  const counts = { all: 0, active: 0, waiting: 0, failed: 0 }
  const projects = Object.create(null)
  const busy = []
  const rows = []
  for (const thread of snapshot.threads) {
    const t = prompts.has(thread.id) ? { ...thread, status: 'waiting' } : thread
    if (rank(t.status) < 2) {
      busy.push({ id: t.id, status: t.status })
      if (t.projectCwd) projects[t.projectCwd] = (projects[t.projectCwd] || 0) + 1
    }
    if (cwd && t.projectCwd !== cwd && t.cwd !== cwd) continue
    counts.all++
    if (Object.hasOwn(counts, t.status)) counts[t.status]++
    if (filter === 'inbox' ? !inbox.has(t.status) : filter !== 'all' && t.status !== filter) continue
    if (query) {
      const text = snapshot.guest ? t.title : [t.title, t.cwd, t.branch, names.get(t.projectCwd)].join(' ')
      if (!text?.toLowerCase().includes(query)) continue
    }
    rows.push(t)
  }
  rows.sort((a, b) => rank(a.status) - rank(b.status) || b.updatedAt - a.updatedAt)
  return { ...snapshot, threads: rows.slice(offset, offset + limit),
    threadPage: { total: rows.length, counts, projects, busy } }
}
