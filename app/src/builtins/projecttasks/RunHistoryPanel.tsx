import { t as trUi } from "../../i18n";
import { Button, Select } from "@/components/ui/controls";
import { useEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  cancelWorkflowRun,
  clearWorkflowRunHistory,
  listWorkflowRuns,
} from "@/api/workflow";
import type { WorkflowRun } from "@/types/actions";

interface RunHistoryPanelProps {
  projectId?: string;
  targetRunId?: string;
  tauriRuntime: boolean;
}

const ACTIVE_STATUSES = new Set<WorkflowRun["status"]>(["pending", "running", "waiting"]);

function statusLabel(status: WorkflowRun["status"]): string {
  switch (status) {
    case "pending": return trUi("准备中", "Preparing");
    case "running": return trUi("执行中", "Running");
    case "waiting": return trUi("等待中", "Waiting");
    case "succeeded": return trUi("已完成", "Done");
    case "failed": return trUi("失败", "Failed");
    case "cancelled": return trUi("已取消", "Canceled");
    case "interrupted": return trUi("已中断", "Interrupted");
  }
}

function stepStatusLabel(status: WorkflowRun["steps"][number]["status"]): string {
  switch (status) {
    case "pending": return trUi("待执行", "Pending");
    case "running": return trUi("执行中", "Running");
    case "waiting": return trUi("等待中", "Waiting");
    case "succeeded": return trUi("已完成", "Done");
    case "failed": return trUi("失败", "Failed");
    case "skipped": return trUi("已跳过", "Skipped");
    case "cancelled": return trUi("已取消", "Canceled");
  }
}

