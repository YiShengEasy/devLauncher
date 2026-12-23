import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Bridge } from "../server/bridge.mjs";
import { readCatalog, watchRollout } from "../server/catalog.mjs";

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "codex-catalog-"));
  const root = join(home, "root");
  const extra = join(home, "extra");
  const blank = join(home, "blank");
  for (const dir of [root, extra, blank, "sessions", "thread-writer-locks"]) {
    mkdirSync(dir.startsWith(home) ? dir : join(home, dir));
  }
  const state = new DatabaseSync(join(home, "state_5.sqlite"));
  const desktop = new DatabaseSync(join(home, ".codex-global-state.sqlite"));
  const history = new DatabaseSync(join(home, "thread_history_1.sqlite"));
  t.after(() => {
    for (const db of [history, desktop, state]) db.close();
    rmSync(home, { recursive: true, force: true });
  });
  desktop.exec("CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope, key))");
  const setting = (key, value) => desktop.prepare("INSERT OR REPLACE INTO settings VALUES ('global', ?, ?)").run(key, JSON.stringify(value));
  setting("local-projects", {
    a: { id: "a", name: "One", rootPaths: [root, extra] },
    b: { id: "b", name: "Two", rootPaths: [blank] },
  });
  setting("pinned-project-ids", ["b"]);
  setting("project-order", ["a"]);
  state.exec(`
    CREATE TABLE projects(id TEXT, name TEXT, position INTEGER);
    CREATE TABLE project_roots(project_id TEXT, path TEXT, position INTEGER);
    CREATE TABLE thread_attachments(thread_id TEXT, attachment_type TEXT, payload TEXT);
    CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT, project_id TEXT, title TEXT, name TEXT,
      archived INTEGER DEFAULT 0, source TEXT DEFAULT 'vscode', preview TEXT DEFAULT 'visible',
      git_branch TEXT DEFAULT 'main', updated_at INTEGER DEFAULT 1, updated_at_ms INTEGER,
      attached_thread_parent_id TEXT, rollout_path TEXT);
    INSERT INTO projects VALUES ('s1', 'One', 0), ('s2', 'Two', 1);
  `);
  state.prepare("INSERT INTO project_roots VALUES ('s1', ?, 0), ('s1', ?, 1), ('s2', ?, 0)").run(root, extra, blank);
  history.exec(`CREATE TABLE thread_turns(thread_id TEXT, turn_id TEXT, status TEXT, rollout_ordinal INTEGER,
    PRIMARY KEY(thread_id, rollout_ordinal));
    CREATE TABLE thread_history_projection_state(thread_id TEXT PRIMARY KEY, next_rollout_byte_offset INTEGER)`);
  const add = (id, cwd = root, time = Date.now()) => {
    const path = join(home, "sessions", id + ".jsonl");
    state.prepare("INSERT INTO threads(id, cwd, updated_at_ms, title, rollout_path) VALUES(?, ?, ?, 'Title', ?)").run(id, cwd, time, path);
    return path;
  };
  const turn = (id, status, ordinal = 1) => history.prepare("INSERT INTO thread_turns VALUES(?, ?, ?, ?)").run(id, id + "-" + ordinal, status, ordinal);
  return { home, root, extra, blank, state, setting, add, history, turn };
}

test("preserves desktop projects without conversations, order, names and server ids", t => {
  const { home, root, extra, blank, add, state } = fixture(t);
  add("one", extra, 12345);
  state.exec("UPDATE threads SET name='User name'");
  assert.deepEqual(readCatalog(home), {
    locked: new Set(),
    projects: [{ cwd: blank, name: "Two", projectId: "s2" }, { cwd: root, name: "One", projectId: "s1" }],
    threads: [{ id: "one", cwd: extra, title: "User name", updatedAt: 12345, branch: "main", projectCwd: root, status: "unknown" }],
  });
});

test("focused reads keep live assignments, visibility and writer ownership without unrelated histories", t => {
  const { home, add, root, blank, turn, setting, state } = fixture(t);
  add("a");
  add("b");
  turn("a", "inProgress");
  const focused = () => readCatalog(home, { threadId: "a" });
  assert.deepEqual(focused().threads.map(x => [x.id, x.projectCwd, x.status]), [["a", root, "active"]]);
  assert.deepEqual(readCatalog(home, { threadId: "a' OR 1=1 --" }).threads, []);
  setting("thread-project-assignments", { a: { projectKind: "local", projectId: "b" } });
  writeFileSync(join(home, "thread-writer-locks", "a.lock"), "");
  assert.equal(focused().threads[0].projectCwd, blank);
  assert.ok(focused().locked.has("a"));
  state.exec("UPDATE threads SET archived=1 WHERE id='a'");
  assert.deepEqual(focused().threads, []);
  const projects = readCatalog(home, { projectsOnly: true });
  assert.deepEqual(projects.projects, readCatalog(home).projects);
  assert.equal(projects.threads.length, 0);
  assert.equal(projects.locked.size, 0);
});

