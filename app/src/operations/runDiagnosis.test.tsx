import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { WorkflowRun } from "@/types/actions";
import type { LaunchPlan } from "./launchPlans";
import { RunDetails } from "./ProjectRunHistory";
import { failureInfo, laterRun, reverifyBlock, runDiagnosis } from "./runDiagnosis";

const launch = { projectId: "demo", planId: "local", name: "private label" };
const failure: WorkflowRun = {
  id: "run1", workflowId: "preflight/demo/local", workflowName: "private name",
  operationsLaunch: launch, recipeRevision: "rev-1", worktreeId: "tree-1",
  startedAt: 10, finishedAt: 15, trigger: "manual", status: "failed",
  steps: [{ stepId: "preflight", name: "检查依赖", status: "failed",
    failure: { code: "DEPENDENCY_UNHEALTHY", port: 8080, statusCode: 503 }, message: "private error" }],
};
const success: WorkflowRun = {
  ...failure, id: "run2", workflowId: "start-demo", startedAt: 20, finishedAt: 21, status: "succeeded", steps: [],
};
const plan: LaunchPlan = {
  id: "local", name: "sl", target: { type: "local", profile: "p", plan: "sl", catalog: "dev", digest: "d" },
};

describe("workbench typed failure guidance", () => {
  it("renders the external dependency separately from the local service", () => {
    const html = renderToStaticMarkup(<RunDetails run={failure} onPort={vi.fn()} onCopy={vi.fn()}/>);
    expect(html).toContain("外部依赖不可用 · 端口 8080 · HTTP 503");
    expect(html).toContain("先检查依赖服务");
    expect(html).toContain("检查端口 8080");
    expect(html).toContain("预览复制内容");
    expect(html).not.toContain("private");
    expect(failureInfo({ code: "SERVICE_UNHEALTHY" }).reason).toContain("服务健康检查");
    expect(failureInfo({ code: "PROCESS_EXIT", exitCode: -1 }).evidence).toEqual(["退出码 -1"]);
  });

  it("does not treat arbitrary error strings or paths as structured evidence", () => {
    const malformed: WorkflowRun = {
      ...failure, worktreeId: "/private/home", recipeRevision: "token=private",
      operationsLaunch: { ...launch, planId: "/private", projectId: "private\nmsg" },
      steps: [{ ...failure.steps[0], output: "private result",
        failure: { code: "private error", port: 80800, statusCode: 999, exitCode: NaN } }],
    };
    expect(runDiagnosis(malformed)).not.toMatch(/private|80800|999|NaN/);
    expect(runDiagnosis(malformed)).toContain("缺少故障码");
    expect(failureInfo(undefined).reason).toBe("缺少故障码");
  });

  it("explains which latest failures can be reverified", () => {
    expect(reverifyBlock(failure, [plan])).toBeUndefined();
    expect(reverifyBlock(failure, [plan], "local")).toBeUndefined();
    expect(reverifyBlock(failure, [plan], "other")).toContain("其他方案");
    expect(reverifyBlock(failure, [])).toContain("已移除");
    expect(reverifyBlock({ ...failure, recipeRevision: undefined }, [plan])).toContain("缺少原启动版本");
    expect(reverifyBlock({ ...failure, operationsLaunch: undefined }, [plan])).toContain("仅适用于本机方案");
  });

  it("finds the latest comparable result, even if it failed again", () => {
    const failedAgain = { ...failure, id: "run3", startedAt: 30, finishedAt: 32 };
    expect(laterRun(failure, [failure, success])).toBe(success);
    expect(laterRun(failure, [failedAgain, failure, success])).toBe(failedAgain);
    expect(laterRun(failure, [failure, success, failedAgain])).toBe(failedAgain);
  });

  it("never links by name, overlapping times, incomplete identities or individual debug steps", () => {
    const mismatches: Partial<WorkflowRun>[] = [
      { operationsLaunch: { ...launch, projectId: "second" } },
      { operationsLaunch: { ...launch, planId: "other" } },
      { recipeRevision: "rev-2" }, { worktreeId: "tree-2" }, { trigger: "step" }, { startedAt: 11 },
    ];
    expect(laterRun(failure, mismatches.map(diff => ({ ...success, ...diff })))).toBeUndefined();
    expect(laterRun({ ...failure, worktreeId: undefined }, [{ ...success, worktreeId: undefined }])).toBeUndefined();
    expect(laterRun({ ...failure, recipeRevision: undefined }, [{ ...success, recipeRevision: undefined }])).toBeUndefined();
  });
});
