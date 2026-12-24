import { t as tr } from "../i18n";
import { ORIGINAL_PLAN, projectPlans } from "../operations/launchPlans";
import { canStop, serviceState, type OperationsProject, type OperationsStatus } from "../operations/model";
import { failureInfo, reverifyBlock } from "../operations/runDiagnosis";

export type ProjectSnapshot = [OperationsProject, OperationsStatus, number];

export function projectChoice([project, status, expectedRevision]: ProjectSnapshot, selected?: string, runId?: string) {
  const plans = projectPlans(project);
  const latest = status.latestAttempt ?? status.run;
  const stale = !!runId && latest?.id !== runId;
  const failure = !stale && latest?.status === "failed" ? latest : undefined;
  const failedId = failure && (failure.operationsLaunch?.planId ?? ORIGINAL_PLAN);
  const activeId = canStop(status) ? status.run?.operationsLaunch?.planId ?? ORIGINAL_PLAN : undefined;
  const requested = selected ?? (runId ? failedId : undefined) ?? activeId ?? status.nextPlanId ?? project.defaultPlanId ?? ORIGINAL_PLAN;
  const plan = plans.find(item => item.id === requested);
  const state = serviceState(status);
  const conflict = !!activeId && activeId !== requested;
  const diagnosis = failure && failedId === requested
    ? failureInfo(failure.steps.find(s => s.status === "failed")?.failure) : undefined;
  const blocked = diagnosis && failure ? reverifyBlock(failure, plans, activeId) : undefined;
  const hint = stale ? tr("运行记录已更新，请查看工作台历史。", "Run changed. Check workbench history.")
    : conflict ? tr("其他方案正在运行，请先在工作台确认。", "Another plan is active. Review it in Workbench.")
    : !plan ? tr("请在工作台配置启动方案。", "Set up a plan in Workbench.") : blocked;
  const args = { projectId: project.id, expectedRevision };
  const action = stale || !plan || conflict || state === "starting" ? undefined
    : diagnosis && failure && !blocked
      ? { command: "operations_reverify", args: { ...args, runId: failure.id } }
      : activeId ? undefined
      : { command: "operations_search_launch", args: { ...args, planId: plan.id } };
  const stop = !stale && !conflict && !action && status.activeRunId && activeId && state !== "starting"
    ? { command: "operations_stop", args: { ...args, expectedRunId: status.activeRunId } } : undefined;
  return { plans, plan, state, diagnosis, hint, action, stop };
}