test("uses server and desktop assignments plus worktree source roots while retaining the actual cwd", t => {
  const { home, root, extra, blank, state, setting, add } = fixture(t);
  const tree = join(home, "worktrees", "tree");
  add("assigned", blank, 3);
  add("worktree", tree, 2);
  add("server", extra, 1);
  setting("thread-project-assignments", { assigned: { projectKind: "local", projectId: "a" } });
  state.exec("UPDATE threads SET project_id='s2' WHERE id='server'");
  state.prepare("INSERT INTO thread_attachments VALUES('worktree', 'worktree', ?)").run(JSON.stringify({ sourceCwd: root }));
  assert.deepEqual(readCatalog(home).threads.map(({ id, cwd, projectCwd }) => [id, cwd, projectCwd]), [
    ["assigned", blank, root], ["worktree", tree, root], ["server", extra, blank],
  ]);
});

test("omits archived, background, subagent, attached, projectless and out-of-project conversations", t => {
  const { home, setting, state, add } = fixture(t);
  for (const id of ["archived", "exec", "agent", "attached", "projectless", "remote", "empty", "cli"]) add(id);
  add("elsewhere", join(home, "other"));
  setting("projectless-thread-ids", ["projectless"]);
  setting("thread-project-assignments", { remote: { projectKind: "remote", projectId: "a" } });
  state.exec(`
    UPDATE threads SET archived=1 WHERE id='archived';
    UPDATE threads SET source=id WHERE id IN ('cli','exec');
    UPDATE threads SET source='{"subagent":{}}' WHERE id='agent';
    UPDATE threads SET attached_thread_parent_id='parent' WHERE id='attached';
    UPDATE threads SET preview='' WHERE id='empty';
  `);
  assert.deepEqual(readCatalog(home).threads.map(x => x.id), ["cli"]);
});

test("uses latest turn metadata even for compressed histories and never treats a lock as a running task", t => {
  const { home, turn, add } = fixture(t);
  for (const status of ["completed", "failed", "interrupted", "inProgress"]) {
    add(status);
    turn(status, "completed");
    turn(status, status, 2);
    writeFileSync(join(home, "thread-writer-locks", status + ".lock"), "");
  }
  add("stale", undefined, 1000);
  turn("stale", "inProgress");
  const { locked, threads } = readCatalog(home);
  assert.deepEqual(locked, new Set(["completed", "failed", "interrupted", "inProgress"]));
  const actual = Object.fromEntries(threads.map(x => [x.id, [x.status, x.turnId]]));
  assert.deepEqual(actual, {
    completed: ["completed", undefined], interrupted: ["interrupted", undefined],
    failed: ["failed", undefined], inProgress: ["active", "inProgress-2"], stale: ["unknown", undefined],
  });
});

test("handles a lagging projection, partial final record and stale events outside the bounded tail", t => {
  const { home, add, turn, history, state } = fixture(t);
  const event = type => JSON.stringify({ type: "event_msg", payload: { type, turn_id: "new" } }) + "\n";
  const file = add("running");
  turn("running", "completed");
  history.exec("INSERT INTO thread_history_projection_state VALUES ('running', 0)");
  writeFileSync(file, event("task_started") + '{"type":"event_msg"');
  writeFileSync(add("huge"), event("task_started") + "x".repeat(70000));
  writeFileSync(add("ask"), event("task_started") + event("request_user_input"));
  writeFileSync(add("done"), event("task_started") + event("task_complete"));
  add("external");
  const external = join(home, "external.jsonl");
  writeFileSync(external, event("task_started"));
  state.prepare("UPDATE threads SET rollout_path=? WHERE id='external'").run(external);
  const actual = Object.fromEntries(readCatalog(home).threads.map(x => [x.id, x.status]));
  assert.deepEqual(actual, { running: "active", huge: "unknown", ask: "waiting", done: "completed", external: "unknown" });
  assert.equal(readCatalog(home).threads.find(x => x.id === "running").turnId, "new");
});

