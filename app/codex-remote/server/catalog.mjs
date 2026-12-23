import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync, watch } from "node:fs";
import { basename, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Only interrogate the local desktop's project and thread indexes. Never open
// a missing database in create mode or run migrations alongside Codex.
function openIndex(home, file) {
  const path = join(home, file);
  return existsSync(path) ? new DatabaseSync(path, { readOnly: true }) : undefined;
}

function hasTable(db, name) {
  return db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function desktopSettings(db) {
  if (!hasTable(db, "settings")) return {};
  const rows = db.prepare(`SELECT key, value FROM settings WHERE scope='global' AND key IN (
    'local-projects', 'project-order', 'pinned-project-ids',
    'thread-project-assignments', 'projectless-thread-ids'
  )`).all();
  return Object.fromEntries(rows.map(({ key, value }) => [key, JSON.parse(value)]));
}

function projectIndex(db, settings) {
  const server = new Map();
  if (hasTable(db, "projects") && hasTable(db, "project_roots")) {
    const roots = db.prepare(`SELECT p.id, p.name, r.path FROM projects p
      JOIN project_roots r ON p.id=r.project_id ORDER BY p.position, r.position`).all();
    for (const { id, name, path } of roots) {
      if (!server.has(id)) server.set(id, { id, name, rootPaths: [] });
      server.get(id).rootPaths.push(path);
    }
  }
  // Desktop assignments use legacy ids. A project can have several roots,
  // including secondary roots shared with other projects.
  const byPrimary = new Map([...server.values()].map(p => [p.rootPaths[0], p]));
  const local = settings["local-projects"];
  const order = new Set([
    ...(settings["pinned-project-ids"] ?? []),
    ...(settings["project-order"] ?? []),
    ...Object.keys(local ?? {}),
  ]);
  const entries = local ? [...order].map(id => local[id]) : [...server.values()];
  const byId = new Map();
  const byRoot = new Map();
  const projects = new Map();
  for (const p of entries) {
    if (!Array.isArray(p?.rootPaths)) continue;
    const roots = p.rootPaths.filter(r => typeof r === "string" && isAbsolute(r)).map(normalize);
    if (!roots.length) continue;
    const cwd = roots.find(r => statSync(r, { throwIfNoEntry: false })?.isDirectory()) ?? roots[0];
    const projectId = (server.get(p.id) ?? byPrimary.get(p.rootPaths[0]))?.id;
    projects.set(cwd, { cwd, name: p.name || basename(cwd), ...(projectId && { projectId }) });
    byId.set(p.id, cwd);
    if (projectId) byId.set(projectId, cwd);
    for (const root of roots) {
      if (root === cwd || !byRoot.has(root)) byRoot.set(root, cwd);
    }
  }
  return { projects: [...projects.values()], byId, byRoot };
}

function visibleThreads(db, threadId) {
  if (!hasTable(db, "threads")) return [];
  const has = new Set(db.prepare("PRAGMA table_info(threads)").all().map(c => c.name));
  const fields = ["name", "git_branch", "updated_at_ms", "project_id", "rollout_path"]
    .filter(c => has.has(c));
  // Mirror the interactive thread index. Background jobs and agent children
  // share the same database and must never become selectable conversations.
  const filters = ["archived=0", `source IN ('cli','vscode','{"custom":"atlas"}','{"custom":"chatgpt"}')`];
  if (has.has("preview")) filters.push("preview<>''");
  if (has.has("attached_thread_parent_id")) filters.push("attached_thread_parent_id IS NULL");
  if (threadId !== undefined) filters.push("id=?");
  const query = db.prepare(`SELECT id, cwd, substr(title, 1, 120) AS title, updated_at
    ${fields.map(c => ", " + c).join("")} FROM threads
    WHERE ${filters.join(" AND ")} ORDER BY ${has.has("updated_at_ms") ? "updated_at_ms" : "updated_at"} DESC`);
  return threadId === undefined ? query.all() : query.all(threadId);
}

function latestTurnQuery(db) {
  if (!hasTable(db, "thread_turns")) return;
  // The indexed reverse lookup also works on older, compressed rollouts.
  const offset = hasTable(db, "thread_history_projection_state")
    ? "(SELECT next_rollout_byte_offset FROM thread_history_projection_state WHERE thread_id=t.thread_id)"
    : "NULL";
  const fields = new Set(db.prepare("PRAGMA table_info(thread_turns)").all().map(c => c.name));
  const time = ["completed_at", "started_at"].filter(name => fields.has(name));
  const latest = time.length ? `COALESCE(${time.join(",")}, NULL)` : "NULL";
  return db.prepare(`SELECT turn_id, status, ${latest} AS indexedAt, ${offset} AS projected FROM thread_turns t
    WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1`);
}

const eventStatuses = new Map([
  ["task_started", "active"], ["turn_started", "active"],
  ["task_complete", "completed"], ["turn_aborted", "interrupted"],
  ["task_failed", "failed"], ["turn_failed", "failed"],
  ["request_user_input", "waiting"], ["exec_approval_request", "waiting"],
  ["apply_patch_approval_request", "waiting"], ["request_permissions", "waiting"],
]);

// Keep the disk path off the wire. Only a focused catalog read can supply a
// watch target, never a filename or other input supplied by a browser.
const rolloutFiles = new WeakMap();
export function watchRollout(thread) {
  const file = rolloutFiles.get(thread);
  if (!file) return;
  try {
    const { home, path } = file;
    if (!path?.endsWith(".jsonl") || !resolve(path).startsWith(resolve(home, "sessions") + sep) ||
        !lstatSync(path).isFile() || !realpathSync(path).startsWith(realpathSync(join(home, "sessions")) + sep)) return;
    return watch(path, { persistent: false });
  } catch {
    // An unavailable, rotated or compressed rollout still has the periodic index refresh.
  }
}

// Codex can append a turn before its SQLite projection catches up. Inspect
// only the last 64 KiB of a local rollout, returning lifecycle metadata only.
function recentEvent(home, path, turn) {
  if (!path?.endsWith(".jsonl") || !resolve(path).startsWith(resolve(home, "sessions") + sep)) return;
  let fd;
  try {
    const file = statSync(path, { throwIfNoEntry: false });
    if (!file?.isFile() || (turn?.projected === file.size && turn.status !== "inProgress")) return;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - 65536);
    const buffer = Buffer.alloc(size - start);
    const length = readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8", 0, length).split("\n");
    for (let i = lines.length - 1; i >= (start ? 1 : 0); i--) {
      if (!lines[i].includes('"event_msg"')) continue;
      let event;
      try { event = JSON.parse(lines[i]); } catch { continue; }
      if (event?.type !== "event_msg") continue;
      const data = event.payload;
      // A compacted rollout can start again at byte zero while SQLite still
      // points into the old file. Compare timestamps before trusting its tail.
      const reset = turn?.projected > size;
      const time = Date.parse(event.timestamp);
      if (reset && turn.indexedAt != null && time < turn.indexedAt * 1000) continue;
      const status = eventStatuses.get(data?.type);
      if (status) return { status, turnId: data.turn_id, time };
      // A terminal can exit hours after its turn ended. Its completion
      // cannot start a turn or replace the current turn's ID and status.
      if (data?.type === "item_completed" && data.turn_id) {
        if (data.item?.type === "CommandExecution") continue;
        if (turn?.turn_id === data.turn_id) return;
        if (reset && !(turn.indexedAt != null && time > turn.indexedAt * 1000)) return;
        return { status: "active", turnId: data.turn_id, time };
      }
    }
  } catch {
    // A rollout can be rotated or compressed between stat and open.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// An idle desktop tab can still own the writer. This is a routing hint,
// independent of turn status. Never create, acquire or remove Codex locks.
export function writerLocks(home) {
  try {
    return new Set(readdirSync(join(home, "thread-writer-locks"))
      .filter(name => name.endsWith(".lock")).map(name => name.slice(0, -5)));
  } catch {
    // Older versions have no lock directory. Resume can still report a conflict.
    return new Set();
  }
}

function activity(home, thread, turn, updatedAt, locked) {
  const recent = recentEvent(home, thread.rollout_path, turn);
  let status = recent?.status ?? (turn?.status === "inProgress" ? "active" : turn?.status);
  const turnId = recent?.turnId ?? turn?.turn_id;
  if (status === "active" || status === "waiting") {
    // Crashes can leave an inProgress row for months. Conversely a writer
    // lock alone can mean just an open desktop tab after a completed turn.
    const lastActivity = Number.isFinite(recent?.time) ? recent.time : updatedAt;
    if (Date.now() - lastActivity > 86400000 && !locked) {
      return { status: "unknown" };
    }
    return { status, ...(turnId && { turnId }) };
  }
  if (!["completed", "interrupted", "failed", "idle"].includes(status)) status = "unknown";
  return { status };
}

// A history or send request needs current project assignments and writer state,
// but never the last turn and rollout of every other conversation.
export function readCatalog(home, { threadId, projectsOnly = false } = {}) {
  let global, state, history;
  try {
    global = openIndex(home, ".codex-global-state.sqlite");
    state = openIndex(home, "state_5.sqlite");
    const settings = desktopSettings(global);
    const { projects, byId, byRoot } = projectIndex(state, settings);
    if (projectsOnly) return { projects, threads: [], locked: new Set() };
    history = openIndex(home, "thread_history_1.sqlite");
    const excluded = new Set(settings["projectless-thread-ids"]);
    const assignments = settings["thread-project-assignments"] ?? {};
    const worktree = hasTable(state, "thread_attachments") && state.prepare(
      "SELECT json_extract(payload,'$.sourceCwd') AS source FROM thread_attachments WHERE thread_id=? AND attachment_type='worktree' LIMIT 1",
    );
    const latestTurn = latestTurnQuery(history);
    const locked = writerLocks(home);
    const threads = [];
    for (const t of visibleThreads(state, threadId)) {
      if (excluded.has(t.id)) continue;
      const assignment = assignments[t.id];
      if (assignment && assignment.projectKind !== "local") continue;
      const projectCwd = byId.get(t.project_id) ?? byId.get(assignment?.projectId)
        ?? byRoot.get(normalize(t.cwd)) ?? byRoot.get(worktree?.get(t.id)?.source);
      if (!projectCwd) continue;
      const updatedAt = t.updated_at_ms ?? t.updated_at * 1000;
      threads.push({
        id: t.id, cwd: t.cwd, projectCwd, updatedAt,
        title: (t.name?.trim() || t.title?.trim() || "未命名会话").replace(/\s+/g, " ").slice(0, 120),
        branch: t.git_branch ?? "",
        ...activity(home, t, latestTurn?.get(t.id), updatedAt, locked.has(t.id)),
      });
      if (threadId) rolloutFiles.set(threads.at(-1), { home, path: t.rollout_path });
    }
    return { projects, threads, locked };
  } finally {
    history?.close();
    state?.close();
    global?.close();
  }
}
