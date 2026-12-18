import { t as tr } from "../i18n";
import type { WorkflowDefinition, WorkflowRun } from "@/types/actions";
import type { OperationsProject } from "./model";

export type LaunchTarget =
  | { type: "local"; profile: string; plan: string; catalog: string; digest: string; config?: string | null }
  | { type: "workflow"; workflowId: string; configId?: string }
  | { type: "task"; projectId: string; provider: string; sourceKey: string; file: string; taskName: string; arguments: string[] };

export interface LaunchPlan { id: string; name: string; target: LaunchTarget }
export const ORIGINAL_PLAN = "original";

export function projectPlans(project: OperationsProject): LaunchPlan[] {
  const original: LaunchPlan[] = project.workflowId ? [{
    id: ORIGINAL_PLAN, name: tr("原启动工作流", "Original workflow"), target: { type: "workflow", workflowId: project.workflowId },
  }] : [];
  return [...original, ...(project.launchPlans ?? [])];
}

export function nextLaunchPlan(project: OperationsProject, nextId?: string) {
  return projectPlans(project).find((p) => p.id === (nextId ?? project.defaultPlanId ?? ORIGINAL_PLAN));
}

export function canLaunch(plan: LaunchPlan | undefined, workflows: WorkflowDefinition[]) {
  if (!plan) return false;
  const target = plan.target;
  if (target.type !== "workflow") return true;
  const workflow = workflows.find((w) => w.id === target.workflowId);
  return Boolean(workflow?.enabled && (!target.configId || workflow.configFiles?.some((f) => f.id === target.configId)));
}


export function runTitle(run: WorkflowRun) {
  return run.operationsLaunch && run.operationsLaunch.planId !== ORIGINAL_PLAN
    ? run.operationsLaunch.name : run.workflowName;
}

export function workflowPorts(workflow?: WorkflowDefinition) {
  const ports = new Set<number>();
  for (const { enabled, completion } of workflow?.steps ?? []) {
    if (enabled && completion.type === "port_ready" && ["127.0.0.1", "localhost", "::1"].includes(completion.host)
      && Number.isInteger(completion.port) && completion.port > 0 && completion.port <= 65535) ports.add(completion.port);
  }
  return [...ports];
}
