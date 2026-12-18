import { t } from "../i18n";
import type { KeyboardConfig, WorkflowDefinition, WorkflowRun } from "@/types/actions";

export function stageWorkflow(config: KeyboardConfig, draft: WorkflowDefinition, isNew: boolean): KeyboardConfig {
  const workflows = config.workflows ?? [];
  if (workflows.some(item => item.id === draft.id) === isNew) {
    throw new Error(isNew ? t("工作流标识已存在", "Workflow ID already exists") : t("找不到要修改的工作流，请重新载入", "Workflow not found. Reload and try again."));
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
    case "pending": return t("准备中", "Preparing");
    case "running": return t("执行中", "Running");
    case "waiting": return t("等待中", "Waiting");
    case "succeeded": return t("已完成", "Completed");
    case "failed": return t("失败", "failed");
    case "cancelled": return t("已取消", "Canceled");
    case "interrupted": return t("已中断", "Interrupted");
  }
}
