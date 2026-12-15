import { describe, expect, it, vi } from "vitest";
import { BUILTIN_FEATURES } from "@/builtins/catalog";
import type { OperationsProject } from "@/operations/model";
import type { KeyboardConfig } from "@/types/actions";
import { executeLauncherAction } from "./actionExecutor";
import {
  buildBuiltinActionRecords, buildKeyboardActionRecords, buildProjectActionRecords,
  defaultSearchRecords, failureSearchTerm, mergeActionRecords, searchActionRecords, searchRecentFailures,
} from "./actionIndex";

const project: OperationsProject = {
  id: "a", name: "Demo 前后端", group: "开发", environment: "test", favorite: false,
  workflowId: "wf", color: "blue", ports: [8080], localDirectory: "/private/root",
  services: [{ name: "API", url: "https://example.test/private", port: 8888 }],
  launchPlans: [{
    id: "plan-a", name: "集成环境",
    target: { type: "local", catalog: "/private/file", profile: "demo", plan: "staging", digest: "private" },
  }],
};
const config: KeyboardConfig = {
  pages: [{ name: "运维", keys: {
    A: { action: { type: "builtin", feature: "operations", name: "老入口" } },
    B: { action: { type: "builtin", feature: "operations", name: "运维桌面" } },
    C: { action: { type: "workflow", name: project.name, workflowId: "wf" } },
  } }],
  workflows: [{ id: "wf", name: "本机启动", enabled: true, description: "", failurePolicy: "stop", steps: [], createdAt: "", updatedAt: "" }],
};
const projects = buildProjectActionRecords([
  project, { ...project, id: "b", name: "其他项目", favorite: true, environment: "local", launchPlans: [] },
], config);
const tools = buildBuiltinActionRecords(Object.values(BUILTIN_FEATURES));
const records = mergeActionRecords([...projects, ...tools], buildKeyboardActionRecords(config), [
  { id: "project:deleted", title: "上次的项目", lastUsedAt: 1 },
  { id: "keyboard:0:C", title: project.name, lastUsedAt: 2 },
  { id: "builtin:operations", title: "工作台", lastUsedAt: 3 },
]);

