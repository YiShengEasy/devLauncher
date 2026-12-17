import { describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  buildLocalImport, configDirectory, currentLocalSource, importSuggestion, listedConfigFile,
  localConfigFile, sameLocalSource, validateConfig, type LocalPlan,
} from "./localLaunch";
import { nextLaunchPlan, type LaunchPlan } from "./launchPlans";
import type { OperationsProject } from "./model";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const source: LocalPlan = {
  catalog: "/work/profiles.local.json", profile: "demo", plan: "local", digest: "v1", root: "/work/demo",
  note: "", configFile: "/work/demo/app.yaml", configEnv: null, selectable: true, extensions: [".yaml", ".yml"],
  services: [
    { name: "API", stepId: "api", worktree: "/work/demo", ports: [8111, 8222],
      healthPath: "/health", command: "server -f {config}", reuse: false },
    { name: "Web", stepId: "web", worktree: "/work/demo-web", ports: [5173],
      healthPath: null, command: "npm run dev", reuse: false },
  ],
};
const opts = { projectName: "Demo 本地", planName: "联调", config: null };
const previous: OperationsProject = {
  id: "original-project", name: "Demo 前后端", workflowId: "workflow", relatedWorkflowIds: ["test"],
  group: "开发", color: "blue", favorite: true, ports: [9090], localDirectory: "/work/other",
  services: [{ id: "old", name: "旧检查", port: 9090, url: "" }],
  launchPlans: [{ id: "test", name: "测试", target: { type: "workflow", workflowId: "test" } }],
  defaultPlanId: "test",
};

function ids() {
  let n = 0;
  return () => `generated-${++n}`;
}

describe("local configuration shortcuts", () => {
  const project = { ...previous, localDirectory: source.root };
  const plan = (config?: string | null): LaunchPlan => ({
    id: "local", name: "本机", target: {
      type: "local", catalog: source.catalog, digest: source.digest,
      profile: source.profile, plan: source.plan, config,
    },
  });

  it("resolves defaults and prefers an explicit in-project file", () => {
    const fixed = { ...source, selectable: false, configFile: "etc/app.yaml" };
    const file = localConfigFile(project, plan(null), fixed)!;
    expect(file).toEqual({ projectId: project.id, planId: "local", root: source.root, path: "etc/app.yaml" });
    expect(configDirectory(file)).toBe("etc");
    expect(configDirectory(localConfigFile(project, plan(), source)!)).toBe("");
    const override = plan("/work/demo/profiles/SL.yml");
    expect(localConfigFile(project, override, source)?.path).toBe("profiles/SL.yml");
    expect(localConfigFile(project, override, fixed)).toBeUndefined();
    expect(localConfigFile(project, override, { ...source, configFile: null })?.path).toBe("profiles/SL.yml");
    expect(localConfigFile(project, plan(), { ...source, configFile: null })).toBeUndefined();
  });

  it("rejects stale, unrelated or unsafe configuration paths without falling back to a default", () => {
    expect(localConfigFile(previous, plan(), source)).toBeUndefined();
    expect(localConfigFile(project, previous.launchPlans![0], source)).toBeUndefined();
    expect(localConfigFile(project, plan(), { ...source, digest: "stale" })).toBeUndefined();
    expect(localConfigFile(project, plan(), { ...source, profile: "unrelated" })).toBeUndefined();
    for (const file of ["app.yaml", "/work/demo2/app.yaml", "/work/demo/other.ini", ""]) {
      expect(localConfigFile(project, plan(file), source)).toBeUndefined();
    }
    for (const configFile of ["../app.yaml", "/work/demo/../app.yaml", "/work/other/app.yaml",
      "etc//app.yaml", "~/app.yaml", "etc\\app.yaml", "etc/app.txt", "/work/demo"]) {
      expect(localConfigFile(project, plan(), { ...source, configFile, extensions: [] })).toBeUndefined();
    }
  });

  it("only offers a listed regular file within the editor size limit", () => {
    const file = localConfigFile(project, plan(), source)!;
    const entry = { directory: false, path: file.path, size: 1024 * 1024 };
    expect(listedConfigFile(file, [entry])).toBe(true);
    expect(listedConfigFile(file, [])).toBe(false);
    expect(listedConfigFile(file, [{ ...entry, directory: true }])).toBe(false);
    expect(listedConfigFile(file, [{ ...entry, path: "other.yaml" }])).toBe(false);
    expect(listedConfigFile(file, [{ ...entry, size: entry.size + 1 }])).toBe(false);
  });

  it("checks the catalog again on entry and fails if the digest changed", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(source).mockResolvedValueOnce({ ...source, digest: "v2" });
    await expect(currentLocalSource(plan())).resolves.toEqual(source);
    await expect(currentLocalSource(plan())).rejects.toThrow("已变更");
    expect(vi.mocked(invoke).mock.calls).toEqual(Array(2).fill(["local_launch_inspect", { catalog: source.catalog, profile: "demo", plan: "local", digest: "v1" }]));
  });
});

