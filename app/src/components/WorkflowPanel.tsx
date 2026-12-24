import { nativeMessage } from "@/nativeMessage";
import { t } from "../i18n";
import { Button, Input, Select, TextArea, isSelectPopupTarget } from "@/components/ui/controls";
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { open as dialogOpen } from "@tauri-apps/plugin-dialog";
import { ArrowLeft, Play } from "lucide-react";
import {
  completionLabel, confirmWorkflowStep, conditionLabel, createWorkflow, createWorkflowStep,
  defaultCompletionForAction, discoverWorkflowConfigFiles, getWorkflowRun, runWorkflowStep,
  validateWorkflow, workflowId, type WorkflowConfigDiscovery,
} from "@/api/workflow";
import { listWorkflowCapabilities } from "@/api/workflowCapabilities";
import { matchingOfficialTemplateId } from "@/api/workflowTemplates";
import { isRunActive, runStatusLabel, updateStepDebug } from "./workflowContext";
import { BindingModal } from "@/components/BindingModal";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { ActionIcon } from "@/components/ActionIcon";
import { loadActionImages } from "@/icons/actionImages";
import { useEscapeToClose } from "@/hooks/useEscapeToClose";
import { AddIcon, CheckIcon, CopyIcon, DeleteIcon, MoveDownIcon, MoveUpIcon, PasteIcon } from "@/icons";
import { copyWorkflowStep, pasteWorkflowStep, type WorkflowStepClipboard } from "./workflowStepClipboard";
import type {
  Action, CompletionRule, ProjectTaskAction, ScriptAction, StepCondition, WorkflowDefinition,
  WorkflowConfigFile, WorkflowCapabilityDescriptor, WorkflowRun, WorkflowStep,
} from "@/types/actions";
import { ACTION_TYPE_META, actionDisplayName } from "@/types/actions";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div className="ops-step-field" role="group" aria-label={label}><span>{label}</span>{children}</div>;
}

function defaultCondition(type: StepCondition["type"]): StepCondition {
  switch (type) {
    case "previous_success": return { type };
    case "previous_failed": return { type };
    case "platform": return { type, platform: "macos" };
    case "path_exists": return { type, path: "" };
    case "env_equals": return { type, name: "", value: "" };
    default: return { type: "always" };
  }
}

function defaultCompletion(type: CompletionRule["type"]): CompletionRule {
  switch (type) {
    case "capability_completed":
      return { type };
    case "process_started":
      return { type, stabilizationMs: 800, timeoutMs: 15_000 };
    case "process_exit":
      return { type, successCodes: [0], timeoutMs: 120_000 };
    case "port_ready":
      return { type, host: "127.0.0.1", port: 3000, intervalMs: 500, timeoutMs: 30_000 };
    case "timer":
      return { type, durationMs: 1_000 };
    case "manual":
      return { type };
    case "window_ready":
      return { type, titleContains: "", timeoutMs: 15_000 };
    case "url_ready":
      return { type, urlPattern: "https://", timeoutMs: 30_000 };
    case "connection_ready":
      return { type, timeoutMs: 15_000 };
    default:
      return { type: "action_resolved" };
  }
}

function scheduleSummary(schedule: WorkflowDefinition["schedule"]): string {
  if (!schedule?.enabled) return "";
  return (schedule.mode ?? "interval") === "daily"
    ? t(`每日 ${schedule.dailyTime ?? "09:00"}`, `Daily at ${schedule.dailyTime ?? "09:00"}`)
    : t(`每 ${schedule.intervalMinutes} 分钟`, `Every ${schedule.intervalMinutes} minutes`);
}

interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
}

interface WorkflowPanelProps {
  workflows: WorkflowDefinition[];
  workflowId?: string;
  preview: boolean;
  onSave: (draft: WorkflowDefinition, isNew: boolean) => Promise<void>;
  onClose: () => void;
}

