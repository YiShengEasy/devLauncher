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
import { ACTION_TYPE_META } from "@/types/actions";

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
    ? `每日 ${schedule.dailyTime ?? "09:00"}`
    : `每 ${schedule.intervalMinutes} 分钟`;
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
      title: "放弃未保存的修改？",
      message: "尚未保存“" + draft.name + "”的修改。",
      confirmLabel: "放弃修改",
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
    }).catch(error => { if (!disposed) setStatus(String(error)); });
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
        title: "选择配置目录",
      });
      if (typeof selected !== "string") return;
      setStatus("正在扫描配置目录…");
      const discovery = await discoverWorkflowConfigFiles(selected);
      if (!discovery.files.length) {
        setStatus("目录中没有发现支持的配置文件");
        return;
      }
      setConfigDiscovery(discovery);
      setConfigDiscoverySelection(discovery.files[0].path);
      setConfigDiscoveryQuery("");
      setConfigDiscoveryExtension("all");
      setStatus(discovery.truncated
        ? `已显示前 ${discovery.files.length} 个配置文件`
        : `发现 ${discovery.files.length} 个配置文件`);
    } catch (error) {
      setStatus(String(error));
    } finally {
      setScanning(false);
    }
  };

  const addDiscoveredWorkflowConfig = () => {
    if (!workflow || !configDiscovery) return;
    const candidate = configDiscovery.files.find((item) => item.path === configDiscoverySelection);
    if (!candidate) {
      setStatus("请先选择一个配置文件");
      return;
    }
    const existing = (workflow.configFiles ?? []).find((item) => item.path === candidate.path);
    if (existing) {
      updateWorkflow({ defaultConfigId: existing.id });
      setConfigDiscovery(null);
      setStatus(`已将 ${existing.name} 设为默认配置文件`);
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
    setStatus(`已加入工作流配置文件：${candidate.relativePath}`);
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
      setStatus(report.warnings.join("；") || "步骤已保存");
    } catch (error) {
      setStatus(String(error));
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
    setStatus(`已复制步骤“${step.name}”`);
  };

  const pasteCopiedStep = () => {
    if (!workflow || !stepClipboard) return;
    const newStepId = createWorkflowStep(stepClipboard.step.action).id;
    const pastedStep = pasteWorkflowStep(stepClipboard, workflow.id, newStepId);
    updateWorkflow({ steps: [...workflow.steps, pastedStep] });
    setSelectedStepId(pastedStep.id);
    setStatus(`已从“${stepClipboard.sourceWorkflowName}”粘贴步骤“${pastedStep.name}”`);
  };

  const deleteStep = () => {
    if (!workflow || !step) return;
    const stepId = step.id;
    const stepName = step.name;
    const stepNumber = workflow.steps.findIndex((item) => item.id === stepId) + 1;
    setConfirmRequest({
      title: "删除步骤",
      message: `删除步骤 ${String(stepNumber).padStart(2, "0")} · “${stepName}”？`,
      confirmLabel: "删除此步骤",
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
      setStatus(String(error));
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
    <section className="ops-step-editor" aria-label={focused ? "启动步骤" : "管理工作流"} inert={busy}>
      <header className="ops-step-toolbar">
        <Button onClick={requestClose}><ArrowLeft size={15} />返回</Button>
        {focused ? (
          <strong title={workflow?.name}>启动步骤{workflow ? " · " + workflow.name : ""}</strong>
        ) : (
          <>
            <Select aria-label="选择工作流" value={selectedId ?? ""} onValueChange={value => {
              const next = choices.find(item => item.id === value);
              requestDiscard(() => selectWorkflow(next));
            }}>
              {!choices.length && !draft && <option value="">暂无工作流</option>}
              {draft && !source && <option value={draft.id}>{draft.name}</option>}
              {choices.map(item => <option key={item.id} value={item.id}>
                {item.id === draft?.id ? draft.name : item.name}
              </option>)}
            </Select>
            <Button onClick={() => requestDiscard(() => selectWorkflow(createWorkflow(), true))}>
              <AddIcon size={13} decorative />新建工作流
            </Button>
          </>
        )}
        <span className="ops-step-dirty">{draft && "未保存"}</span>
        <Button variant="primary" onClick={() => void persist()} disabled={preview || !draft || busy}>
          <CheckIcon size={14} decorative />{saving ? "保存中…" : "保存步骤"}
        </Button>
      </header>
      {status && <div role="status" className="ops-step-feedback">{status}</div>}
      {debugRun && <div role="status" className="ops-step-feedback">
        <span>单步调试 · {debugStepResult?.name} · {runStatusLabel(debugRun.status)}
          {debugStepResult?.message && " · " + debugStepResult.message}</span>
        {manualStep && debugStepResult && (
          <Button onClick={() => void confirmWorkflowStep(debugRun.id, debugStepResult.stepId)
            .catch(error => setStatus(String(error)))}>确认已完成</Button>
        )}
      </div>}

      {!workflow ? (
        <div className="ops-empty">
          {focused ? "找不到关联的工作流，请返回检查项目配置。" : "新建工作流，添加第一个步骤。"}
        </div>
      ) : (
        <div className="ops-step-body" key={workflow.id}>
          <div className="ops-step-order">
            <div className="ops-step-heading">
              <strong>执行顺序 · {workflow.steps.length}</strong>
              {stepClipboard && <Button onClick={pasteCopiedStep} title={stepClipboard.step.name}>
                <PasteIcon size={13} decorative />粘贴
              </Button>}
              <Button onClick={() => setEditingStep("new")} disabled={preview}>
                <AddIcon size={13} decorative />添加步骤
              </Button>
            </div>
            {!workflow.steps.length && <p>添加脚本、项目任务或其他动作。</p>}
            {workflow.steps.map((item, index) => (
              <Button variant="plain"
                key={item.id} type="button" className="ops-step-row"
                aria-pressed={item.id === selectedStepId} onClick={() => setSelectedStepId(item.id)}
              >
                <span>{String(index + 1).padStart(2, "0")}</span>
                <ActionIcon action={item.action} size={24} />
                <span>
                  <strong>{item.name}{!item.enabled && " · 停用"}</strong>
                  <small>{ACTION_TYPE_META[item.action.type].label} · {conditionLabel(item.condition)} · {completionLabel(item.completion)}</small>
                </span>
              </Button>
            ))}

            <details open={!source}>
              <summary>执行设置{!workflow.enabled && " · 已停用"}
                {workflow.schedule?.enabled && " · " + scheduleSummary(workflow.schedule)}
              </summary>
              <Field label="工作流名称">
                <Input className="w-full" aria-label="工作流名称" value={workflow.name}
                  onChange={event => updateWorkflow({ name: event.target.value })} />
              </Field>
              <Field label="说明">
                <TextArea className="w-full" aria-label="工作流说明" style={{ minHeight: 60 }} value={workflow.description}
                  onChange={event => updateWorkflow({ description: event.target.value })} />
              </Field>
              <div className="ops-step-options">
                <Field label="失败后">
                  <Select aria-label="失败后" className="w-full" value={workflow.failurePolicy} onValueChange={value => updateWorkflow({ failurePolicy: value as WorkflowDefinition["failurePolicy"] })}>
                    <option value="stop">停止执行</option>
                    <option value="continue">继续执行</option>
                  </Select>
                </Field>
                <Field label="状态">
                  <Select aria-label="状态" className="w-full" value={workflow.enabled ? "enabled" : "disabled"} onValueChange={value => updateWorkflow({ enabled: value === "enabled" })}>
                    <option value="enabled">已启用</option>
                    <option value="disabled">已停用</option>
                  </Select>
                </Field>
                <Field label="定时启动">
                  <Select aria-label="定时启动" className="w-full"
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
                    <option value="disabled">关闭</option>
                    <option value="interval">按间隔启动</option>
                    <option value="daily">每日固定时间</option>
                  </Select>
                </Field>
                {workflow.schedule?.enabled && (workflow.schedule.mode ?? "interval") === "interval" && (
                  <Field label="启动间隔（分钟）">
                    <Input aria-label="启动间隔（分钟）" className="w-full"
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
                  <Field label="每日启动时间">
                    <Input aria-label="每日启动时间" className="w-full"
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
              <summary>配置文件 · {workflow.configFiles?.length ?? 0}</summary>
              <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "8px 0" }}>
                <code style={{ marginRight: "auto", color: "rgba(94,234,212,0.78)", fontSize: "var(--dl-caption)" }}>
                  {"${config.path}"}
                </code>
                <Button type="button" disabled={preview} onClick={() => void openWorkflowConfigDirectory()}>
                  <AddIcon size={13} decorative />
                  选择配置目录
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
                          border: `1px solid ${isDefault ? "rgba(45,212,191,0.34)" : "rgba(255,255,255,0.09)"}`,
                          borderRadius: 7,
                          background: isDefault ? "rgba(13,148,136,0.08)" : "rgba(255,255,255,0.025)",
                        }}
                      >
                        <Input
                          type="radio"
                          name={`workflow-default-config-${workflow.id}`}
                          checked={isDefault}
                          onChange={() => updateWorkflow({ defaultConfigId: configFile.id })}
                          aria-label={`将 ${configFile.name} 设为默认配置文件`}
                          title="设为默认配置"
                        />
                        <div style={{ minWidth: 0 }}>
                          <strong style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "var(--dl-font-size-sm)" }}>
                            {configFile.name}{isDefault ? " · 默认" : ""}
                          </strong>
                          <span title={configFile.path} style={{ display: "block", marginTop: 3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "rgba(255,255,255,0.58)", fontSize: "var(--dl-caption)" }}>
                            {configFile.path}
                          </span>
                        </div>
                        <Button density="compact" variant="danger"
                          type="button"
                          style={{ width: 26, padding: 0 }}
                          onClick={() => removeWorkflowConfigFile(configFile.id)}
                          title={`移除 ${configFile.name}`}
                          aria-label={`移除 ${configFile.name}`}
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
            {!step ? <p>选择一个步骤来编辑动作和完成条件。</p> : <>
              <div className="ops-step-heading">
                <strong>步骤 {stepIndex + 1}</strong>
                <Button aria-label="上移步骤" disabled={stepIndex === 0} onClick={() => moveStep(-1)}>
                  <MoveUpIcon size={14} decorative />
                </Button>
                <Button aria-label="下移步骤" disabled={stepIndex === workflow.steps.length - 1} onClick={() => moveStep(1)}>
                  <MoveDownIcon size={14} decorative />
                </Button>
                <Button aria-label="复制步骤" title="复制步骤" onClick={copySelectedStep}>
                  <CopyIcon size={14} decorative />
                </Button>
                <Button variant="danger" aria-label="删除步骤" title="删除步骤" onClick={deleteStep}>
                  <DeleteIcon size={14} decorative />
                </Button>
              </div>
              <div className="ops-step-heading">
                <label>
                  <Input type="checkbox" checked={step.enabled} onChange={event => updateStep({ enabled: event.target.checked })} />
                  启用步骤
                </label>
                <Button disabled={!workflow.enabled || !step.enabled || !!draft || preview || !!debugRunId}
                  onClick={() => void debugStep()} title={draft ? "请先保存步骤" : "只执行当前步骤，跳过前置条件与延迟"}>
                  <Play size={13} />单步调试
                </Button>
              </div>
              <Field label="步骤名称">
                <Input className="w-full" aria-label="步骤名称" value={step.name} onChange={(event) => updateStep({ name: event.target.value })} />
              </Field>
              <Field label="动作内容">
                {step.action.type === "script" ? (
                  <div style={{ display: "grid", gap: 8 }}>
                    <Select className="w-full"
                      value={step.action.shell}
                      onValueChange={value => updateStepAction({ ...(step.action as ScriptAction), shell: value as ScriptAction["shell"] })}
                      aria-label="脚本 Shell"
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
                      placeholder="脚本文件路径，可选"
                      aria-label="脚本文件路径"
                    />
                    <TextArea className="w-full"
                      style={{ height: 138, fontFamily: "var(--dl-mono)" }}
                      value={step.action.content}
                      onChange={(event) => updateStepAction({ ...(step.action as ScriptAction), content: event.target.value })}
                      placeholder="输入脚本内容"
                      aria-label="脚本内容"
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
                      color: "rgba(207,250,254,0.74)",
                      fontSize: "var(--dl-font-size-sm)",
                      lineHeight: 1.55,
                    }}>
                      {`${(step.action as ProjectTaskAction).provider} · ${(step.action as ProjectTaskAction).file} · ${(step.action as ProjectTaskAction).taskName}`}
                    </div>
                    <div style={{ color: "rgba(255,255,255,0.58)", fontSize: "var(--dl-font-size-sm)", lineHeight: 1.55 }}>
                      执行时从项目目录读取最新任务。
                    </div>
                  </div>
                ) : step.action.type === "capability" ? (
                  <div style={{ display: "grid", gap: 8 }}>
                    <div style={{
                      padding: "9px",
                      borderRadius: 7,
                      border: "1px solid rgba(45,212,191,0.22)",
                      background: "rgba(13,148,136,0.08)",
                      color: "rgba(204,251,241,0.78)",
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
                    <Button disabled={preview} onClick={() => setEditingStep(step)}>编辑能力输入</Button>
                  </div>
                ) : (
                  <div style={{ display: "grid", gap: 8 }}>
                    <div style={{
                      padding: "8px 9px",
                      borderRadius: 7,
                      border: "1px solid rgba(255,255,255,0.09)",
                      background: "rgba(255,255,255,0.035)",
                      color: "rgba(226,232,244,0.62)",
                      fontSize: "var(--dl-font-size-sm)",
                      lineHeight: 1.5,
                      overflowWrap: "anywhere",
                    }}>
                      {ACTION_TYPE_META[step.action.type].label} · {step.action.name}
                    </div>
                    <Button disabled={preview} onClick={() => setEditingStep(step)}>更换动作</Button>
                  </div>
                )}
              </Field>
              <Field label="执行条件">
                <Select aria-label="执行条件" className="w-full"
                  value={step.condition.type}
                  onValueChange={value => updateStep({ condition: defaultCondition(value as StepCondition["type"]) })}
                >
                  <option value="always">始终执行</option>
                  <option value="previous_success">上一步成功</option>
                  <option value="previous_failed">上一步失败</option>
                  <option value="platform">指定系统</option>
                  <option value="path_exists">路径存在</option>
                  <option value="env_equals">环境变量等于</option>
                </Select>
              </Field>
              {step.condition.type === "platform" && (
                <Field label="系统">
                  <Select aria-label="系统" className="w-full" value={step.condition.platform} onValueChange={value => updateStep({ condition: { type: "platform", platform: value as "macos" | "windows" | "linux" } })}>
                    <option value="macos">macOS</option>
                    <option value="windows">Windows</option>
                    <option value="linux">Linux</option>
                  </Select>
                </Field>
              )}
              {step.condition.type === "path_exists" && (
                <Field label="路径">
                  <Input aria-label="路径" className="w-full" value={step.condition.path} onChange={(event) => updateStep({ condition: { type: "path_exists", path: event.target.value } })} />
                </Field>
              )}
              {step.condition.type === "env_equals" && (
                <>
                  <Field label="变量名">
                    <Input aria-label="变量名" className="w-full" value={step.condition.name} onChange={(event) => updateStep({ condition: { type: "env_equals", name: event.target.value, value: step.condition.type === "env_equals" ? step.condition.value : "" } })} />
                  </Field>
                  <Field label="期望值">
                    <Input aria-label="期望值" className="w-full" value={step.condition.value} onChange={(event) => updateStep({ condition: { type: "env_equals", name: step.condition.type === "env_equals" ? step.condition.name : "", value: event.target.value } })} />
                  </Field>
                </>
              )}

              <Field label="完成判定">
                <Select aria-label="完成判定" className="w-full"
                  value={step.completion.type}
                  disabled={step.action.type === "capability"}
                  onValueChange={value => updateStep({ completion: defaultCompletion(value as CompletionRule["type"]) })}
                >
                  {step.action.type === "capability" ? (
                    <option value="capability_completed">能力执行完成</option>
                  ) : (
                    <>
                      <option value="action_resolved">已触发</option>
                      <option value="process_started">进程已启动</option>
                      <option value="process_exit">进程退出且成功</option>
                      <option value="port_ready">端口可用</option>
                      <option value="timer">计时结束</option>
                      <option value="manual">人工确认</option>
                    </>
                  )}
                </Select>
              </Field>
              {step.completion.type === "process_started" && (
                <>
                  <Field label="稳定时长（毫秒）">
                    <Input aria-label="稳定时长（毫秒）" className="w-full" type="number" min={0} value={step.completion.stabilizationMs} onChange={(event) => updateStep({ completion: { type: "process_started", stabilizationMs: Number(event.target.value), timeoutMs: step.completion.type === "process_started" ? step.completion.timeoutMs : 15_000 } })} />
                  </Field>
                  <Field label="超时时长（毫秒）">
                    <Input aria-label="超时时长（毫秒）" className="w-full" type="number" min={1} value={step.completion.timeoutMs} onChange={(event) => updateStep({ completion: { type: "process_started", stabilizationMs: step.completion.type === "process_started" ? step.completion.stabilizationMs : 800, timeoutMs: Number(event.target.value) } })} />
                  </Field>
                </>
              )}
              {step.completion.type === "process_exit" && (
                <>
                  <Field label="成功退出码">
                    <Input aria-label="成功退出码" className="w-full"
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
                  <Field label="超时时长（毫秒）">
                    <Input aria-label="超时时长（毫秒）" className="w-full" type="number" min={1} value={step.completion.timeoutMs} onChange={(event) => updateStep({ completion: { type: "process_exit", successCodes: step.completion.type === "process_exit" ? step.completion.successCodes : [0], timeoutMs: Number(event.target.value) } })} />
                  </Field>
                </>
              )}
              {step.completion.type === "port_ready" && (
                <>
                  <Field label="主机">
                    <Input aria-label="主机" className="w-full" value={step.completion.host} onChange={(event) => updateStep({ completion: { type: "port_ready", host: event.target.value, port: step.completion.type === "port_ready" ? step.completion.port : 3000, intervalMs: step.completion.type === "port_ready" ? step.completion.intervalMs : 500, timeoutMs: step.completion.type === "port_ready" ? step.completion.timeoutMs : 30_000 } })} />
                  </Field>
                  <Field label="端口">
                    <Input aria-label="端口" className="w-full" type="number" min={1} max={65535} value={step.completion.port} onChange={(event) => updateStep({ completion: { type: "port_ready", host: step.completion.type === "port_ready" ? step.completion.host : "127.0.0.1", port: Number(event.target.value), intervalMs: step.completion.type === "port_ready" ? step.completion.intervalMs : 500, timeoutMs: step.completion.type === "port_ready" ? step.completion.timeoutMs : 30_000 } })} />
                  </Field>
                  <Field label="轮询间隔（毫秒）">
                    <Input aria-label="轮询间隔（毫秒）" className="w-full" type="number" min={50} value={step.completion.intervalMs} onChange={(event) => updateStep({ completion: { type: "port_ready", host: step.completion.type === "port_ready" ? step.completion.host : "127.0.0.1", port: step.completion.type === "port_ready" ? step.completion.port : 3000, intervalMs: Number(event.target.value), timeoutMs: step.completion.type === "port_ready" ? step.completion.timeoutMs : 30_000 } })} />
                  </Field>
                  <Field label="超时时长（毫秒）">
                    <Input aria-label="超时时长（毫秒）" className="w-full" type="number" min={1} value={step.completion.timeoutMs} onChange={(event) => updateStep({ completion: { type: "port_ready", host: step.completion.type === "port_ready" ? step.completion.host : "127.0.0.1", port: step.completion.type === "port_ready" ? step.completion.port : 3000, intervalMs: step.completion.type === "port_ready" ? step.completion.intervalMs : 500, timeoutMs: Number(event.target.value) } })} />
                  </Field>
                </>
              )}
              {step.completion.type === "timer" && (
                <Field label="等待时长（毫秒）">
                  <Input aria-label="等待时长（毫秒）" className="w-full" type="number" min={1} value={step.completion.durationMs} onChange={(event) => updateStep({ completion: { type: "timer", durationMs: Number(event.target.value) } })} />
                </Field>
              )}
              <Field label="执行前延迟（毫秒）">
                <Input aria-label="执行前延迟（毫秒）" className="w-full" type="number" min={0} value={step.delayMs} onChange={(event) => updateStep({ delayMs: Number(event.target.value) })} />
              </Field>
              <Field label="失败后最多尝试">
                <Select aria-label="失败后最多尝试" className="w-full"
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
                  <option value={1}>1 次</option>
                  <option value={2}>2 次</option>
                  <option value={3}>3 次</option>
                  <option value={4}>4 次</option>
                  <option value={5}>5 次</option>
                </Select>
              </Field>
              {(step.retry?.maxAttempts ?? 1) > 1 && (
                <Field label="重试间隔（毫秒）">
                  <Input aria-label="重试间隔（毫秒）" className="w-full"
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
          keyId={editingStep === "new" ? "步骤" : editingStep.name}
          bindingLabel="工作流步骤"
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
              background: "var(--theme-bg, rgba(16,22,34,0.98))",
            }}
          >
            <header style={{ minHeight: 56, display: "flex", alignItems: "center", padding: "0 16px", borderBottom: "1px solid rgba(255,255,255,0.08)" }}>
              <div style={{ minWidth: 0 }}>
                <strong id="workflow-config-discovery-title" style={{ display: "block", fontSize: "var(--dl-font-size)" }}>选择目录中的配置文件</strong>
                <span title={configDiscovery.root} style={{ display: "block", maxWidth: 560, marginTop: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "rgba(255,255,255,0.58)", fontSize: "var(--dl-caption)" }}>
                  {configDiscovery.root} · {configDiscovery.files.length} 个候选
                </span>
              </div>
            </header>
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) 130px", gap: 8, padding: "12px 14px 9px" }}>
              <Input className="w-full"
                value={configDiscoveryQuery}
                onChange={(event) => setConfigDiscoveryQuery(event.target.value)}
                placeholder="按目录或文件名搜索"
                aria-label="搜索配置文件"
                autoFocus
              />
              <Select className="w-full"
                value={configDiscoveryExtension}
                onValueChange={setConfigDiscoveryExtension}
                aria-label="配置文件后缀"
              >
                <option value="all">全部后缀</option>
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
                      border: `1px solid ${selected ? "rgba(96,165,250,0.5)" : "rgba(255,255,255,0.09)"}`,
                      borderRadius: 7,
                      background: selected ? "rgba(37,99,235,0.12)" : "rgba(255,255,255,0.025)",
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
                      <span title={candidate.relativePath} style={{ display: "block", marginTop: 3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "rgba(255,255,255,0.58)", fontSize: "var(--dl-caption)" }}>
                        {candidate.relativePath}
                      </span>
                    </span>
                    <span style={{ color: existing ? "#6ee7b7" : "rgba(255,255,255,0.3)", fontSize: "var(--dl-caption)" }}>
                      {existing ? "已添加" : `.${candidate.extension}`}
                    </span>
                  </label>
                );
              })}
              {!visibleConfigCandidates.length && (
                <div style={{ display: "grid", placeItems: "center", minHeight: 160, color: "rgba(255,255,255,0.60)", fontSize: "var(--dl-caption)" }}>
                  没有匹配的配置文件
                </div>
              )}
            </div>
            <footer style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "10px 14px", borderTop: "1px solid rgba(255,255,255,0.08)" }}>
              <span style={{ color: "rgba(255,255,255,0.60)", fontSize: "var(--dl-caption)" }}>
                {configDiscovery.truncated ? "目录较大，仅显示前 512 个配置文件" : `当前显示 ${visibleConfigCandidates.length} 个`}
              </span>
              <div style={{ display: "flex", gap: 8 }}>
                <Button type="button" onClick={() => setConfigDiscovery(null)}>取消</Button>
                <Button variant="primary"
                  type="button"
                  disabled={!configDiscoverySelection}
                  onClick={addDiscoveredWorkflowConfig}
                >
                  选择此文件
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