describe("local launch plan import", () => {
  it("creates a local default and binds every port to its own working tree and step", () => {
    const config = "/work/demo/etc/development.yml";
    const { project, planId } = buildLocalImport(source, { ...opts, config }, ids());
    expect(project).toMatchObject({ environment: "local", localDirectory: source.root, defaultPlanId: planId });
    expect(nextLaunchPlan(project)).toEqual({ id: planId, name: opts.planName, target: {
      type: "local", profile: source.profile, plan: source.plan, catalog: source.catalog, digest: source.digest, config,
    } });
    expect(project.services).toMatchObject([
      { port: 8111, health: { protocol: "http", path: "/health", expectedStatus: 200, timeoutMs: 2000 },
        launch: { planId, stepId: "api", worktree: source.root } },
      { port: 8222, health: null, launch: { planId, stepId: "api", worktree: source.root } },
      { port: 5173, health: null, launch: { planId, stepId: "web", worktree: "/work/demo-web" } },
    ]);
    expect(new Set(project.services?.map(s => s.id)).size).toBe(3);
  });

  it("keeps the existing workflow, explicit or implicit default, and unrelated checks intact", () => {
    const snapshot = structuredClone(previous);
    const { project } = buildLocalImport(source, { ...opts, existing: previous }, ids());
    expect(previous).toEqual(snapshot);
    expect(project).toMatchObject({ id: previous.id, name: previous.name, workflowId: previous.workflowId,
      ports: previous.ports, localDirectory: previous.localDirectory, relatedWorkflowIds: previous.relatedWorkflowIds });
    expect(project.services?.[0]).toEqual(previous.services?.[0]);
    expect(nextLaunchPlan(project)).toEqual(previous.launchPlans?.[0]);
    const base = { ...previous, defaultPlanId: undefined };
    const result = buildLocalImport(source, { ...opts, existing: base }, ids());
    expect(nextLaunchPlan(result.project)?.target).toEqual({ type: "workflow", workflowId: "workflow" });
  });

  it("updates only an explicitly confirmed matching source and retains service identities", () => {
    const { project, planId } = buildLocalImport(source, { ...opts, existing: previous }, ids());
    const changed = { ...source, digest: "v2", services: [source.services[0]] };
    const options = { ...opts, existing: project };
    expect(() => buildLocalImport(changed, options, ids())).toThrow("确认");
    const result = buildLocalImport(changed, { ...options, replaceId: planId }, ids());
    expect(result.planId).toBe(planId);
    expect(result.project.launchPlans).toHaveLength(2);
    expect(result.project.launchPlans?.[1].target).toMatchObject({ digest: "v2" });
    expect(result.project.services).toEqual(project.services?.slice(0, 3));
    expect(result.project.defaultPlanId).toBe(previous.defaultPlanId);
    expect(importSuggestion(project, source)).toBe("已导入");
    expect(sameLocalSource(project.launchPlans![1], { ...source, profile: "different" })).toBe(false);
    expect(() => buildLocalImport({ ...changed, catalog: "/other.json" },
      { ...options, replaceId: planId }, ids())).toThrow("其他方案");
  });

  it("allows production only after confirmation and never overwrites unrelated targets", () => {
    const existing = { ...previous, environment: "production" as const };
    expect(importSuggestion(previous, source)).toBe("名称相近");
    expect(importSuggestion({ ...previous, name: "demo2" }, source)).toBe("");
    expect(importSuggestion({ ...previous, name: "Demo Video" }, source)).toBe("");
    expect(importSuggestion({ ...previous, name: "Demo Video" }, { ...source, profile: "demo-video" })).toBe("名称相近");
    expect(() => buildLocalImport(source, { ...opts, existing }, ids())).toThrow("生产");
    const confirmed = { ...opts, existing, confirmProduction: true };
    expect(buildLocalImport(source, confirmed, ids()).project.environment).toBe("production");
    for (const planName of ["测试", " 原启动工作流 "]) {
      expect(() => buildLocalImport(source, { ...confirmed, planName }, ids())).toThrow("其他方案");
    }
  });

  it("rejects unsupported or out-of-project config overrides", () => {
    for (const path of ["/work/demo2/a.yml", "/work/demo/../other/a.yml", "/work/demo/a.ini"]) {
      expect(() => validateConfig(source, path)).toThrow();
    }
    expect(() => validateConfig({ ...source, selectable: false }, "/work/demo/app.yaml")).toThrow("固定");
    expect(() => validateConfig(source, "/work/demo/config/app.YAML")).not.toThrow();
  });

  it("avoids duplicate ports, conflicts with dependency checks, and truncating a full project", () => {
    const bad = { ...source, services: [source.services[0], source.services[0]] };
    expect(() => buildLocalImport(bad, opts, ids())).toThrow("重复");
    const dependency = { name: "external", port: 8111, url: "", checkOnly: true };
    const existing = { ...previous, services: [dependency] };
    expect(() => buildLocalImport(source, { ...opts, existing }, ids())).toThrow("外部依赖");
    const full = { ...previous, services: Array.from({ length: 6 }, (_, i) => ({ ...dependency, port: 6000 + i })) };
    expect(() => buildLocalImport(source, { ...opts, existing: full }, ids())).toThrow("8 条");
  });
});
