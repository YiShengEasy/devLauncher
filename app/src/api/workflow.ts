import { t } from "../i18n";
import { invoke } from "@tauri-apps/api/core";
import type {
  Action,
  CompletionRule,
  StepCondition,
  WorkflowDefinition,
  WorkflowRun,
  WorkflowStep,
} from "@/types/actions";

export interface WorkflowValidationReport {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface WorkflowConfigCandidate {
  path: string;
  relativePath: string;
  name: string;
  extension: string;
}

export interface WorkflowConfigDiscovery {
  root: string;
  files: WorkflowConfigCandidate[];
  truncated: boolean;
}

export function workflowId(prefix: "workflow" | "step" | "config" = "workflow"): string {
  const id = globalThis.crypto?.randomUUID?.()
    ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${id}`;
}

export function defaultCompletionForAction(action: Action): CompletionRule {
  if (action.type === "capability") {
    return { type: "capability_completed" };
  }
  if (action.type === "script" || action.type === "project_task") {
    return { type: "process_exit", successCodes: [0], timeoutMs: 120_000 };
  }
  if (action.type === "app") {
    return { type: "process_started", stabilizationMs: 800, timeoutMs: 15_000 };
  }
  return { type: "action_resolved" };
}

export function createWorkflowStep(action: Action): WorkflowStep {
  return {
    id: workflowId("step"),
    name: action.name,
    enabled: true,
    action,
    condition: { type: "always" },
    completion: defaultCompletionForAction(action),
    delayMs: 0,
  };
}

export function createWorkflow(name = t("新建工作流", "New workflow")): WorkflowDefinition {
  const now = new Date().toISOString();
  return {
    id: workflowId("workflow"),
    name,
    description: "",
    enabled: true,
    failurePolicy: "stop",
    steps: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function conditionLabel(condition: StepCondition): string {
  switch (condition.type) {
    case "always": return t("始终执行", "Always");
    case "previous_success": return t("上一步成功", "Previous step succeeded");
    case "previous_failed": return t("上一步失败", "Previous step failed");
    case "platform": return t(`仅 ${condition.platform}`, `Only ${condition.platform}`);
    case "path_exists": return t(`路径存在：${condition.path}`, `Path exists: ${condition.path}`);
    case "env_equals": return t(`环境变量：${condition.name}`, `Variable: ${condition.name}`);
  }
}

export function completionLabel(completion: CompletionRule): string {
  switch (completion.type) {
    case "action_resolved": return t("已触发", "Triggered");
    case "capability_completed": return t("能力执行完成", "Capability completed");
    case "process_started": return t("进程已启动", "Process started");
    case "process_exit": return t("进程退出且成功", "Exited successfully");
    case "port_ready": return t(`端口 ${completion.port} 可用`, `Port ${completion.port} ready`);
    case "timer": return t(`等待 ${completion.durationMs} ms`, `Wait ${completion.durationMs} ms`);
    case "manual": return t("人工确认", "Manual confirmation");
    case "window_ready": return t("目标窗口出现", "Window visible");
    case "url_ready": return t("页面加载完成", "Page loaded");
    case "connection_ready": return t("连接建立", "Connected");
  }
}

export function validateWorkflow(workflow: WorkflowDefinition): Promise<WorkflowValidationReport> {
  return invoke("validate_workflow", { workflow });
}

export function discoverWorkflowConfigFiles(root: string): Promise<WorkflowConfigDiscovery> {
  return invoke("discover_workflow_config_files", { root });
}

export function runWorkflow(workflowId: string, configId?: string): Promise<WorkflowRun> {
  return invoke("run_workflow", { workflowId, configId });
}

export function runWorkflowStep(workflowId: string, stepId: string, configId?: string): Promise<WorkflowRun> {
  return invoke("run_workflow_step", { workflowId, stepId, configId });
}

export function listWorkflowRuns(): Promise<WorkflowRun[]> {
  return invoke("list_workflow_runs");
}

export function clearWorkflowRunHistory(): Promise<void> {
  return invoke("clear_workflow_run_history");
}

export function getWorkflowRun(runId: string): Promise<WorkflowRun> {
  return invoke("get_workflow_run", { runId });
}

export function cancelWorkflowRun(runId: string): Promise<void> {
  return invoke("cancel_workflow_run", { runId });
}

export function confirmWorkflowStep(runId: string, stepId: string): Promise<void> {
  return invoke("confirm_workflow_step", { runId, stepId });
}
