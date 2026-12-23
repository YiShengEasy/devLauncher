import { describe, expect, it } from "vitest";
import type { WorkflowRun } from "@/types/actions";
import { projectChoice, type ProjectSnapshot } from "./projectChoice";

function snapshot(): ProjectSnapshot {
  return [{
    id: "api", name: "API", ports: [], group: "", workflowId: "wf", favorite: false, color: "",
    launchPlans: [{ id: "test", name: "Test", target: { type: "local", profile: "p", plan: "test", catalog: "config", digest: "v1" } }],
  }, { projectId: "api", ports: [], activeSessions: 0, nextPlanId: "original" }, 42];
}

function failure(): WorkflowRun {
  return {
    id: "failure", workflowId: "wf", workflowName: "API", recipeRevision: "v1",
    trigger: "manual", startedAt: 1, status: "failed",
    operationsLaunch: { projectId: "api", planId: "test", name: "Test" },
    steps: [{ stepId: "api", name: "API", status: "failed", failure: { code: "SERVICE_CONFLICT", port: 8080 } }],
  };
}

describe("search project actions", () => {
  it("launches only saved IDs at the displayed revision without changing pending plans", () => {
    const data = snapshot();
    expect(projectChoice(data, "test").action).toEqual({
      command: "operations_search_launch", args: { projectId: "api", planId: "test", expectedRevision: 42 },
    });
    expect(projectChoice(data).plan?.id).toBe("original");
    expect(projectChoice(data, "missing").action).toBeUndefined();
  });
  it("diagnoses the exact failed run and reverifies by run ID", () => {
    const data = snapshot();
    data[1].latestAttempt = failure();
    const choice = projectChoice(data, undefined, "failure");
    expect(choice.diagnosis?.port).toBe(8080);
    expect(choice.action).toEqual({
      command: "operations_reverify", args: { projectId: "api", runId: "failure", expectedRevision: 42 },
    });
    expect(projectChoice(data, undefined, "old").action).toBeUndefined();
    expect(projectChoice(data, "original").diagnosis).toBeUndefined();
    data[1].latestAttempt.recipeRevision = undefined;
    expect(projectChoice(data, "test").action?.command).not.toBe("operations_reverify");
  });
  it("blocks a switch when another plan is active", () => {
    const data = snapshot();
    data[1].run = { ...failure(), status: "succeeded" };
    data[1].activeSessions = 1;
    expect(projectChoice(data, "original").action).toBeUndefined();
    expect(projectChoice(data, "test").action).toBeUndefined();
  });
});

it("uses the live plan and requires a run identity before offering stop", () => {
  const data = snapshot();
  data[1].run = { ...failure(), status: "succeeded" };
  data[1].activeSessions = 1;
  expect(projectChoice(data).plan?.id).toBe("test");
  expect(projectChoice(data).action).toBeUndefined();
  expect(projectChoice(data).stop).toBeUndefined();
  data[1].activeRunId = "live";
  expect(projectChoice(data).stop).toEqual({
    command: "operations_stop", args: {projectId:"api", expectedRevision:42, expectedRunId:"live"},
  });
  expect(projectChoice(data,"original").stop).toBeUndefined();
  expect(projectChoice(data,undefined,"other").stop).toBeUndefined();
});