export function WorkflowPanel({ workflows, workflowId: targetId, preview, onSave, onClose }: WorkflowPanelProps) {
  const focused = targetId !== undefined;
  const choices = useMemo(() => focused ? [] : workflows.filter(item => !matchingOfficialTemplateId(item)), [focused, workflows]);
  const [selectedId, setSelectedId] = useState<string | undefined>(targetId ?? choices[0]?.id);
  const [draft, setDraft] = useState<WorkflowDefinition | null>(null);
  const source = workflows.find(item => item.id === selectedId);
  const workflow = draft ?? source;
  useEffect(() => {
    if (!preview && workflow) loadActionImages(workflow.steps.map(step => step.action));
  }, [preview, workflow?.steps]);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(workflow?.steps[0]?.id ?? null);
  const [editingStep, setEditingStep] = useState<WorkflowStep | "new" | null>(null);
  const [status, setStatus] = useState("");
  const [debugRun, setDebugRun] = useState<WorkflowRun | null>(null);
  const debugRunId = isRunActive(debugRun) ? debugRun?.id : undefined;
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const [configDiscovery, setConfigDiscovery] = useState<WorkflowConfigDiscovery | null>(null);
  const [configDiscoverySelection, setConfigDiscoverySelection] = useState("");
  const [configDiscoveryQuery, setConfigDiscoveryQuery] = useState("");
  const [configDiscoveryExtension, setConfigDiscoveryExtension] = useState("all");
  const [scanning, setScanning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [stepClipboard, setStepClipboard] = useState<WorkflowStepClipboard | null>(null);
  const [capabilities, setCapabilities] = useState<WorkflowCapabilityDescriptor[]>([]);

  const busy = saving || scanning || starting;
  const modalOpen = Boolean(editingStep || confirmRequest || configDiscovery);
  const requestDiscard = (proceed: () => void) => {
    if (busy || modalOpen) return;
    if (!draft) return proceed();
    setConfirmRequest({
      title: t("放弃未保存的修改？", "Discard unsaved changes?"),
      message: t("尚未保存“", "Unsaved changes to “") + draft.name + t("”的修改。", "”."),
      confirmLabel: t("放弃修改", "Discard"),
      onConfirm: () => { setConfirmRequest(null); proceed(); },
    });
  };
  const requestClose = () => requestDiscard(onClose);
  useEscapeToClose(requestClose, !busy && !modalOpen);

  const selectWorkflow = (next: WorkflowDefinition | undefined, isNew = false) => {
    setSelectedId(next?.id);
    setDraft(isNew && next ? next : null);
    setSelectedStepId(next?.steps[0]?.id ?? null);
    setDebugRun(null);
    setStatus("");
  };

  useEffect(() => {
    if (targetId === undefined || targetId === selectedId || draft || modalOpen || busy) return;
    const next = workflows.find(item => item.id === targetId);
    setSelectedId(targetId);
    setSelectedStepId(next?.steps[0]?.id ?? null);
    setDebugRun(null);
    setStatus("");
  }, [targetId, selectedId, workflows, draft, modalOpen, busy]);

  useEffect(() => {
    if (!configDiscovery) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isSelectPopupTarget(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      setConfigDiscovery(null);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [configDiscovery]);

  const step = workflow?.steps.find((item) => item.id === selectedStepId) ?? null;
  const configDiscoveryExtensions = useMemo(
    () => [...new Set(configDiscovery?.files.map((item) => item.extension) ?? [])].sort(),
    [configDiscovery],
  );
  const visibleConfigCandidates = useMemo(() => {
    const query = configDiscoveryQuery.trim().toLocaleLowerCase();
    return (configDiscovery?.files ?? []).filter((item) => (
      (configDiscoveryExtension === "all" || item.extension === configDiscoveryExtension)
      && (!query || item.relativePath.toLocaleLowerCase().includes(query))
    ));
  }, [configDiscovery, configDiscoveryExtension, configDiscoveryQuery]);
  useEffect(() => {
    if (!configDiscovery) return;
    if (visibleConfigCandidates.some((item) => item.path === configDiscoverySelection)) return;
    setConfigDiscoverySelection(visibleConfigCandidates[0]?.path ?? "");
  }, [configDiscovery, configDiscoverySelection, visibleConfigCandidates]);
  const capabilityReferences = useMemo(() => {
    if (!workflow || !editingStep) return [];
    const editingIndex = editingStep === "new"
      ? workflow.steps.length
      : workflow.steps.findIndex((item) => item.id === editingStep.id);
    return workflow.steps
      .slice(0, Math.max(0, editingIndex))
      .flatMap((item) => {
        if (item.action.type !== "capability") return [];
        const capabilityId = item.action.capabilityId;
        const descriptor = capabilities.find((entry) => entry.id === capabilityId);
        return (descriptor?.outputs ?? []).map((output) => ({
          label: `${item.name} / ${output.title}`,
          value: `\${steps.${item.id}.outputs.${output.key}}`,
        }));
      });
  }, [capabilities, editingStep, workflow]);

  useEffect(() => {
    if (preview) return;
    listWorkflowCapabilities().then(setCapabilities).catch(() => setCapabilities([]));
  }, [preview]);

  // Only follow the step started here. Project history and the terminal live in the workbench.
  useEffect(() => {
    if (!debugRunId || preview) return;
    let disposed = false;
    const update = (next: WorkflowRun) => {
      if (!disposed) setDebugRun(current => updateStepDebug(current, next));
    };
    const subscription = listen<WorkflowRun>("workflow-run-status", ({ payload }) => update(payload));
    void subscription.then(async () => {
      if (!disposed) update(await getWorkflowRun(debugRunId));
    }).catch(error => { if (!disposed) setStatus(nativeMessage(error)); });
    return () => {
      disposed = true;
      void subscription.then(unlisten => unlisten()).catch(console.error);
    };
  }, [debugRunId, preview]);

  const updateWorkflow = (patch: Partial<WorkflowDefinition>) => {
    if (!workflow) return;
    setStatus("");
    setDraft({ ...workflow, ...patch, updatedAt: new Date().toISOString() });
  };

  const updateStep = (patch: Partial<WorkflowStep>) => {
    if (!workflow || !step) return;
    updateWorkflow({
      steps: workflow.steps.map((item) => item.id === step.id ? { ...item, ...patch } : item),
    });
  };

  const updateStepAction = (action: Action) => {
    updateStep({ action });
  };

  const openWorkflowConfigDirectory = async () => {
    if (!workflow || preview) return;
    setScanning(true);
    try {
      const selected = await dialogOpen({
        multiple: false,
        directory: true,
        title: t("选择配置目录", "Choose configuration folder"),
      });
      if (typeof selected !== "string") return;
      setStatus(t("正在扫描配置目录…", "Scanning configuration folder…"));
      const discovery = await discoverWorkflowConfigFiles(selected);
      if (!discovery.files.length) {
        setStatus(t("目录中没有发现支持的配置文件", "No supported configuration files found"));
        return;
      }
      setConfigDiscovery(discovery);
      setConfigDiscoverySelection(discovery.files[0].path);
      setConfigDiscoveryQuery("");
      setConfigDiscoveryExtension("all");
      setStatus(discovery.truncated
        ? t(`已显示前 ${discovery.files.length} 个配置文件`, `Showing the first ${discovery.files.length} configuration files`)
        : t(`发现 ${discovery.files.length} 个配置文件`, `Found ${discovery.files.length} configuration files`));
    } catch (error) {
      setStatus(nativeMessage(error));
    } finally {
      setScanning(false);
    }
  };

  const addDiscoveredWorkflowConfig = () => {
    if (!workflow || !configDiscovery) return;
    const candidate = configDiscovery.files.find((item) => item.path === configDiscoverySelection);
    if (!candidate) {
      setStatus(t("请先选择一个配置文件", "Select a configuration file first"));
      return;
    }
    const existing = (workflow.configFiles ?? []).find((item) => item.path === candidate.path);
    if (existing) {
      updateWorkflow({ defaultConfigId: existing.id });
      setConfigDiscovery(null);
      setStatus(t(`已将 ${existing.name} 设为默认配置文件`, `Set ${existing.name} as default configuration`));
      return;
    }
    const addition: WorkflowConfigFile = {
      id: workflowId("config"),
      name: candidate.name,
      path: candidate.path,
    };
    const configFiles = [...(workflow.configFiles ?? []), addition];
    updateWorkflow({
      configFiles,
      defaultConfigId: workflow.defaultConfigId ?? addition.id,
    });
    setConfigDiscovery(null);
    setStatus(t(`已加入工作流配置文件：${candidate.relativePath}`, `Added configuration file: ${candidate.relativePath}`));
  };

  const removeWorkflowConfigFile = (configId: string) => {
    if (!workflow) return;
    const configFiles = (workflow.configFiles ?? []).filter((item) => item.id !== configId);
    updateWorkflow({
      configFiles,
      defaultConfigId: workflow.defaultConfigId === configId
        ? configFiles[0]?.id
        : workflow.defaultConfigId,
    });
  };

  const persist = async () => {
    if (!draft || busy || preview) return;
    setSaving(true);
    try {
      const report = await validateWorkflow(draft);
      if (!report.valid) {
        setStatus(report.errors.join("；"));
        return;
      }
      await onSave(draft, !source);
      setDraft(null);
      setStatus(report.warnings.join("；") || t("步骤已保存", "Steps saved"));
    } catch (error) {
      setStatus(nativeMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const saveStepAction = (action: Action) => {
    if (!workflow) return;
    if (editingStep === "new") {
      const nextStep = createWorkflowStep(action);
      updateWorkflow({ steps: [...workflow.steps, nextStep] });
      setSelectedStepId(nextStep.id);
    } else if (editingStep) {
      updateWorkflow({
        steps: workflow.steps.map((item) => item.id === editingStep.id
          ? {
              ...item,
              name: action.name,
              action,
              completion: item.action.type === action.type ? item.completion : defaultCompletionForAction(action),
            }
          : item),
      });
    }
    setEditingStep(null);
  };

  const moveStep = (direction: -1 | 1) => {
    if (!workflow || !step) return;
    const index = workflow.steps.findIndex((item) => item.id === step.id);
    const target = index + direction;
    if (target < 0 || target >= workflow.steps.length) return;
    const steps = [...workflow.steps];
    [steps[index], steps[target]] = [steps[target], steps[index]];
    updateWorkflow({ steps });
  };

  const copySelectedStep = () => {
    if (!workflow || !step) return;
    setStepClipboard(copyWorkflowStep(step, workflow.id, workflow.name));
    setStatus(t(`已复制步骤“${step.name}”`, `Copied step “${step.name}”`));
  };

  const pasteCopiedStep = () => {
    if (!workflow || !stepClipboard) return;
    const newStepId = createWorkflowStep(stepClipboard.step.action).id;
    const pastedStep = pasteWorkflowStep(stepClipboard, workflow.id, newStepId);
    updateWorkflow({ steps: [...workflow.steps, pastedStep] });
    setSelectedStepId(pastedStep.id);
    setStatus(t(`已从“${stepClipboard.sourceWorkflowName}”粘贴步骤“${pastedStep.name}”`, `Pasted “${pastedStep.name}” from “${stepClipboard.sourceWorkflowName}”`));
  };

  const deleteStep = () => {
    if (!workflow || !step) return;
    const stepId = step.id;
    const stepName = step.name;
    const stepNumber = workflow.steps.findIndex((item) => item.id === stepId) + 1;
    setConfirmRequest({
      title: t("删除步骤", "Delete step"),
      message: t(`删除步骤 ${String(stepNumber).padStart(2, "0")} · “${stepName}”？`, `Delete step ${String(stepNumber).padStart(2, "0")} · “${stepName}”?`),
      confirmLabel: t("删除此步骤", "Delete this step"),
      onConfirm: () => {
        const index = workflow.steps.findIndex((item) => item.id === stepId);
        const steps = workflow.steps.filter((item) => item.id !== stepId);
        updateWorkflow({ steps });
        setSelectedStepId(steps[Math.min(index, steps.length - 1)]?.id ?? null);
        setConfirmRequest(null);
      },
    });
  };

  const debugStep = async () => {
    if (!workflow?.enabled || !step?.enabled || draft || preview || debugRunId || busy) return;
    setStarting(true);
    setStatus("");
    try {
      setDebugRun(await runWorkflowStep(workflow.id, step.id));
    } catch (error) {
      setStatus(nativeMessage(error));
    } finally {
      setStarting(false);
    }
  };

  const debugStepResult = debugRun?.steps.find(item => item.stepId === debugRun.currentStepId)
    ?? debugRun?.steps[0];
  const manualStep = debugStepResult?.status === "waiting" && debugRun?.status === "waiting"
    && source?.steps.find(item => item.id === debugStepResult.stepId)?.completion.type === "manual";
  const stepIndex = workflow?.steps.findIndex(item => item.id === selectedStepId) ?? -1;

  return (
    <section className="ops-step-editor" aria-label={focused ? t("启动步骤", "Launch steps") : t("管理工作流", "Manage workflows")} inert={busy}>
      <header className="ops-step-toolbar">
        <Button onClick={requestClose}><ArrowLeft size={15} />{t("返回", "Back")}</Button>
        {focused ? (
          <strong title={workflow?.name}>{t("启动步骤", "Launch steps")}{workflow ? " · " + workflow.name : ""}</strong>
        ) : (
          <>
            <Select aria-label={t("选择工作流", "Select workflow")} value={selectedId ?? ""} onValueChange={value => {
              const next = choices.find(item => item.id === value);
              requestDiscard(() => selectWorkflow(next));
            }}>
              {!choices.length && !draft && <option value="">{t("暂无工作流", "No workflows")}</option>}
              {draft && !source && <option value={draft.id}>{draft.name}</option>}
              {choices.map(item => <option key={item.id} value={item.id}>
                {item.id === draft?.id ? draft.name : item.name}
              </option>)}
            </Select>
            <Button onClick={() => requestDiscard(() => selectWorkflow(createWorkflow(), true))}>
              <AddIcon size={13} decorative />{t("新建工作流", "New workflow")}
            </Button>
          </>
        )}
        <span className="ops-step-dirty">{draft && t("未保存", "Unsaved")}</span>
        <Button variant="primary" onClick={() => void persist()} disabled={preview || !draft || busy}>
          <CheckIcon size={14} decorative />{saving ? t("保存中…", "Saving…") : t("保存步骤", "Save steps")}
        </Button>
      </header>
      {status && <div role="status" className="ops-step-feedback">{status}</div>}
      {debugRun && <div role="status" className="ops-step-feedback">
        <span>{t("单步调试 ·", "Debug step ·")} {debugStepResult?.name} · {runStatusLabel(debugRun.status)}
          {debugStepResult?.message && " · " + debugStepResult.message}</span>
        {manualStep && debugStepResult && (
          <Button onClick={() => void confirmWorkflowStep(debugRun.id, debugStepResult.stepId)
            .catch(error => setStatus(nativeMessage(error)))}>{t("确认已完成", "Confirm completion")}</Button>
        )}
      </div>}

      {!workflow ? (
        <div className="ops-empty">
          {focused ? t("找不到关联的工作流，请返回检查项目配置。", "Linked workflow missing. Check the project settings.") : t("新建工作流，添加第一个步骤。", "Create a workflow to add your first step.")}
        </div>
      ) : (
        <div className="ops-step-body" key={workflow.id}>
          <div className="ops-step-order">
            <div className="ops-step-heading">
              <strong>{t("执行顺序 ·", "Run order ·")} {workflow.steps.length}</strong>
              {stepClipboard && <Button onClick={pasteCopiedStep} title={stepClipboard.step.name}>
                <PasteIcon size={13} decorative />{t("粘贴", "Paste")}
              </Button>}
              <Button onClick={() => setEditingStep("new")} disabled={preview}>
                <AddIcon size={13} decorative />{t("添加步骤", "Add step")}
              </Button>
            </div>
            {!workflow.steps.length && <p>{t("添加脚本、项目任务或其他动作。", "Add a script, project task or other action.")}</p>}
            {workflow.steps.map((item, index) => (
              <Button variant="plain"
                key={item.id} type="button" className="ops-step-row"
                aria-pressed={item.id === selectedStepId} onClick={() => setSelectedStepId(item.id)}
              >
                <span>{String(index + 1).padStart(2, "0")}</span>
                <ActionIcon action={item.action} size={24} />
                <span>
                  <strong>{item.name}{!item.enabled && t(" · 停用", " · Disabled")}</strong>
                  <small>{ACTION_TYPE_META[item.action.type].label} · {conditionLabel(item.condition)} · {completionLabel(item.completion)}</small>
                </span>
              </Button>
            ))}

            <details open={!source}>
              <summary>{t("执行设置", "Run settings")}{!workflow.enabled && t(" · 已停用", " · Disabled")}
                {workflow.schedule?.enabled && " · " + scheduleSummary(workflow.schedule)}
              </summary>
              <Field label={t("工作流名称", "Workflow name")}>
                <Input className="w-full" aria-label={t("工作流名称", "Workflow name")} value={workflow.name}
                  onChange={event => updateWorkflow({ name: event.target.value })} />
              </Field>
              <Field label={t("说明", "Description")}>
                <TextArea className="w-full" aria-label={t("工作流说明", "Workflow description")} style={{ minHeight: 60 }} value={workflow.description}
                  onChange={event => updateWorkflow({ description: event.target.value })} />
              </Field>
              <div className="ops-step-options">
                <Field label={t("失败后", "On failure")}>
                  <Select aria-label={t("失败后", "On failure")} className="w-full" value={workflow.failurePolicy} onValueChange={value => updateWorkflow({ failurePolicy: value as WorkflowDefinition["failurePolicy"] })}>
                    <option value="stop">{t("停止执行", "Stop")}</option>
                    <option value="continue">{t("继续执行", "Continue")}</option>
                  </Select>
                </Field>
                <Field label={t("状态", "Status")}>
                  <Select aria-label={t("状态", "Status")} className="w-full" value={workflow.enabled ? "enabled" : "disabled"} onValueChange={value => updateWorkflow({ enabled: value === "enabled" })}>
                    <option value="enabled">{t("已启用", "Enabled")}</option>
                    <option value="disabled">{t("已停用", "Disabled")}</option>
                  </Select>
                </Field>
                <Field label={t("定时启动", "Schedule")}>
                  <Select aria-label={t("定时启动", "Schedule")} className="w-full"
                    value={workflow.schedule?.enabled ? (workflow.schedule.mode ?? "interval") : "disabled"}
                    onValueChange={value => updateWorkflow({
                      schedule: {
                        enabled: value !== "disabled",
                        mode: value === "disabled"
                          ? (workflow.schedule?.mode ?? "interval")
                          : value === "daily" ? "daily" : "interval",
                        intervalMinutes: workflow.schedule?.intervalMinutes ?? 60,
                        dailyTime: workflow.schedule?.dailyTime ?? "09:00",
                      },
                    })}
                  >
                    <option value="disabled">{t("关闭", "Close")}</option>
                    <option value="interval">{t("按间隔启动", "Interval")}</option>
                    <option value="daily">{t("每日固定时间", "Daily")}</option>
                  </Select>
                </Field>
                {workflow.schedule?.enabled && (workflow.schedule.mode ?? "interval") === "interval" && (
                  <Field label={t("启动间隔（分钟）", "Interval (minutes)")}>
                    <Input aria-label={t("启动间隔（分钟）", "Interval (minutes)")} className="w-full"
                      type="number"
                      min={1}
                      max={10_080}
                      value={workflow.schedule.intervalMinutes}
                      onChange={(event) => updateWorkflow({
                        schedule: {
                          enabled: true,
                          mode: "interval",
                          intervalMinutes: Number(event.target.value),
                          dailyTime: workflow.schedule?.dailyTime ?? "09:00",
                        },
                      })}
                    />
                  </Field>
                )}
                {workflow.schedule?.enabled && workflow.schedule.mode === "daily" && (
                  <Field label={t("每日启动时间", "Daily start time")}>
                    <Input aria-label={t("每日启动时间", "Daily start time")} className="w-full"
                      type="time"
                      value={workflow.schedule.dailyTime ?? "09:00"}
                      onChange={(event) => updateWorkflow({
                        schedule: {
                          enabled: true,
                          mode: "daily",
                          intervalMinutes: workflow.schedule?.intervalMinutes ?? 60,
                          dailyTime: event.target.value,
                        },
                      })}
                    />
                  </Field>
                )}
              </div>
            </details>
            <details>
              <summary>{t("配置文件 ·", "Configuration files ·")} {workflow.configFiles?.length ?? 0}</summary>
              <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "8px 0" }}>
                <code style={{ marginRight: "auto", color: "var(--dl-success)", fontSize: "var(--dl-caption)" }}>
                  {"${config.path}"}
                </code>
                <Button type="button" disabled={preview} onClick={() => void openWorkflowConfigDirectory()}>
                  <AddIcon size={13} decorative />
                  {t("选择配置目录", "Choose configuration folder")}
                </Button>
              </div>
              {(workflow.configFiles ?? []).length > 0 && (
                <div style={{ display: "grid", gap: 6 }}>
                  {(workflow.configFiles ?? []).map((configFile) => {
                    const isDefault = workflow.defaultConfigId === configFile.id;
                    return (
                      <div
                        key={configFile.id}
                        style={{
                          minHeight: 42,
                          display: "grid",
                          gridTemplateColumns: "20px minmax(0,1fr) 30px",
                          alignItems: "center",
                          gap: 8,
                          padding: "5px 7px 5px 10px",
                          border: `1px solid ${isDefault ? "rgba(45,212,191,0.34)" : "var(--dl-border)"}`,
                          borderRadius: 7,
                          background: isDefault ? "rgba(13,148,136,0.08)" : "var(--dl-panel)",
                        }}
                      >
                        <Input
                          type="radio"
                          name={`workflow-default-config-${workflow.id}`}
                          checked={isDefault}
                          onChange={() => updateWorkflow({ defaultConfigId: configFile.id })}
                          aria-label={t(`将 ${configFile.name} 设为默认配置文件`, `Set ${configFile.name} as default configuration`)}
                          title={t("设为默认配置", "Set as default")}
                        />
                        <div style={{ minWidth: 0 }}>
                          <strong style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "var(--dl-font-size-sm)" }}>
                            {configFile.name}{isDefault ? t(" · 默认", " · Default") : ""}
                          </strong>
                          <span title={configFile.path} style={{ display: "block", marginTop: 3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--dl-muted)", fontSize: "var(--dl-caption)" }}>
                            {configFile.path}
                          </span>
                        </div>
                        <Button density="compact" variant="danger"
                          type="button"
                          style={{ width: 26, padding: 0 }}
                          onClick={() => removeWorkflowConfigFile(configFile.id)}
                          title={t(`移除 ${configFile.name}`, `Remove ${configFile.name}`)}
                          aria-label={t(`移除 ${configFile.name}`, `Remove ${configFile.name}`)}
                        >
                          <DeleteIcon size={12} decorative />
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </details>
          </div>

          <aside className="ops-step-properties">
            {!step ? <p>{t("选择一个步骤来编辑动作和完成条件。", "Select a step to edit its action and completion criteria.")}</p> : <>
              <div className="ops-step-heading">
                <strong>{t("步骤", "Step")} {stepIndex + 1}</strong>
                <Button aria-label={t("上移步骤", "Move step up")} disabled={stepIndex === 0} onClick={() => moveStep(-1)}>
                  <MoveUpIcon size={14} decorative />
                </Button>
                <Button aria-label={t("下移步骤", "Move step down")} disabled={stepIndex === workflow.steps.length - 1} onClick={() => moveStep(1)}>
                  <MoveDownIcon size={14} decorative />
                </Button>
                <Button aria-label={t("复制步骤", "Copy step")} title={t("复制步骤", "Copy step")} onClick={copySelectedStep}>
                  <CopyIcon size={14} decorative />
                </Button>
                <Button variant="danger" aria-label={t("删除步骤", "Delete step")} title={t("删除步骤", "Delete step")} onClick={deleteStep}>
                  <DeleteIcon size={14} decorative />
                </Button>
              </div>
              <div className="ops-step-heading">
                <label>
                  <Input type="checkbox" checked={step.enabled} onChange={event => updateStep({ enabled: event.target.checked })} />
                  {t("启用步骤", "Enable step")}
                </label>
                <Button disabled={!workflow.enabled || !step.enabled || !!draft || preview || !!debugRunId}
                  onClick={() => void debugStep()} title={draft ? t("请先保存步骤", "Save steps first") : t("只执行当前步骤，跳过前置条件与延迟", "Run this step only, skipping conditions and delay")}>
                  <Play size={13} />{t("单步调试", "Debug step")}
                </Button>
              </div>
              <Field label={t("步骤名称", "Step name")}>
                <Input className="w-full" aria-label={t("步骤名称", "Step name")} value={step.name} onChange={(event) => updateStep({ name: event.target.value })} />
              </Field>
              <Field label={t("动作内容", "Action")}>
                {step.action.type === "script" ? (
                  <div style={{ display: "grid", gap: 8 }}>
                    <Select className="w-full"
                      value={step.action.shell}
                      onValueChange={value => updateStepAction({ ...(step.action as ScriptAction), shell: value as ScriptAction["shell"] })}
                      aria-label={t("脚本 Shell", "Shell")}
                    >
                      <option value="terminal">Shell</option>
                      <option value="powershell">PowerShell</option>
                      <option value="cmd">CMD</option>
                      <option value="bat">BAT</option>
                      <option value="wsl">WSL</option>
                    </Select>
                    <Input className="w-full"
                      value={step.action.file ?? ""}
                      onChange={(event) => updateStepAction({ ...(step.action as ScriptAction), file: event.target.value })}
                      placeholder={t("脚本文件路径，可选", "Optional script path")}
                      aria-label={t("脚本文件路径", "Script path")}
                    />
                    <TextArea className="w-full"
                      style={{ height: 138, fontFamily: "var(--dl-mono)" }}
                      value={step.action.content}
                      onChange={(event) => updateStepAction({ ...(step.action as ScriptAction), content: event.target.value })}
                      placeholder={t("输入脚本内容", "Enter script")}
                      aria-label={t("脚本内容", "Script contents")}
                      spellCheck={false}
                    />
                  </div>
                ) : step.action.type === "project_task" ? (
                  <div style={{ display: "grid", gap: 7 }}>
                    <div style={{
                      padding: "9px",
                      borderRadius: 7,
                      border: "1px solid rgba(34,211,238,0.2)",
                      background: "rgba(8,145,178,0.08)",
                      color: "var(--dl-focus)",
                      fontSize: "var(--dl-font-size-sm)",
                      lineHeight: 1.55,
                    }}>
                      {`${(step.action as ProjectTaskAction).provider} · ${(step.action as ProjectTaskAction).file} · ${(step.action as ProjectTaskAction).taskName}`}
                    </div>
                    <div style={{ color: "var(--dl-muted)", fontSize: "var(--dl-font-size-sm)", lineHeight: 1.55 }}>
                      {t("执行时从项目目录读取最新任务。", "Reads the latest task from the project folder at runtime.")}
                    </div>
                  </div>
                ) : step.action.type === "capability" ? (
                  <div style={{ display: "grid", gap: 8 }}>
                    <div style={{
                      padding: "9px",
                      borderRadius: 7,
                      border: "1px solid rgba(45,212,191,0.22)",
                      background: "rgba(13,148,136,0.08)",
                      color: "var(--dl-success)",
                      fontSize: "var(--dl-font-size-sm)",
                      lineHeight: 1.55,
                      overflowWrap: "anywhere",
                    }}>
                      <strong>{step.action.capabilityId}</strong>
                      {Object.entries(step.action.inputs).map(([key, value]) => (
                        <span key={key} style={{ display: "block", marginTop: 4 }}>
                          {key}: {Array.isArray(value) ? value.join(", ") : String(value)}
                        </span>
                      ))}
                    </div>
                    <Button disabled={preview} onClick={() => setEditingStep(step)}>{t("编辑能力输入", "Edit inputs")}</Button>
                  </div>
                ) : (
                  <div style={{ display: "grid", gap: 8 }}>
                    <div style={{
                      padding: "8px 9px",
                      borderRadius: 7,
                      border: "1px solid var(--dl-border)",
                      background: "var(--dl-panel)",
                      color: "var(--dl-muted)",
                      fontSize: "var(--dl-font-size-sm)",
                      lineHeight: 1.5,
                      overflowWrap: "anywhere",
                    }}>
                      {ACTION_TYPE_META[step.action.type].label} · {actionDisplayName(step.action)}
                    </div>
                    <Button disabled={preview} onClick={() => setEditingStep(step)}>{t("更换动作", "Change action")}</Button>
                  </div>
                )}
              </Field>
              <Field label={t("执行条件", "Run conditions")}>
                <Select aria-label={t("执行条件", "Run conditions")} className="w-full"
                  value={step.condition.type}
                  onValueChange={value => updateStep({ condition: defaultCondition(value as StepCondition["type"]) })}
                >
                  <option value="always">{t("始终执行", "Always")}</option>
                  <option value="previous_success">{t("上一步成功", "Previous step succeeded")}</option>
                  <option value="previous_failed">{t("上一步失败", "Previous step failed")}</option>
                  <option value="platform">{t("指定系统", "Operating system")}</option>
                  <option value="path_exists">{t("路径存在", "Path exists")}</option>
                  <option value="env_equals">{t("环境变量等于", "Environment variable equals")}</option>
                </Select>
              </Field>
              {step.condition.type === "platform" && (
                <Field label={t("系统", "System")}>
                  <Select aria-label={t("系统", "System")} className="w-full" value={step.condition.platform} onValueChange={value => updateStep({ condition: { type: "platform", platform: value as "macos" | "windows" | "linux" } })}>
                    <option value="macos">macOS</option>
                    <option value="windows">Windows</option>
                    <option value="linux">Linux</option>
                  </Select>
                </Field>
              )}
              {step.condition.type === "path_exists" && (
                <Field label={t("路径", "Path")}>
                  <Input aria-label={t("路径", "Path")} className="w-full" value={step.condition.path} onChange={(event) => updateStep({ condition: { type: "path_exists", path: event.target.value } })} />
                </Field>
              )}
              {step.condition.type === "env_equals" && (
                <>
                  <Field label={t("变量名", "Variable name")}>
                    <Input aria-label={t("变量名", "Variable name")} className="w-full" value={step.condition.name} onChange={(event) => updateStep({ condition: { type: "env_equals", name: event.target.value, value: step.condition.type === "env_equals" ? step.condition.value : "" } })} />
                  </Field>
                  <Field label={t("期望值", "Expected value")}>
                    <Input aria-label={t("期望值", "Expected value")} className="w-full" value={step.condition.value} onChange={(event) => updateStep({ condition: { type: "env_equals", name: step.condition.type === "env_equals" ? step.condition.name : "", value: event.target.value } })} />
                  </Field>
                </>
              )}

              <Field label={t("完成判定", "Completion criteria")}>
                <Select aria-label={t("完成判定", "Completion criteria")} className="w-full"
                  value={step.completion.type}
                  disabled={step.action.type === "capability"}
                  onValueChange={value => updateStep({ completion: defaultCompletion(value as CompletionRule["type"]) })}
                >
                  {step.action.type === "capability" ? (
                    <option value="capability_completed">{t("能力执行完成", "Action completed")}</option>
                  ) : (
                    <>
                      <option value="action_resolved">{t("已触发", "Triggered")}</option>
                      <option value="process_started">{t("进程已启动", "Process started")}</option>
                      <option value="process_exit">{t("进程退出且成功", "Process exited successfully")}</option>
                      <option value="port_ready">{t("端口可用", "Port available")}</option>
                      <option value="timer">{t("计时结束", "Timer elapsed")}</option>
                      <option value="manual">{t("人工确认", "Manual confirmation")}</option>
                    </>
                  )}
                </Select>
              </Field>
              {step.completion.type === "process_started" && (
                <>
                  <Field label={t("稳定时长（毫秒）", "Stable duration (ms)")}>
                    <Input aria-label={t("稳定时长（毫秒）", "Stable duration (ms)")} className="w-full" type="number" min={0} value={step.completion.stabilizationMs} onChange={(event) => updateStep({ completion: { type: "process_started", stabilizationMs: Number(event.target.value), timeoutMs: step.completion.type === "process_started" ? step.completion.timeoutMs : 15_000 } })} />
                  </Field>
                  <Field label={t("超时时长（毫秒）", "Timeout (ms)")}>
                    <Input aria-label={t("超时时长（毫秒）", "Timeout (ms)")} className="w-full" type="number" min={1} value={step.completion.timeoutMs} onChange={(event) => updateStep({ completion: { type: "process_started", stabilizationMs: step.completion.type === "process_started" ? step.completion.stabilizationMs : 800, timeoutMs: Number(event.target.value) } })} />
                  </Field>
                </>
              )}
              {step.completion.type === "process_exit" && (
                <>
                  <Field label={t("成功退出码", "Success exit codes")}>
                    <Input aria-label={t("成功退出码", "Success exit codes")} className="w-full"
                      value={step.completion.successCodes.join(",")}
                      onChange={(event) => updateStep({
                        completion: {
                          type: "process_exit",
                          successCodes: event.target.value.split(",").map(Number).filter(Number.isFinite),
                          timeoutMs: step.completion.type === "process_exit" ? step.completion.timeoutMs : 120_000,
                        },
                      })}
                    />
                  </Field>
                  <Field label={t("超时时长（毫秒）", "Timeout (ms)")}>
                    <Input aria-label={t("超时时长（毫秒）", "Timeout (ms)")} className="w-full" type="number" min={1} value={step.completion.timeoutMs} onChange={(event) => updateStep({ completion: { type: "process_exit", successCodes: step.completion.type === "process_exit" ? step.completion.successCodes : [0], timeoutMs: Number(event.target.value) } })} />
                  </Field>
                </>
              )}
              {step.completion.type === "port_ready" && (
                <>
                  <Field label={t("主机", "Host")}>
                    <Input aria-label={t("主机", "Host")} className="w-full" value={step.completion.host} onChange={(event) => updateStep({ completion: { type: "port_ready", host: event.target.value, port: step.completion.type === "port_ready" ? step.completion.port : 3000, intervalMs: step.completion.type === "port_ready" ? step.completion.intervalMs : 500, timeoutMs: step.completion.type === "port_ready" ? step.completion.timeoutMs : 30_000 } })} />
                  </Field>
                  <Field label={t("端口", "Port")}>
                    <Input aria-label={t("端口", "Port")} className="w-full" type="number" min={1} max={65535} value={step.completion.port} onChange={(event) => updateStep({ completion: { type: "port_ready", host: step.completion.type === "port_ready" ? step.completion.host : "127.0.0.1", port: Number(event.target.value), intervalMs: step.completion.type === "port_ready" ? step.completion.intervalMs : 500, timeoutMs: step.completion.type === "port_ready" ? step.completion.timeoutMs : 30_000 } })} />
                  </Field>
                  <Field label={t("轮询间隔（毫秒）", "Poll interval (ms)")}>
                    <Input aria-label={t("轮询间隔（毫秒）", "Poll interval (ms)")} className="w-full" type="number" min={50} value={step.completion.intervalMs} onChange={(event) => updateStep({ completion: { type: "port_ready", host: step.completion.type === "port_ready" ? step.completion.host : "127.0.0.1", port: step.completion.type === "port_ready" ? step.completion.port : 3000, intervalMs: Number(event.target.value), timeoutMs: step.completion.type === "port_ready" ? step.completion.timeoutMs : 30_000 } })} />
                  </Field>
                  <Field label={t("超时时长（毫秒）", "Timeout (ms)")}>
                    <Input aria-label={t("超时时长（毫秒）", "Timeout (ms)")} className="w-full" type="number" min={1} value={step.completion.timeoutMs} onChange={(event) => updateStep({ completion: { type: "port_ready", host: step.completion.type === "port_ready" ? step.completion.host : "127.0.0.1", port: step.completion.type === "port_ready" ? step.completion.port : 3000, intervalMs: step.completion.type === "port_ready" ? step.completion.intervalMs : 500, timeoutMs: Number(event.target.value) } })} />
                  </Field>
                </>
              )}
              {step.completion.type === "timer" && (
                <Field label={t("等待时长（毫秒）", "Wait (ms)")}>
                  <Input aria-label={t("等待时长（毫秒）", "Wait (ms)")} className="w-full" type="number" min={1} value={step.completion.durationMs} onChange={(event) => updateStep({ completion: { type: "timer", durationMs: Number(event.target.value) } })} />
                </Field>
              )}
              <Field label={t("执行前延迟（毫秒）", "Start delay (ms)")}>
                <Input aria-label={t("执行前延迟（毫秒）", "Start delay (ms)")} className="w-full" type="number" min={0} value={step.delayMs} onChange={(event) => updateStep({ delayMs: Number(event.target.value) })} />
              </Field>
              <Field label={t("失败后最多尝试", "Max attempts")}>
                <Select aria-label={t("失败后最多尝试", "Max attempts")} className="w-full"
                  value={step.retry?.maxAttempts ?? 1}
                  onValueChange={value => {
                    const maxAttempts = Number(value);
                    updateStep({
                      retry: maxAttempts > 1
                        ? { maxAttempts, delayMs: step.retry?.delayMs ?? 1000 }
                        : undefined,
                    });
                  }}
                >
                  <option value={1}>{t("1 次", "1 attempt")}</option>
                  <option value={2}>{t("2 次", "2 attempts")}</option>
                  <option value={3}>{t("3 次", "3 attempts")}</option>
                  <option value={4}>{t("4 次", "4 attempts")}</option>
                  <option value={5}>{t("5 次", "5 attempts")}</option>
                </Select>
              </Field>
              {(step.retry?.maxAttempts ?? 1) > 1 && (
                <Field label={t("重试间隔（毫秒）", "Retry interval (ms)")}>
                  <Input aria-label={t("重试间隔（毫秒）", "Retry interval (ms)")} className="w-full"
                    type="number"
                    min={0}
                    max={300_000}
                    value={step.retry?.delayMs ?? 1000}
                    onChange={(event) => updateStep({
                      retry: {
                        maxAttempts: step.retry?.maxAttempts ?? 2,
                        delayMs: Number(event.target.value),
                      },
                    })}
                  />
                </Field>
              )}
            </>}
          </aside>
        </div>
      )}

      {editingStep && (
        <BindingModal
          keyId={editingStep === "new" ? t("步骤", "Step") : editingStep.name}
          bindingLabel={t("工作流步骤", "Workflow steps")}
          initialAction={editingStep === "new" ? null : editingStep.action}
          capabilities={capabilities}
          capabilityReferences={capabilityReferences}
          onClose={() => setEditingStep(null)}
          onSave={saveStepAction}
        />
      )}
      {configDiscovery && (
        <div
          className="theme-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setConfigDiscovery(null);
          }}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 3000,
            display: "grid",
            placeItems: "center",
            padding: 20,
            background: "rgba(3,7,18,0.58)",
          }}
        >
          <section
            className="theme-dialog-surface"
            role="dialog"
            aria-modal="true"
            aria-labelledby="workflow-config-discovery-title"
            style={{
              width: 620,
              maxWidth: "calc(100vw - 32px)",
              maxHeight: "min(720px, calc(100vh - 40px))",
              display: "flex",
              flexDirection: "column",
              borderRadius: 12,
              overflow: "hidden",
              background: "var(--theme-bg-solid)",
              color: "var(--dl-text)",
            }}
          >
            <header style={{ minHeight: 56, display: "flex", alignItems: "center", padding: "0 16px", borderBottom: "1px solid var(--dl-border)" }}>
              <div style={{ minWidth: 0 }}>
                <strong id="workflow-config-discovery-title" style={{ display: "block", fontSize: "var(--dl-font-size)" }}>{t("选择目录中的配置文件", "Select a configuration file")}</strong>
                <span title={configDiscovery.root} style={{ display: "block", maxWidth: 560, marginTop: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--dl-muted)", fontSize: "var(--dl-caption)" }}>
                  {configDiscovery.root} · {configDiscovery.files.length} {t("个候选", "candidates")}
                </span>
              </div>
            </header>
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) 130px", gap: 8, padding: "12px 14px 9px" }}>
              <Input className="w-full"
                value={configDiscoveryQuery}
                onChange={(event) => setConfigDiscoveryQuery(event.target.value)}
                placeholder={t("按目录或文件名搜索", "Search by folder or filename")}
                aria-label={t("搜索配置文件", "Search configuration files")}
                autoFocus
              />
              <Select className="w-full"
                value={configDiscoveryExtension}
                onValueChange={setConfigDiscoveryExtension}
                aria-label={t("配置文件后缀", "File extension")}
              >
                <option value="all">{t("全部后缀", "All extensions")}</option>
                {configDiscoveryExtensions.map((extension) => (
                  <option key={extension} value={extension}>.{extension}</option>
                ))}
              </Select>
            </div>
            <div style={{ minHeight: 180, flex: 1, display: "grid", alignContent: "start", gap: 6, padding: "4px 14px 12px", overflow: "auto" }}>
              {visibleConfigCandidates.map((candidate) => {
                const selected = configDiscoverySelection === candidate.path;
                const existing = (workflow?.configFiles ?? []).some((item) => item.path === candidate.path);
                return (
                  <label
                    key={candidate.path}
                    style={{
                      minHeight: 48,
                      display: "grid",
                      gridTemplateColumns: "22px minmax(0,1fr) auto",
                      alignItems: "center",
                      gap: 9,
                      padding: "6px 10px",
                      border: `1px solid ${selected ? "var(--dl-focus)" : "var(--dl-border)"}`,
                      borderRadius: 7,
                      background: selected ? "var(--dl-highlight)" : "var(--dl-panel)",
                      cursor: "pointer",
                    }}
                  >
                    <Input
                      type="radio"
                      name="workflow-config-candidate"
                      value={candidate.path}
                      checked={selected}
                      onChange={() => setConfigDiscoverySelection(candidate.path)}
                    />
                    <span style={{ minWidth: 0 }}>
                      <strong style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "var(--dl-font-size-sm)" }}>
                        {candidate.name}
                      </strong>
                      <span title={candidate.relativePath} style={{ display: "block", marginTop: 3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--dl-muted)", fontSize: "var(--dl-caption)" }}>
                        {candidate.relativePath}
                      </span>
                    </span>
                    <span style={{ color: existing ? "var(--dl-success)" : "var(--dl-muted)", fontSize: "var(--dl-caption)" }}>
                      {existing ? t("已添加", "Added") : `.${candidate.extension}`}
                    </span>
                  </label>
                );
              })}
              {!visibleConfigCandidates.length && (
                <div style={{ display: "grid", placeItems: "center", minHeight: 160, color: "var(--dl-muted)", fontSize: "var(--dl-caption)" }}>
                  {t("没有匹配的配置文件", "No matching configuration files")}
                </div>
              )}
            </div>
            <footer style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "10px 14px", borderTop: "1px solid var(--dl-border)" }}>
              <span style={{ color: "var(--dl-muted)", fontSize: "var(--dl-caption)" }}>
                {configDiscovery.truncated ? t("目录较大，仅显示前 512 个配置文件", "Large folder. Showing only the first 512 configuration files.") : t(`当前显示 ${visibleConfigCandidates.length} 个`, `Showing ${visibleConfigCandidates.length}`)}
              </span>
              <div style={{ display: "flex", gap: 8 }}>
                <Button type="button" onClick={() => setConfigDiscovery(null)}>{t("取消", "Cancel")}</Button>
                <Button variant="primary"
                  type="button"
                  disabled={!configDiscoverySelection}
                  onClick={addDiscoveredWorkflowConfig}
                >
                  {t("选择此文件", "Select file")}
                </Button>
              </div>
            </footer>
          </section>
        </div>
      )}
      {confirmRequest && (
        <ConfirmDialog
          title={confirmRequest.title}
          message={confirmRequest.message}
          confirmLabel={confirmRequest.confirmLabel}
          onConfirm={confirmRequest.onConfirm}
          onCancel={() => setConfirmRequest(null)}
        />
      )}
    </section>
  );
}
