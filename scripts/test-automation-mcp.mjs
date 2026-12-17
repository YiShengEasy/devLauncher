#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "devlauncher-automation-mcp-"));
const projectRoot = path.join(testDirectory, "fixture-project");
const projectId = "project-mcp-fixture";
fs.mkdirSync(projectRoot, { recursive: true });
fs.writeFileSync(
  path.join(projectRoot, "package.json"),
  JSON.stringify({ scripts: { test: "vitest run" } }),
);
fs.writeFileSync(
  path.join(testDirectory, "projecttasks_data.json"),
  JSON.stringify({
    schemaVersion: 2,
    projectProfiles: [{
      id: projectId,
      name: "fixture-project",
      root: projectRoot,
      createdAt: Date.now(),
      lastVisitedAt: Date.now(),
      status: "ready",
    }],
    projects: [],
    taskFavorites: [],
    configFavorites: [],
    lastRoot: projectRoot,
  }),
);
const child = spawn("node", ["mcp/devlauncher-automation-mcp.mjs"], {
  cwd: root,
  env: {
    ...process.env,
    DEVLAUNCHER_CONFIG_PATH: path.join(testDirectory, "keyboard.yaml"),
  },
  stdio: ["pipe", "pipe", "inherit"],
});

let input = Buffer.alloc(0);
const pending = new Map();