describe("project search", () => {
  it("indexes projects without service URLs, local paths or config contents", () => {
    for (const query of ["demo 前后端", "demo 测试 8888", "API demo", "8080 集成", "staging test", "本机启动 测试"]) {
      expect(searchActionRecords(records, query)[0]?.record.id, query).toBe("project:a");
    }
    expect(JSON.stringify(projects)).not.toContain("private");
  });

  it("keeps a shared workflow independent while prioritizing its same-name project", async () => {
    const invoke = vi.fn();
    const matches = searchActionRecords(records, project.name);
    expect(matches.map(match => match.record.id)).toEqual(["project:a", "keyboard:0:C"]);
    await executeLauncherAction(matches[0].record, { invoke });
    expect(invoke.mock.calls).toEqual([["show_operations_window", { projectId: "a" }]]);
    await executeLauncherAction(matches[1].record, { invoke });
    expect(invoke).toHaveBeenLastCalledWith("run_workflow", { workflowId: "wf" });
  });

  it("folds launch aliases into a single project search result without changing keyboard execution", async () => {
    const invoke = vi.fn();
    const bindings = buildKeyboardActionRecords({ pages: [{ name: "运维", keys: {
      C: { action: { type: "workflow", name: "启动全栈", workflowId: "wf" } },
      D: { action: { type: "workflow", name: "启动测试环境", workflowId: "WF" } },
      E: { action: { type: "workflow", name: "归档日志", workflowId: "archive" } },
    } }] });
    const catalog = buildProjectActionRecords([{
      ...project, relatedWorkflowIds: ["archive"], launchPlans: [
        { id: "dev", name: "本地", target: { type: "workflow", workflowId: "wf" } },
        { id: "test", name: "集成", target: { type: "workflow", workflowId: "WF" } },
      ],
    }], config);
    const merged = mergeActionRecords(catalog, bindings, [
      { id: bindings[1].id, title: "旧的按键内容", lastUsedAt: 90 },
      { id: bindings[0].id, title: bindings[0].title, lastUsedAt: 42 },
      { id: "project:a", title: project.name, lastUsedAt: 5 },
    ]);
    expect(defaultSearchRecords(merged, []).map(item => item.id)).toEqual(["project:a"]);
    expect(merged.find(item => item.id === "project:a")?.lastUsedAt).toBe(42);
    for (const query of ["启动全栈", "启动测试环境", "本机启动", "运维 / C", "运维 / D"]) {
      const results = searchActionRecords(merged, query);
      expect(results.map(r => r.record.id), query).toEqual(["project:a"]);
    }
    await executeLauncherAction(searchActionRecords(merged, "启动全栈")[0].record, { invoke });
    await executeLauncherAction(bindings[0], { invoke });
    await executeLauncherAction(searchActionRecords(merged, "归档日志")[0].record, { invoke });
    expect(invoke.mock.calls).toEqual([
      ["show_operations_window", { projectId: "a" }],
      ["run_workflow", { workflowId: "wf" }],
      ["run_workflow", { workflowId: "archive" }],
    ]);
  });

  it("recognizes frontend/backend service pairs and aliases of existing launch workflows", () => {
    const [item] = buildProjectActionRecords([{
      ...project, name: "demo", services: [
        { name: "前端", port: 5173, url: "" }, { name: "后端", port: 8888, url: "" },
      ],
    }], config);
    const workflow = { ...buildKeyboardActionRecords(config)[2], title: "本机启动", lastUsedAt: 3 };
    for (const query of ["demo 前后端", "本机启动", "本机"]) {
      expect(searchActionRecords([workflow, item], query)[0].record.id).toBe("project:a");
    }
  });

  it("keeps failure order from the backend and only navigates to matching project + run pairs", async () => {
    const invoke = vi.fn();
    const failures = [
      { projectId: "b", runId: "second", startedAt: 2 },
      { projectId: "deleted", runId: "unknown", startedAt: 1 },
      { projectId: "a", runId: "first", startedAt: 1 },
    ];
    expect(searchRecentFailures(records, failures, "最近失败").map(item => item.runId)).toEqual(["second", "first"]);
    const matches = searchRecentFailures(records, failures, "demo 失败");
    expect(matches).toHaveLength(1);
    await executeLauncherAction(matches[0], { invoke });
    expect(invoke.mock.calls).toEqual([["show_operations_window", { projectId: "a", runId: "first" }]]);
  });

  it("only treats a separate failure filter as a history search", () => {
    expect(failureSearchTerm("最近失败")).toBe("");
    expect(failureSearchTerm("   运行失败记录   demo   测试  ")).toBe("demo 测试");
    expect(failureSearchTerm("demo 最近启动失败")).toBe("demo");
    for (const query of ["失败重试", "部署失败", "校验失败记录", "项目 失败 处理"]) {
      expect(failureSearchTerm(query)).toBeUndefined();
      const catalog = buildProjectActionRecords([{ ...project, name: query }], config);
      expect(searchActionRecords(catalog, query)[0].record.id).toBe("project:a");
    }
  });

  it("merges existing shortcuts while preserving aliases, key names and the native route", async () => {
    const invoke = vi.fn();
    for (const query of ["项目工作台", "运维桌面", "老入口", "运维 / A"]) {
      const matches = searchActionRecords(records, query);
      expect(matches.map(item => item.record.id)).toEqual(["builtin:operations"]);
    }
    await executeLauncherAction(searchActionRecords(records, "老入口")[0].record, { invoke });
    expect(invoke.mock.calls).toEqual([["show_operations_window"]]);
  });

  it("only shows live records, keeping favorites first and shortcuts out of recent rows", () => {
    expect(searchActionRecords(records, "上次的项目")).toEqual([]);
    expect(searchActionRecords(records, "zzz")).toEqual([]);
    expect(defaultSearchRecords(records, tools).map(item => item.id)).toEqual(["project:b", "project:a", "keyboard:0:C"]);
  });
});
