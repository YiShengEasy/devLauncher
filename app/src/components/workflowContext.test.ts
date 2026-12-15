import { describe, expect, it } from "vitest";
import { createWorkflow } from "@/api/workflow";
import type { KeyboardConfig, WorkflowRun } from "@/types/actions";
import { stageWorkflow, updateStepDebug } from "./workflowContext";

const web = createWorkflow("Web");
const api = createWorkflow("API");
const config: KeyboardConfig = {
  revision: 12,
  workflows: [web, api],
  pages: [{ name: "项目", keys: { W: { action: { type: "workflow", name: "启动", workflowId: web.id } } } }],
};

describe("workflow drafts", () => {
  it("stages only the intended workflow and preserves its shortcut and revision baseline", () => {
    const draft = { ...web, name: "前端" };
    const next = stageWorkflow(config, draft, false);
    expect(next.workflows).toEqual([draft, api]);
    expect(next.revision).toBe(12);
    expect(next.pages).toBe(config.pages);
    expect(config.workflows?.[0].name).toBe("Web");
  });

  it("distinguishes a new workflow from an existing or removed target", () => {
    const draft = createWorkflow("检查服务");
    expect(stageWorkflow(config, draft, true).workflows).toEqual([web, api, draft]);
    expect(() => stageWorkflow(config, draft, false)).toThrow();
    expect(() => stageWorkflow(config, web, true)).toThrow();
  });

  it("ignores other jobs and keeps completed step feedback when a snapshot arrives late", () => {
    const current: WorkflowRun = {
      workflowId: web.id, id: "run", workflowName: web.name, startedAt: 1,
      trigger: "step", status: "running", steps: [],
    };
    const complete: WorkflowRun = { ...current, status: "succeeded" };
    expect(updateStepDebug(current, { ...complete, id: "other" })).toBe(current);
    expect(updateStepDebug(current, { ...complete, workflowId: api.id })).toBe(current);
    expect(updateStepDebug(current, { ...complete, trigger: "manual" })).toBe(current);
    expect(updateStepDebug(current, complete)).toBe(complete);
    expect(updateStepDebug(complete, current)).toBe(complete);
  });
});