function send(id, method, params = {}) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  child.stdin.write(body);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP timeout: ${method}`)), 30000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
  });
}

function consume() {
  while (true) {
    const headerEnd = input.indexOf("\r\n\r\n");
    if (headerEnd < 0) return;
    const header = input.subarray(0, headerEnd).toString("utf8");
    const match = header.match(/content-length:\s*(\d+)/i);
    if (!match) throw new Error("Missing Content-Length");
    const length = Number(match[1]);
    const start = headerEnd + 4;
    const end = start + length;
    if (input.length < end) return;
    const message = JSON.parse(input.subarray(start, end).toString("utf8"));
    input = input.subarray(end);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  }
}

child.stdout.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  consume();
});

try {
  const initialized = await send(1, "initialize", { protocolVersion: "2024-11-05" });
  if (initialized.result?.serverInfo?.name !== "devlauncher-automation-mcp") {
    throw new Error("Unexpected MCP server info");
  }

  const listed = await send(2, "tools/list");
  const names = listed.result?.tools?.map((tool) => tool.name) ?? [];
  const requiredTools = [
    "devlauncher_preview_workflow",
    "devlauncher_apply_workflow",
    "devlauncher_list_projects",
    "devlauncher_list_project_tasks",
    "devlauncher_preview_project_task",
    "devlauncher_list_run_history",
    "devlauncher_get_run_diagnostics",
    "devlauncher_list_capabilities",
    "devlauncher_get_capability",
    "devlauncher_list_operations_projects",
    "devlauncher_get_operations_status",
    "devlauncher_select_operations_plan",
    "devlauncher_prepare_operations_project",
    "devlauncher_start_operations_project",
    "devlauncher_stop_operations_project",
    "devlauncher_restart_operations_project",
  ];
  if (requiredTools.some((name) => !names.includes(name))) {
    throw new Error("Required workflow tools are missing");
  }

  const previewed = await send(3, "tools/call", {
    name: "devlauncher_preview_workflow",
    arguments: {
      workflow: {
        name: "MCP protocol test",
        configFiles: [{ id: "qa", name: "QA", path: "config/qa.json" }],
        defaultConfigId: "qa",
        steps: [{
          name: "Wait",
          action: { type: "script", name: "Wait", shell: "terminal", content: "exit 0" },
          retry: { maxAttempts: 3, delayMs: 10 },
        }],
      },
    },
  });
  if (previewed.result?.structuredContent?.ok !== true) {
    throw new Error("Workflow preview failed");
  }

  const preview = previewed.result.structuredContent;
  const original = preview.data.workflow;
  assert.equal(original.defaultConfigId, "qa");
  assert.deepEqual(original.configFiles, [{ id: "qa", name: "QA", path: "config/qa.json" }]);
  async function workflowCall(id, name, args) {
    const response = await send(id, "tools/call", { name: "devlauncher_" + name, arguments: args });
    const result = response.result.structuredContent;
    assert.equal(result.ok, true, result.message);
    return result;
  }
  await workflowCall(101, "apply_workflow", { expectedRevision: preview.revision, workflow: original });
  const loaded = await workflowCall(102, "get_workflow", { identifier: original.id });
  const renamed = { ...loaded.data, name: "改名后的工作流" };
  const checked = await workflowCall(103, "preview_workflow", { workflow: renamed });
  await workflowCall(104, "apply_workflow", { expectedRevision: checked.revision, workflow: checked.data.workflow });
  const saved = await workflowCall(105, "get_workflow", { identifier: original.id });
  assert.deepEqual({ ...saved.data, updatedAt: renamed.updatedAt }, renamed);

  const capabilities = await send(9, "tools/call", {
    name: "devlauncher_list_capabilities",
    arguments: {},
  });
  const capabilityIds = capabilities.result?.structuredContent?.data?.map((item) => item.id) ?? [];
  const requiredCapabilityIds = ["clipboard.read_text", "text.replace"];
  if (process.platform === "darwin") {
    requiredCapabilityIds.push("ocr.recognize", "translation.translate");
  } else if (process.platform === "win32") {
    requiredCapabilityIds.push("ocr.recognize");
  }
  if (requiredCapabilityIds.some((id) => !capabilityIds.includes(id))) {
    throw new Error("Workflow capability discovery failed");
  }

  const capabilityPreview = await send(10, "tools/call", {
    name: "devlauncher_preview_workflow",
    arguments: {
      workflow: {
        name: "Capability protocol test",
        steps: [{
          id: "read-step",
          name: "Read clipboard",
          action: {
            type: "capability",
            name: "Read clipboard",
            capabilityId: "clipboard.read_text",
            inputs: {},
          },
        }],
      },
    },
  });
  if (capabilityPreview.result?.structuredContent?.ok !== true) {
    throw new Error("Capability workflow preview failed");
  }

  const projects = await send(4, "tools/call", {
    name: "devlauncher_list_projects",
    arguments: {},
  });
  if (projects.result?.structuredContent?.ok !== true) {
    throw new Error("Project listing failed");
  }

  const tasks = await send(5, "tools/call", {
    name: "devlauncher_list_project_tasks",
    arguments: { projectId },
  });
  const taskData = tasks.result?.structuredContent?.data?.tasks ?? [];
  if (tasks.result?.structuredContent?.ok !== true || taskData[0]?.sourceKey !== "test") {
    throw new Error("Project task discovery failed");
  }
  const serializedTasks = JSON.stringify(tasks.result?.structuredContent);
  if (serializedTasks.includes(projectRoot) || serializedTasks.includes("vitest run")) {
    throw new Error("Project task output exposed a path or command");
  }

  const taskPreview = await send(6, "tools/call", {
    name: "devlauncher_preview_project_task",
    arguments: {
      projectId,
      provider: "package",
      sourceKey: "test",
      file: "package.json",
      taskName: "test",
    },
  });
  if (taskPreview.result?.structuredContent?.data?.resolvable !== true) {
    throw new Error("Project task reference preview failed");
  }

  const history = await send(7, "tools/call", {
    name: "devlauncher_list_run_history",
    arguments: {},
  });
  if (history.result?.structuredContent?.ok !== true) {
    throw new Error("Run history listing failed");
  }

  const attempt = {
    id: "failure", startedAt: 10, finishedAt: 11, workflowId: "wf1", workflowName: "demo",
    projectId: "task-project", trigger: "manual", status: "failed",
    operationsLaunch: { projectId, planId: "qa", name: "QA" },
    recipeRevision: "abc", worktreeId: "tree-a",
    steps: [{ stepId: "launch", name: "test", status: "failed", attempt: 1,
      message: "DO_NOT_EXPOSE", output: projectRoot,
      failure: { code: "PROCESS_EXIT", exitCode: 23 } }],
  };
  fs.writeFileSync(path.join(testDirectory, "workflow_run_history.json"), JSON.stringify({
    records: [
      { ...attempt, id: "newer", startedAt: 20, status: "succeeded", steps: [] },
      { ...attempt, id: "other", startedAt: 30, operationsLaunch: { ...attempt.operationsLaunch, projectId: "other" } },
      attempt,
    ],
  }));
  const diagnose = async (id, args) => {
    const result = await send(id, "tools/call", { name: "devlauncher_get_run_diagnostics", arguments: args });
    const output = JSON.stringify(result);
    assert(!output.includes(projectRoot) && !output.includes("DO_NOT_EXPOSE"));
    return result.result.structuredContent;
  };
  const latestFailure = (await diagnose(150, { projectId, failedOnly: true })).data;
  assert.equal(latestFailure.runId, "failure");
  assert.equal(latestFailure.planId, "qa");
  assert.equal(latestFailure.steps[0].failure.exitCode, 23);
  assert.equal(latestFailure.worktreeId, "tree-a");
  assert.equal((await diagnose(151, { projectId })).data.runId, "newer");
  assert.deepEqual((await diagnose(152, { runId: "failure" })).data, latestFailure);
  assert.equal((await diagnose(153, { projectId, runId: "other" })).code, "RUN_NOT_FOUND");
  assert.equal((await diagnose(154, {})).code, "INVALID_REQUEST");
  assert.equal((await diagnose(155, { projectId, plan: "qa" })).code, "INVALID_REQUEST");
  const sanitized = await send(156, "tools/call", { name: "devlauncher_list_run_history", arguments: {} });
  assert.equal(sanitized.result.structuredContent.ok, true);
  assert(!JSON.stringify(sanitized).includes("DO_NOT_EXPOSE"));
  assert(!JSON.stringify(sanitized).includes(projectRoot));

  const offline = await send(11, "tools/call", {
    name: "devlauncher_list_operations_projects",
    arguments: {},
  });
  if (offline.result?.structuredContent?.ok !== false) {
    throw new Error("Operations control should reject an offline app");
  }

  // Exercise the MCP -> CLI -> authenticated desktop request contract.
  const requests = [];
  const server = net.createServer((socket) => {
    let bytes = "";
    socket.on("data", (chunk) => {
      bytes += chunk;
      if (!bytes.endsWith("\n")) return;
      requests.push(JSON.parse(bytes));
      socket.end(JSON.stringify({ ok: true, data: { projectId, planId: "qa" } }) + "\n");
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    fs.writeFileSync(path.join(testDirectory, "operations-control.json"), JSON.stringify({
      port: server.address().port, token: "fixture-token",
    }), { mode: 0o600 });
    const invalid = await send(19, "tools/call", {
      name: "devlauncher_start_operations_project", arguments: { projectId, expectedRevision: 7, environment: "testing" },
    });
    assert.equal(invalid.result?.structuredContent?.code, "INVALID_REQUEST");
    assert.equal(requests.length, 0);
    for (const [index, [tool, action]] of [
      ["devlauncher_select_operations_plan", "select"],
      ["devlauncher_prepare_operations_project", "prepare"],
      ["devlauncher_start_operations_project", "start"],
      ["devlauncher_restart_operations_project", "restart"],
    ].entries()) {
      const args = { projectId, planId: "qa", expectedRevision: 7 };
      const reply = await send(20 + index, "tools/call", { name: tool, arguments: args });
      assert.equal(reply.result?.structuredContent?.ok, true);
      assert.deepEqual(requests[index], { ...args, token: "fixture-token", action });
    }
    const unchanged = await send(24, "tools/call", {
      name: "devlauncher_restart_operations_project", arguments: { projectId, expectedRevision: 7 },
    });
    assert.equal(unchanged.result.structuredContent.ok, true);
    assert.deepEqual(requests.at(-1), { token: "fixture-token", action: "restart", projectId, expectedRevision: 7 });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const rejected = await send(8, "tools/call", {
    name: "devlauncher_run_project_task",
    arguments: {},
  });
  if (rejected.result?.structuredContent?.code !== "UNKNOWN_TOOL") {
    throw new Error("Unsupported execution tool was not rejected");
  }
  const audit = fs.readFileSync(path.join(testDirectory, "automation_audit.jsonl"), "utf8");
  if (!audit.includes(projectId) || audit.includes(projectRoot) || audit.includes("vitest run")) {
    throw new Error("Automation audit was missing or exposed sensitive project details");
  }
  process.stdout.write("automation MCP protocol test passed\n");
} finally {
  child.kill();
  fs.rmSync(testDirectory, { recursive: true, force: true });
}
