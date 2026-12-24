import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("standard stdio initializes and calls the packaged automation server", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "devlauncher-stdio-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tool = "devlauncher_list_workflows";
  const requests = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-smoke", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "ping" },
    { id: 3, method: "tools/list" },
    { id: 4, method: "tools/call", params: { name: tool, arguments: {} } },
  ];
  const server = "plugins/devlauncher-automation/mcp/devlauncher-automation-mcp.mjs";
  const run = spawnSync(process.execPath, [server], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...process.env, DEVLAUNCHER_CONFIG_PATH: path.join(directory, "keyboard.yaml") },
    input: requests.map((req) => JSON.stringify({ jsonrpc: "2.0", ...req }) + "\n").join(""),
    encoding: "utf8",
    timeout: 15000,
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  const replies = run.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(replies.map((reply) => reply.id), [1, 2, 3, 4]);
  assert.equal(replies[0].result.serverInfo.name, "devlauncher-automation-mcp");
  assert.deepEqual(replies[1].result, {});
  assert.ok(replies[2].result.tools.some(({ name }) => name === tool));
  assert.ok(replies[3].result.content.length);
  assert.ok(!replies[3].result.isError);
  assert.equal(replies[3].result.structuredContent.ok, true);
});