function formatTime(timestamp?: number): string {
  if (!timestamp) return "—";
  return new Intl.DateTimeFormat(trUi("zh-CN", "en-US"), {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(timestamp);
}

function durationLabel(run: WorkflowRun): string {
  const end = run.finishedAt ?? (ACTIVE_STATUSES.has(run.status) ? Date.now() : run.startedAt);
  const seconds = Math.max(0, Math.round((end - run.startedAt) / 1000));
  if (seconds < 60) return trUi(`${seconds} 秒`, `${seconds}s`);
  const minutes = Math.floor(seconds / 60);
  return trUi(`${minutes} 分 ${seconds % 60} 秒`, `${minutes}m ${seconds % 60}s`);
}

export function RunHistoryPanel({ projectId, targetRunId, tauriRuntime }: RunHistoryPanelProps) {
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [scope, setScope] = useState<"current" | "all">(projectId ? "current" : "all");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "succeeded" | "failed">("all");
  const [triggerFilter, setTriggerFilter] = useState<"all" | WorkflowRun["trigger"]>("all");
  const [selectedId, setSelectedId] = useState<string | null>(targetRunId ?? null);
  const [error, setError] = useState("");

  const refresh = async () => {
    if (!tauriRuntime) return;
    try {
      const next = await listWorkflowRuns();
      setRuns(next);
      setSelectedId((current) => (
        current && (current === targetRunId || next.some((run) => run.id === current))
          ? current
          : next.at(-1)?.id ?? null
      ));
      setError(targetRunId && !next.some(run => run.id === targetRunId) ? trUi("所选运行记录已不可用", "Run unavailable") : "");
    } catch (reason) {
      setError(String(reason));
    }
  };

  useEffect(() => {
    void refresh();
    if (!tauriRuntime) return undefined;
    const statusSubscription = listen<WorkflowRun>("workflow-run-status", ({ payload }) => {
      setRuns((current) => [
        ...current.filter((run) => run.id !== payload.id),
        payload,
      ].sort((left, right) => left.startedAt - right.startedAt));
      setSelectedId((current) => current ?? payload.id);
    }).catch((reason) => { setError(String(reason)); });
    const historySubscription = listen<string>("workflow-run-history-error", ({ payload }) => setError(payload))
      .catch(() => undefined);
    return () => {
      void statusSubscription.then(stop => stop?.());
      void historySubscription.then(stop => stop?.());
    };
  }, [tauriRuntime]);

  useEffect(() => {
    if (!projectId && scope === "current") setScope("all");
  }, [projectId, scope]);

  const visibleRuns = useMemo(() => {
    const scoped = scope === "current" && projectId
      ? runs.filter((run) => run.projectId === projectId)
      : runs;
    const triggered = triggerFilter === "all"
      ? scoped
      : scoped.filter((run) => run.trigger === triggerFilter);
    if (statusFilter === "active") return triggered.filter((run) => ACTIVE_STATUSES.has(run.status));
    if (statusFilter === "failed") {
      return triggered.filter((run) => run.status === "failed" || run.status === "interrupted");
    }
    if (statusFilter === "succeeded") return triggered.filter((run) => run.status === "succeeded");
    return triggered;
  }, [projectId, runs, scope, statusFilter, triggerFilter]);
  const selected = visibleRuns.find((run) => run.id === selectedId)
    ?? (targetRunId && selectedId === targetRunId ? undefined : visibleRuns.at(-1));

  const clearHistory = async () => {
    if (!tauriRuntime || scope !== "all" || !window.confirm(trUi("清除所有项目已结束的工作流记录？正在执行的任务会保留。", "Clear completed workflows for all projects? Running tasks will be kept."))) return;
    try {
      await clearWorkflowRunHistory();
      await refresh();
    } catch (reason) {
      setError(String(reason));
    }
  };

  const copySummary = async (run: WorkflowRun) => {
    const summary = [
      trUi(`工作流：${run.workflowName}`, `Workflow: ${run.workflowName}`),
      ...(run.operationsLaunch ? [trUi(`启动环境：${run.operationsLaunch.name}`, `Environment: ${run.operationsLaunch.name}`)] : []),
      trUi(`状态：${statusLabel(run.status)}`, `Status: ${statusLabel(run.status)}`),
      trUi(`启动：${formatTime(run.startedAt)}`, `Started: ${formatTime(run.startedAt)}`),
      trUi(`耗时：${durationLabel(run)}`, `Duration: ${durationLabel(run)}`),
      ...run.steps.map((step, index) => `${index + 1}. [${stepStatusLabel(step.status)}] ${step.name}`),
    ].join("\n");
    if (tauriRuntime) {
      await import("@tauri-apps/api/core").then(({ invoke }) => (
        invoke("set_clipboard_text", { text: summary, suppressHistory: true })
      ));
    } else {
      await navigator.clipboard.writeText(summary);
    }
  };

  return (
    <div className="projectruns-layout">
      <aside className="projectruns-list">
        <div className="projectruns-toolbar">
          <div className="projectruns-scope" role="tablist" aria-label={trUi("运行记录范围", "History scope")}>
            <Button variant="ghost" density="compact" type="button" data-active={scope === "current"} disabled={!projectId} onClick={() => setScope("current")}>{trUi("当前项目", "Current project")}</Button>
            <Button variant="ghost" density="compact" type="button" data-active={scope === "all"} onClick={() => setScope("all")}>{trUi("全部", "All")}</Button>
          </div>
          <Select density="compact" className="projectruns-filter" value={statusFilter} onValueChange={value => setStatusFilter(value as typeof statusFilter)} aria-label={trUi("运行状态", "Status")}>
            <option value="all">{trUi("全部状态", "All statuses")}</option>
            <option value="active">{trUi("进行中", "Running")}</option>
            <option value="succeeded">{trUi("已完成", "Done")}</option>
            <option value="failed">{trUi("失败/中断", "Failed/stopped")}</option>
          </Select>
          <Select density="compact" className="projectruns-filter" value={triggerFilter} onValueChange={value => setTriggerFilter(value as typeof triggerFilter)} aria-label={trUi("启动方式", "Trigger")}>
            <option value="all">{trUi("全部启动", "All triggers")}</option>
            <option value="manual">{trUi("手动", "Manual")}</option>
            <option value="step">{trUi("单步", "Step")}</option>
            <option value="schedule">{trUi("定时", "Scheduled")}</option>
          </Select>
          {scope === "all" && <Button variant="danger" density="compact" type="button" onClick={() => void clearHistory()} disabled={!tauriRuntime || runs.length === 0}>{trUi("清除全部", "Clear all")}</Button>}
        </div>
        <div className="projecttasks-scroll projectruns-scroll">
          {[...visibleRuns].reverse().map((run) => (
            <Button variant="plain"
              type="button"
              className="projectruns-row"
              data-active={selected?.id === run.id}
              data-status={run.status}
              key={run.id}
              onClick={() => setSelectedId(run.id)}
            >
              <span className="projectruns-status-dot" />
              <span className="projectruns-row-copy">
                <strong>{run.workflowName}{run.operationsLaunch && ` · ${run.operationsLaunch.name}`}</strong>
                <small>{formatTime(run.startedAt)} · {durationLabel(run)}</small>
              </span>
              <span className="projectruns-status">{statusLabel(run.status)}</span>
            </Button>
          ))}
          {visibleRuns.length === 0 && (
            <div className="projectruns-empty">{trUi("暂无运行记录。通过“保存为工作流”执行项目任务后，记录会显示在这里。", "No runs yet. Save a task as a workflow and run it to see history.")}</div>
          )}
        </div>
      </aside>
      <main className="projectruns-detail">
        {selected ? (
          <>
            <header>
              <div>
                <h2>{selected.workflowName}</h2>
                {selected.operationsLaunch && <span>{trUi("启动环境 ·", "Environment ·")} {selected.operationsLaunch.name}</span>}
                <p>{formatTime(selected.startedAt)} · {durationLabel(selected)}</p>
              </div>
              <div className="projectruns-actions">
                <Button type="button" onClick={() => void copySummary(selected)}>{trUi("复制摘要", "Copy summary")}</Button>
                {ACTIVE_STATUSES.has(selected.status) && (
                  <Button variant="danger" type="button" onClick={() => void cancelWorkflowRun(selected.id)}>{trUi("取消运行", "Cancel run")}</Button>
                )}
              </div>
            </header>
            <div className="projectruns-summary">
              <span data-status={selected.status}>{statusLabel(selected.status)}</span>
              <span>{selected.trigger === "schedule" ? trUi("定时启动", "Scheduled") : selected.trigger === "step" ? trUi("单步执行", "Step by step") : trUi("手动启动", "Manual")}</span>
              <span>{selected.steps.length} {trUi("个步骤", " steps")}</span>
            </div>
            <section className="projectruns-steps">
              {selected.steps.map((step, index) => (
                <div className="projectruns-step" data-status={step.status} key={step.stepId}>
                  <span>{String(index + 1).padStart(2, "0")}</span>
                  <div>
                    <strong>{step.name}</strong>
                    <small>{step.message ?? stepStatusLabel(step.status)}</small>
                  </div>
                </div>
              ))}
            </section>
            <p className="projectruns-privacy">{trUi("历史记录只保留状态和耗时；命令输出、终端会话与项目绝对路径不会写入历史文件。", "Only status and duration are saved. Output, sessions and absolute paths stay out of history.")}</p>
          </>
        ) : (
          <div className="projectruns-detail-empty">{trUi("选择一条运行记录查看步骤状态。", "Select a run to inspect steps.")}</div>
        )}
        {error && <div className="projectruns-error">{error}</div>}
      </main>
    </div>
  );
}
