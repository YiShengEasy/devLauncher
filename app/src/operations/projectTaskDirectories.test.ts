import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Action, WorkflowDefinition } from "@/types/actions";
import { nextLaunchPlan, type LaunchPlan } from "./launchPlans";
import type { OperationsProject } from "./model";
import { projectTaskDirectories } from "./projectTaskDirectories";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const ipc = vi.mocked(invoke);
const project: OperationsProject = {
  id: "demo", name: "Demo", group: "", color: "blue", favorite: true,
  localDirectory: "/work/common", workflowId: "start", ports: [],
};
const task: LaunchPlan = {
  id: "task", name: "Demo", target: { type: "task", projectId: "ui", provider: "package",
    sourceKey: "dev", file: "package.json", taskName: "dev", arguments: [] },
};
const script = (content: string): Action => ({ type: "script", name: "", shell: "terminal", content });
const workflow = (...actions: Action[]): WorkflowDefinition => ({
  id: "start", name: "Demo", description: "", enabled: true, failurePolicy: "stop", createdAt: "", updatedAt: "",
  steps: actions.map((action, i) => ({ id: String(i), name: "", enabled: true, action,
    condition: { type: "always" }, completion: { type: "action_resolved" }, delayMs: 0 })),
});

describe("workbench task directories", () => {
  beforeEach(() => { ipc.mockReset(); });

  it("uses only the referenced profile and never guesses by name or a stale fallback", async () => {
    ipc.mockResolvedValueOnce([
      { id: "other", name: "Demo", root: "/work/other", status: "ready" },
      { id: "ui", name: "Demo", root: "/work/ui", status: "ready" },
    ]).mockResolvedValueOnce([{ id: "ui", status: "missing", root: "/work/ui" }]);
    expect(await projectTaskDirectories(project, task, [])).toEqual(["/work/ui"]);
    expect(ipc).toHaveBeenCalledWith("list_project_profiles");
    expect(await projectTaskDirectories(project, task, [])).toEqual([]);
  });

  it("offers enabled step directories once, across separate worktrees", async () => {
    const definition = workflow(script("cd '/work/Api v2' && run"), script("cd /work/ui\nrun"),
      script('cd "/work/ui/" && run'), script("cd /work/disabled && run"),
      { type: "project_task", name: "dev", projectId: "worker", provider: "package", sourceKey: "dev",
        file: "package.json", taskName: "dev" });
    definition.steps[3].enabled = false;
    ipc.mockResolvedValueOnce([{ id: "worker", root: "/work/worker", status: "ready" }]);
    expect(await projectTaskDirectories(project, nextLaunchPlan(project), [definition]))
      .toEqual(["/work/Api v2", "/work/ui", "/work/worker"]);
    expect(ipc).toHaveBeenCalledTimes(1);
  });

  it("does not interpret shell expressions, disabled steps or other plans", async () => {
    const definition = workflow(...[
      "cd /work/$USER && run", "cd /work/$(pwd)", "echo ok && cd /work/x", "cd ./demo",
      "cd /work/*", "cd /work/../demo", 'cd "/work/ui"$suffix', "cd /", "cd /work && cd ui && run",
    ].map(script));
    const unbound = { ...project, localDirectory: undefined,
      services: [{ name: "old", port: 1234, url: "", launch: { planId: "old", stepId: "0", worktree: "/old" } }] };
    expect(await projectTaskDirectories(unbound, nextLaunchPlan(project), [definition])).toEqual([]);
    expect(await projectTaskDirectories(project, nextLaunchPlan(project), [definition])).toEqual(["/work/common"]);
    expect(ipc).not.toHaveBeenCalled();
  });

  it("checks the local catalog digest and bound worktrees before offering a choice", async () => {
    const target = { type: "local" as const, profile: "demo", plan: "dev", catalog: "/work/catalog", digest: "v1" };
    const local = { id: "local", name: "Demo", target };
    const services = [
      { stepId: "api", worktree: "/work/api", ports: [8080, 8443] },
      { stepId: "ui", worktree: "/work/ui", ports: [5173] },
    ];
    const bound = { ...project, services: services.flatMap(({ stepId, worktree, ports }) =>
      ports.map(port => ({ name: stepId, port, url: "", launch: { planId: "local", stepId, worktree } }))) };
    ipc.mockResolvedValueOnce([{ ...target, services }])
      .mockResolvedValueOnce([{ ...target, digest: "v2", services }])
      .mockResolvedValueOnce([{ ...target, services }]);
    expect(await projectTaskDirectories(bound, local, [])).toEqual(["/work/api", "/work/ui"]);
    expect(ipc).toHaveBeenCalledWith("local_launch_catalog", { catalog: "/work/catalog" });
    await expect(projectTaskDirectories(bound, local, [])).rejects.toThrow("重新导入");
    bound.services[0].launch.worktree = "/work/other";
    await expect(projectTaskDirectories(bound, local, [])).rejects.toThrow("重新导入");
  });
});