test("new work in a compacted rollout supersedes an older interrupted projection", t => {
  const { home, add, history, turn } = fixture(t);
  const file = add("compact");
  turn("compact", "interrupted");
  history.exec("ALTER TABLE thread_turns ADD COLUMN completed_at INTEGER");
  history.exec("INSERT INTO thread_history_projection_state VALUES ('compact', 26000000)");
  const now = Math.floor(Date.now() / 1000);
  history.prepare("UPDATE thread_turns SET completed_at=?").run(now - 60);
  const event = (type, seconds, item = "Reasoning") => JSON.stringify({
    timestamp: new Date((now + seconds) * 1000).toISOString(), type: "event_msg",
    payload: { type, turn_id: "new", item: { type: item } },
  }) + "\n";
  const current = () => readCatalog(home).threads[0];
  writeFileSync(file, event("item_completed", -120));
  assert.equal(current().status, "interrupted");
  writeFileSync(file, event("item_completed", -1, "CommandExecution"));
  assert.equal(current().status, "interrupted");
  writeFileSync(file, event("item_completed", -2) + event("item_completed", -1, "CommandExecution"));
  assert.equal(current().status, "active");
  assert.equal(current().turnId, "new");
  writeFileSync(file, event("task_complete", 0));
  assert.equal(current().status, "completed");
});

test("late command exits cannot revive a finished turn or take over a newer one", t => {
  const { home, add, turn } = fixture(t);
  const event = (type, turn_id, item) => JSON.stringify({ type: "event_msg", payload: { type, turn_id, item } }) + "\n";
  const exits = event("item_completed", "old", { type: "CommandExecution", status: "failed", exit_code: -1 }) +
    event("item_completed", "older", { type: "CommandExecution", status: "completed", exit_code: 0 });
  for (const [id, type, expected] of [
    ["done", "task_complete", "completed"], ["stop", "turn_aborted", "interrupted"],
    ["run", "task_started", "active"], ["ask", "request_user_input", "waiting"],
  ]) {
    const file = add(id);
    turn(id, "interrupted");
    writeFileSync(file, event(type, "latest") + exits);
    const [thread] = readCatalog(home, { threadId: id }).threads;
    assert.equal(thread.status, expected);
    assert.equal(thread.turnId, ["active", "waiting"].includes(expected) ? "latest" : undefined);
  }
  const file = add("indexed");
  turn("indexed", "completed");
  writeFileSync(file, exits);
  assert.equal(readCatalog(home, { threadId: "indexed" }).threads[0].status, "completed");
});

test("external rollout watches are private, scoped, multiplexed and released on revoke or shutdown", async t => {
  const { home, root, blank, add, turn } = fixture(t);
  const files = ["first", "second", "denied"].map(id => {
    const path = add(id, id === "denied" ? blank : root);
    writeFileSync(path, "");
    turn(id, "inProgress");
    return path;
  });
  const rpc = new EventEmitter();
  rpc.mode = "local";
  rpc.call = async method => method === "thread/read" ? { thread: {} } : { data: [] };
  const bridge = new Bridge(rpc, opts => readCatalog(home, opts));
  t.after(() => bridge.stopWatching());
  const phone = { projects: [root] }, other = { projects: [root] };
  const first = await bridge.history(phone, "first");
  assert(!JSON.stringify(first).includes("jsonl"));
  await bridge.history(other, "first");
  await bridge.history(phone, "second");
  await assert.rejects(bridge.history(phone, "denied"), { status: 404 });
  const events = [];
  bridge.on("change", (...args) => events.push(args));
  // macOS starts observing the file on the next event-loop iteration.
  await delay(20);
  const changed = async file => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 1500);
    try {
      const next = once(bridge, "change", { signal: abort.signal });
      for (let i = 0; i < 8; i++) appendFileSync(file, "{}\n");
      await next;
    } finally { clearTimeout(timer); }
  };
  await changed(files[0]);
  await changed(files[1]);
  bridge.stopWatching(phone);
  await changed(files[0]);
  appendFileSync(files[1], "{}\n");
  appendFileSync(files[2], "{}\n");
  await delay(200);
  assert.deepEqual(events, [[], [], []]);
  appendFileSync(files[0], "{}\n");
  rpc.emit("close");
  await delay(200);
  assert.equal(events.length, 3);
});

test("rollout observation does not follow arbitrary, nonfocused or redirected files", t => {
  const { home, add } = fixture(t);
  const path = add("real");
  writeFileSync(path, "");
  assert.equal(watchRollout({ id: "real", path }), undefined);
  assert.equal(watchRollout(readCatalog(home).threads[0]), undefined);
  symlinkSync(path, add("link"));
  assert.equal(watchRollout(readCatalog(home, { threadId: "link" }).threads[0]), undefined);
});

test("empty homes stay empty and the app-server project index works without desktop settings", t => {
  const { home, root, add } = fixture(t);
  const other = join(home, "empty");
  mkdirSync(other);
  assert.deepEqual(readCatalog(other), { projects: [], threads: [], locked: new Set() });
  assert.deepEqual(readdirSync(other), []);
  const settings = new DatabaseSync(join(home, ".codex-global-state.sqlite"));
  settings.exec("DELETE FROM settings");
  settings.close();
  add("one");
  const catalog = readCatalog(home);
  assert.equal(catalog.projects.length, 2);
  assert.equal(catalog.threads[0].projectCwd, root);
});
