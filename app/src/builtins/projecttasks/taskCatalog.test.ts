import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { taskCommand, taskDirectories, taskRows, type TaskDiscovery } from "./taskCatalog";
import { updateProjectTasksData, type ProjectTasksData } from "./storage";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const ipc = vi.mocked(invoke);
const task = {
  id: "build", name: "build", provider: "package", providerLabel: "npm", sourceKey: "build",
  command: "preview only", file: "package.json", line: 2, risk: "safe", runnable: true,
};
const source: TaskDiscovery = {
  projectId: "profile", root: "/work/frontend", projectName: "frontend", scannedFiles: 1, warnings: [],
  tasks: [task, { ...task, id: "test", sourceKey: "test", name: "test", command: "npm test" }],
};
const favorite = { root: source.root, file: task.file, name: "test" };
const data: ProjectTasksData = {
  schemaVersion: 3, lastRoot: source.root,
  projectProfiles: [{ id: "profile", status: "ready", root: source.root, name: "frontend", createdAt: 0, lastVisitedAt: 0 }],
  projects: [], taskArgumentPresets: [], taskFavorites: [], configFavorites: [],
};

describe("embedded project tasks", () => {
  beforeEach(() => { ipc.mockReset(); });

  it("keeps only one entry per directory and includes saved favorites outside recent profiles", () => {
    expect(taskDirectories({
      ...data, taskFavorites: [favorite, { ...favorite, root: "/work/backend" }],
      configFavorites: [{ root: "/work/tools", path: "config.yaml" }],
    })).toEqual(["/work/frontend", "/work/backend", "/work/tools"]);
  });

  it("pins favorites once, inside their own worktree, and searches command text", () => {
    expect(taskRows(source, [favorite], "").map(row => row.task.id)).toEqual(["test", "build"]);
    expect(taskRows(source, [{ ...favorite, root: "/work/other" }], "")[0].favorite).toBe(false);
    expect(taskRows(source, [favorite], "npm TEST").map(row => row.task.id)).toEqual(["test"]);
    expect(ipc).not.toHaveBeenCalled();
  });

  it("resolves execution via the profile and provider rather than sending the preview command", async () => {
    ipc.mockResolvedValueOnce("verified");
    expect(await taskCommand(source, task, '--name "with spaces"')).toBe("verified");
    expect(ipc).toHaveBeenCalledWith("project_task_command", {
      projectId: "profile", provider: "package", sourceKey: "build", file: "package.json",
      name: "build", arguments: ["--name", "with spaces"],
    });
  });

  it("rejects invalid arguments and non-runnable tasks before invoking the backend", () => {
    expect(() => taskCommand(source, task, "test && next")).toThrow();
    expect(() => taskCommand(source, { ...task, runnable: false }, "")).toThrow();
    expect(ipc).not.toHaveBeenCalled();
  });

  it("does not overwrite the archive on read failure and serializes consecutive edits", async () => {
    vi.stubGlobal("localStorage", { setItem: vi.fn() });
    try {
      ipc.mockRejectedValueOnce(new Error("busy"));
      await expect(updateProjectTasksData({ taskFavorites: [favorite] })).rejects.toThrow("busy");
      expect(ipc).toHaveBeenCalledTimes(1);
      let stored = structuredClone(data);
      ipc.mockImplementation(async (command, args) => {
        if (command === "load_projecttasks_data") return stored;
        if (command === "save_projecttasks_data") stored = (args as {data: ProjectTasksData}).data;
      });
      await Promise.all([
        updateProjectTasksData({ taskFavorites: [favorite] }),
        updateProjectTasksData({ lastRoot: "/work/backend" }),
      ]);
      expect(stored).toMatchObject({ taskFavorites: [favorite], lastRoot: "/work/backend", projectProfiles: data.projectProfiles });
    } finally { vi.unstubAllGlobals(); }
  });
});
