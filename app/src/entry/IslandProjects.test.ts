import { describe, expect, it } from "vitest";
import { projectCommand, type FavoriteProject } from "./IslandProjects";

const project: FavoriteProject = {
  projectId: "website", name: "Website", icon: "globe", color: "blue", environment: "local",
  revision: 7, state: "stopped", planId: "dev",
};

describe("favorite project controls", () => {
  it("uses the displayed plan and catalog revision for start and retry", () => {
    for (const state of ["stopped", "failed"] as const) {
      expect(projectCommand({ ...project, state })).toEqual({
        command: "operations_prepare_environment",
        args: { projectId: "website", expectedRevision: 7, expectedPlanId: "dev" },
      });
    }
  });
  it("only stops the active instance, including when waiting or still starting", () => {
    for (const state of ["starting", "running", "waiting"] as const) {
      expect(projectCommand({ ...project, state, activeRunId: "run1", planId: null })).toEqual({
        command: "operations_stop",
        args: { projectId: "website", expectedRevision: 7, expectedRunId: "run1" },
      });
    }
  });
  it("does not launch unconfigured projects or guess the active run", () => {
    expect(projectCommand({ ...project, planId: null })).toBeUndefined();
    expect(projectCommand({ ...project, state: "running" })).toBeUndefined();
  });
});
