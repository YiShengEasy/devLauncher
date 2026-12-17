import type { KeyboardConfig, WorkflowDefinition, WorkflowRun } from "@/types/actions";

export function stageWorkflow(config: KeyboardConfig, draft: WorkflowDefinition, isNew: boolean): KeyboardConfig {
  const workflows = config.workflows ?? [];
  if (workflows.some(item => item.id === draft.id) === isNew) {
    throw new Error(isNew ? "工作流标识已存在" : "找不到要修改的工作流，请重新载入");
  }
  // Preserve all keyboard bindings and project references to the original ID.
  return {
    ...config,
    schemaVersion: Math.max(2, config.schemaVersion ?? 1),
    workflows: isNew ? [...workflows, draft] : workflows.map(item => item.id === draft.id ? draft : item),
  };
}

export function updateStepDebug(current: WorkflowRun | null, next: WorkflowRun) {
  if (!current || current.id !== next.id || current.workflowId !== next.workflowId || next.trigger !== "step") {
    return current;
  }
  return isRunActive(current) ? next : current;
}

export function isRunActive(run: WorkflowRun | null | undefined): boolean {
  return Boolean(run && (run.status === "pending" || run.status === "running" || run.status === "waiting"));
}

export function runStatusLabel(status: WorkflowRun["status"]): string {
  switch (status) {
    case "pending": return "准备中";
    case "running": return "执行中";
    case "waiting": return "等待中";
    case "succeeded": return "已完成";
    case "failed": return "失败";
    case "cancelled": return "已取消";
    case "interrupted": return "已中断";
  }
}
