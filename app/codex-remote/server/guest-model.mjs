import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexHome, findCli, Rpc } from './protocol.mjs'

// A sample is a single model inference. Unlike a turn, it does not execute
// tools, mutate the source conversation, or consume another sample's output.
const instructions = 'You are a text-only assistant. Answer in the language of the user. Never request or use tools. You have no access to files, other conversations, devices, or the host. Each request supplies its entire dialogue as JSON. Answer only its final user message.'
const seed = 'Initialize the text-only chat. Respond with exactly OK.'
const invalid = () => new Error('游客对话暂不可用，请稍后重试')
const effort = 'low'
// Cold startup includes the fixed seed. Keep it separate from the sample's
// deadline so connection setup cannot consume the guest's answer budget.
const startupMs = 90000
const sampleMs = 120000
const idleMs = 10 * 60 * 1000

// stderr is host-only. Never include RPC messages, IDs, paths, text or config.
function diagnose(stage, err) {
  const code = Number.isInteger(err?.code) && err.code < 0 ? err.code : undefined
  const reason = err?.name === 'TimeoutError' ? 'timeout' : code ? 'rpc' : 'failed'
  console.warn('[guest-model]', JSON.stringify({ stage, reason, code }))
}

const disabled = ['apps', 'plugins', 'hooks', 'memories', 'shell_tool', 'unified_exec', 'multi_agent',
  'computer_use', 'in_app_browser', 'image_generation', 'skill_mcp_dependency_install',
  'goals', 'command_sessions_world_state', 'deferred_tool_world_state', 'browser_use', 'tool_suggest']
const flags = [
  ...disabled.map(feature => 'features.' + feature + '=false'),
  'agents.enabled=false', 'model_reasoning_effort=' + JSON.stringify(effort),
  'mcp_servers={}', 'project_doc_max_bytes=0', 'web_search="disabled"',
  'include_environment_context=false', 'include_apps_instructions=false', 'include_permissions_instructions=false',
  'skills.bundled.enabled=false', 'skills.include_instructions=false',
  'memories.use_memories=false', 'memories.generate_memories=false',
].flatMap(value => ['-c', value])

// The project document limit doesn't cover global AGENTS files in all CLI
// versions. Restrict the guest subprocess only, leaving normal Codex and the
// user's login untouched. Parameters are data, never interpolated SBPL.
function guestLauncher() {
  if (process.platform !== 'darwin') return []
  const home = realpathSync(codexHome)
  const paths = ['AGENTS.md', 'AGENTS.override.md', 'memories', 'skills']
  const deny = paths.map((_, i) => '(subpath (param "PRIVATE' + i + '"))').join(' ')
  return ['/usr/bin/sandbox-exec',
    ...paths.map((file, i) => '-DPRIVATE' + i + '=' + join(home, file)),
    '-p', '(version 1)(allow default)(deny file-read* ' + deny + ')']
}

