import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

for (const plugin of ["automation", "pet"]) {
  test(`standard stdio initializes and calls the packaged ${plugin} server`, (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "devlauncher-stdio-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const inbox = path.join(directory, "events.jsonl");
    const tool = plugin === "automation" ? "devlauncher_list_workflows" : "pet_set_status";
    const args = plugin === "automation" ? {} : { status: "idle", message: "标准客户端验证" };
    const requests = [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-smoke", version: "1" } } },
      { method: "notifications/initialized" },
      { id: 2, method: "ping" },
      { id: 3, method: "tools/list" },
      { id: 4, method: "tools/call", params: { name: tool, arguments: args } },
    ];
    const server = `plugins/devlauncher-${plugin}/mcp/devlauncher-${plugin}-mcp.mjs`;
    const run = spawnSync(process.execPath, [server], {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: { ...process.env, DEVLAUNCHER_CONFIG_PATH: path.join(directory, "keyboard.yaml"), DEVLAUNCHER_PET_MCP_INBOX: inbox },
      input: requests.map((req) => JSON.stringify({ jsonrpc: "2.0", ...req }) + "\n").join(""),
      encoding: "utf8",
      timeout: 15000,
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    const replies = run.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(replies.map((reply) => reply.id), [1, 2, 3, 4]);
    assert.equal(replies[0].result.serverInfo.name, `devlauncher-${plugin}-mcp`);
    assert.deepEqual(replies[1].result, {});
    assert.ok(replies[2].result.tools.some(({ name }) => name === tool));
    assert.ok(replies[3].result.content.length);
    assert.ok(!replies[3].result.isError);
    if (plugin === "automation") assert.equal(replies[3].result.structuredContent.ok, true);
    else assert.equal(JSON.parse(readFileSync(inbox, "utf8")).message, args.message);
  });
}