function waitFor(promise, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

// Empty tables merge with inherited entries. Retain only the keys, never
// echo the loaded config to the model, disk, diagnostics, or child argv.
async function disabledMcpServers(rpc, cwd) {
  const names = await rpc.call('config/read', { cwd, includeLayers: false }, 10000)
    .then(({ config }) => Object.keys(config.mcp_servers ?? {}))
  return Object.fromEntries(names.map(name => [name, { enabled: false, required: false }]))
}

async function initialize(worker, signal) {
  const { rpc, cwd } = worker
  const done = Promise.withResolvers()
  rpc.on('request', ({ id }) => {
    rpc.write({ id, error: { code: -32601, message: 'Tools unavailable' } })
    worker.invalid = true
    done.resolve(null)
  })
  rpc.on('notification', ({ method, params }) => {
    if (params?.threadId !== worker.threadId || !worker.threadId) return
    if (method === 'thread/closed') {
      worker.invalid = true
      done.resolve(null)
    }
    if (method === 'turn/completed') done.resolve(params.turn)
    if (method === 'item/started' && !['userMessage', 'agentMessage', 'reasoning'].includes(params.item?.type)) {
      worker.invalid = true
      done.resolve(null)
    }
  })
  rpc.on('close', () => { worker.invalid = true; done.resolve(null) })
  worker.stage = 'initialize'
  await rpc.initialize()
  worker.stage = 'config'
  const servers = await disabledMcpServers(rpc, cwd)
  worker.stage = 'thread-start'
  const result = await rpc.call('thread/start', {
    cwd, ephemeral: false, approvalPolicy: 'never', sandbox: 'read-only',
    environments: [], runtimeWorkspaceRoots: [], dynamicTools: [], selectedCapabilityRoots: [],
    baseInstructions: instructions, developerInstructions: 'Only return plain assistant text. Do not call tools.',
    config: { project_doc_max_bytes: 0, mcp_servers: servers, web_search: 'disabled',
      agents: { enabled: false }, model_reasoning_effort: effort,
      skills: { include_instructions: false, bundled: { enabled: false } },
      memories: { use_memories: false, generate_memories: false },
      features: Object.fromEntries(disabled.map(feature => [feature, false])) },
  }, 12000)
  worker.stage = 'isolation'
  const thread = result.thread
  if (!thread?.id || thread.forkedFromId || thread.parentThreadId || thread.attachedToThreadId ||
      thread.turns?.length || thread.cwd !== cwd || thread.ephemeral !== false) throw invalid()
  worker.threadId = thread.id
  if (result.instructionSources?.length !== 0 || result.approvalPolicy !== 'never' ||
      result.sandbox?.type !== 'readOnly' || result.sandbox.networkAccess || worker.invalid) throw invalid()

  // Codex requires one completed turn in a persistent thread as the sampling
  // anchor. This constant is the only input ever sent to turn/start.
  worker.stage = 'seed-start'
  const { turn } = await rpc.call('turn/start', {
    threadId: thread.id, effort, environments: [], runtimeWorkspaceRoots: [],
    input: [{ type: 'text', text: seed, text_elements: [] }],
  }, 12000)
  worker.stage = 'seed-complete'
  const finished = await waitFor(done.promise, signal)
  if (!finished || finished.id !== turn.id || finished.status !== 'completed' || worker.invalid) throw invalid()
  worker.turnId = turn.id
}

async function dispose(worker) {
  clearTimeout(worker.idle)
  worker.stop.abort()
  if (worker.threadId && !worker.rpc.closed) {
    await worker.rpc.call('thread/archive', { threadId: worker.threadId }, 1800).catch(() => {})
  }
  const child = worker.rpc.child
  const exited = child.pid && child.exitCode === null && !child.signalCode
    ? new Promise(resolve => child.once('exit', resolve)) : null
  worker.rpc.close()
  await exited
  try { rmSync(worker.cwd, { recursive: true, force: true }) } catch { /* already released */ }
}

export class GuestModel {
  #worker
  #closed = false
  #workers = new Set()
  #closing = new Set()

  constructor(codex) { this.codex = codex }

  #start() {
    const bin = findCli(this.codex)
    const launcher = guestLauncher()
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'codex-guest-'))
    const rpc = new Rpc(bin, null, { cwd, args: flags, launcher })
    const worker = { rpc, cwd, users: 0, stop: new AbortController() }
    const signal = AbortSignal.any([worker.stop.signal, AbortSignal.timeout(startupMs)])
    worker.ready = initialize(worker, signal).catch(error => {
      worker.invalid = true
      if (!worker.stop.signal.aborted) diagnose(worker.stage, error)
    })
    this.#workers.add(worker)
    return worker
  }

  async reply(messages, signal = new AbortController().signal, onText) {
    signal.throwIfAborted()
    if (this.#closed || messages.at(-1)?.kind !== 'user' ||
        messages.some(m => !['assistant', 'user'].includes(m.kind) || typeof m.text !== 'string')) throw invalid()
    const prompt = JSON.stringify(messages.map(({ kind, text }) => ({ role: kind, text })))
    if (this.#worker?.invalid || this.#worker?.rpc.closed) this.#retire(this.#worker)
    if (this.#worker?.stale) this.#worker = undefined
    let worker
    try { worker = this.#worker ??= this.#start() }
    catch (error) { diagnose('spawn', error); throw invalid() }
    clearTimeout(worker.idle)
    worker.users++
    let requestId, cancel, stage
    // The CLI multiplexes all concurrent samples on this one thread.
    // Only the request ID identifies the guest; turn and item events are private.
    const stream = ({ method, params }) => {
      if (method !== 'thread/sample/textDelta' || requestId === undefined || params?.requestId !== requestId ||
          worker.invalid || cancel.aborted || typeof params.delta !== 'string' || !params.delta) return
      if (params.threadId != null && params.threadId !== worker.threadId) return
      if (params.sourceTurnId != null && params.sourceTurnId !== worker.turnId) return
      onText(params.delta)
    }
    try {
      await waitFor(worker.ready, AbortSignal.any([signal, worker.stop.signal]))
      if (worker.invalid || !worker.turnId) throw invalid()
      stage = 'sample'
      cancel = AbortSignal.any([signal, worker.stop.signal, AbortSignal.timeout(sampleMs)])
      if (onText) worker.rpc.on('notification', stream)
      const result = await worker.rpc.sample({
        threadId: worker.threadId, expectedTurnId: worker.turnId, prompt,
        effort, disableMcp: true, stream: !!onText, interruptOnCancel: true,
      }, cancel, id => { requestId = id })
      stage = 'sample-anchor'
      if (worker.invalid || cancel.aborted || result?.sourceTurnId !== worker.turnId) throw invalid()
      stage = 'sample-text'
      if (typeof result.text !== 'string' || !result.text.trim()) throw invalid()
      return result.text
    } catch (error) {
      signal.throwIfAborted()
      if (stage && !worker.stop.signal.aborted) {
        diagnose(stage, error)
        if (stage === 'sample-anchor' || worker.rpc.closed) worker.invalid = true
        // A lost session must not poison the next request. Let concurrent
        // samples finish before releasing a still-running CLI.
        if (stage === 'sample') worker.stale = true
      }
      throw invalid()
    } finally {
      if (onText) worker.rpc.off('notification', stream)
      if (!--worker.users && !worker.stop.signal.aborted) {
        if (worker.invalid || worker.stale || !worker.turnId) this.#retire(worker)
        else worker.idle = setTimeout(() => this.#retire(worker), idleMs).unref()
      }
    }
  }

  #retire(worker) {
    if (!this.#workers.delete(worker)) return
    if (this.#worker === worker) this.#worker = undefined
    const task = dispose(worker).finally(() => this.#closing.delete(task))
    this.#closing.add(task)
    return task
  }

  async close() {
    this.#closed = true
    for (const worker of this.#workers) this.#retire(worker)
    await Promise.all(this.#closing)
  }
}
