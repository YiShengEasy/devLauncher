import { t as trUi } from "../../i18n";
import { Button, Input } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { ChevronDown, Copy, Play, Star, X } from "lucide-react";
import { loadConfig, saveConfig } from "@/api/config";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import type { WorkflowDefinition } from "@/types/actions";
import { ProjectTerminal, type ProjectTerminalHandle } from "./ProjectTerminal";
import { buildRunmeRefactorPrompt } from "./prompt";
import { toggleTaskFavorite } from "./favorites";
import { taskCommand, taskRows, type ProjectTask, type TaskDiscovery } from "./taskCatalog";
import type { ProjectTasksData } from "./storage";
import { taskArgumentPresetsFor, rememberTaskArgumentPreset, removeTaskArgumentPreset } from "./taskArguments";
import { WorkflowImportDialog } from "./WorkflowImportDialog";
import { importTaskIntoWorkflow, listUserCreatedWorkflows, type WorkflowImportTarget } from "./workflowImport";

interface Props {
  source: TaskDiscovery;
  data: ProjectTasksData;
  save: (patch: Partial<ProjectTasksData>) => Promise<void>;
  busy: boolean;
  onBusy: (value: boolean) => void;
  workflows: WorkflowDefinition[];
  onMessage: (message: string) => void;
  onModalChange: (open: boolean) => void;
}

export function TaskList({ source, data, save, workflows, busy, onBusy, onMessage, onModalChange }: Props) {
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState("");
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [importing, setImporting] = useState<ProjectTask>();
  const terminal = useRef<ProjectTerminalHandle>(null);
  const output = useRef<HTMLDivElement>(null);
  const { confirm, dialog } = useConfirmDialog();
  const rows = taskRows(source, data.taskFavorites, query);
  const modal = Boolean(importing || dialog);

  useEffect(() => {
    if (!modal) return;
    onModalChange(true);
    return () => onModalChange(false);
  }, [modal, onModalChange]);

  const execute = async (task: ProjectTask, copy: boolean) => {
    if (busy) return;
    const args = inputs[task.id] ?? "";
    if (!copy && task.risk !== "safe" && !await confirm({
      title: trUi("确认执行 ", "Confirm run ") + task.name,
      message: source.root + "\n" + task.command + (args ? " " + args : ""),
      confirmLabel: trUi("执行任务", "Run task"),
    })) return;
    onBusy(true);
    setError("");
    const session = terminal.current;
    try {
      const command = await taskCommand(source, task, args);
      if (!session || session !== terminal.current) return;
      if (copy) {
        await invoke("set_clipboard_text", { text: command, suppressHistory: true });
        onMessage(trUi("已复制命令", "Command copied"));
      } else {
        await session.run(command, task.name);
        output.current?.scrollIntoView({ block: "nearest" });
        if (args.trim()) {
          const target = { projectId: source.projectId, provider: task.provider, sourceKey: task.sourceKey };
          await save({ taskArgumentPresets: rememberTaskArgumentPreset(data.taskArgumentPresets, target, args) });
        }
      }
    } catch (reason) { setError(String(reason)); }
    finally { onBusy(false); }
  };

  const importTask = async (target: WorkflowImportTarget) => {
    if (!importing || busy) return;
    onBusy(true);
    setError("");
    try {
      const task = importing;
      const config = await loadConfig();
      const result = importTaskIntoWorkflow(config, {
        type: "project_task", name: task.providerLabel + " · " + task.name,
        projectId: source.projectId, provider: task.provider, sourceKey: task.sourceKey,
        file: task.file, taskName: task.name,
      }, { projectName: source.projectName, file: task.file, line: task.line }, target);
      await saveConfig(config, result.config);
      setImporting(undefined);
      void emit("projecttasks-workflow-saved", { workflowId: result.workflowId }).catch(() => {});
      onMessage(trUi("任务已保存到“", "Task saved to “") + result.workflowName + "”");
    } catch (reason) { setError(String(reason)); }
    finally { onBusy(false); }
  };

  return <>
    {source.warnings.length > 0 && <details className="ops-task-warning">
      <summary>{trUi("扫描提示 ·", "Scan ·")} {source.warnings.length}</summary>
      {source.warnings.map(warning => <p key={warning}>{warning}</p>)}
    </details>}
    {source.tasks.length ? <div className="ops-task-filter">
      <Input type="search" aria-label={trUi("筛选任务", "Filter tasks")} placeholder={trUi("搜索任务、文件或命令", "Search tasks, files or commands")} value={query} onChange={e => setQuery(e.target.value)}/>
      <span>{rows.length} {trUi("项任务", " tasks")}</span>
    </div> : <div className="ops-workspace-empty">
      <p>{trUi("扫描了", "Scanned ")} {source.scannedFiles} {trUi("个来源，未找到 Runme 或 package.json 任务。", " sources. No Runme or package.json tasks found.")}</p>
      <Button onClick={() => void invoke("set_clipboard_text", {
        text: buildRunmeRefactorPrompt({ ...source, taskCount: 0 }), suppressHistory: true,
      }).then(() => onMessage(trUi("已复制任务整理提示词", "Prompt copied"))).catch(reason => setError(String(reason)))}>
        {trUi("复制任务整理提示词", "Copy task prompt")}
      </Button>
    </div>}
    {error && !importing && <div role="alert" className="ops-error">{error}</div>}
    <div className="ops-task-rows">
      {rows.map(({ task, ref, favorite }) => {
        const args = inputs[task.id] ?? "";
        const active = expanded === task.id;
        const target = { projectId: source.projectId, provider: task.provider, sourceKey: task.sourceKey };
        const presets = active ? taskArgumentPresetsFor(data.taskArgumentPresets, target) : [];
        const setArgs = (value: string) => setInputs(previous => ({ ...previous, [task.id]: value }));
        return <div className="ops-task" key={task.id}>
          <div className="ops-task-line">
            <Button variant="ghost" density="compact" className="ops-task-star" aria-label={(favorite ? trUi("取消收藏 ", "Unfavorite ") : trUi("收藏 ", "Favorite ")) + task.name}
              aria-pressed={favorite} disabled={busy}
              onClick={() => void save({ taskFavorites: toggleTaskFavorite(data.taskFavorites, ref) })}>
              <Star size={15} fill={favorite ? "currentColor" : "none"}/>
            </Button>
            <Button variant="plain" className="ops-task-info" aria-expanded={active} title={task.file + trUi(" · 参数与工作流", " · Arguments and workflows")}
              onClick={() => setExpanded(active ? "" : task.id)}>
              <span><strong>{task.name}</strong> <small>{task.file}:{task.line}</small>
                {task.risk !== "safe" && <em>{task.risk === "dangerous" ? trUi("高风险", "High risk") : trUi("需复核", "Review")}</em>}
              </span>
              <code>{task.command}{args && " " + args}</code>
              <ChevronDown size={14}/>
            </Button>
            <Button variant="ghost" density="compact" disabled={busy || !task.runnable} title={trUi("复制命令", "Copy command")} aria-label={trUi("复制命令 ", "Copy command ") + task.name}
              onClick={() => void execute(task, true)}><Copy size={14}/></Button>
            <Button density="compact" disabled={busy || !task.runnable} variant="primary" aria-label={trUi("执行任务 ", "Run task ") + task.name}
              onClick={() => void execute(task, false)}><Play size={13}/>{task.runnable ? trUi("执行", "Run") : trUi("不可执行", "Unavailable")}</Button>
          </div>
          {active && <div className="ops-task-options">
            <Input value={args} spellCheck={false} placeholder={trUi("执行参数，含空格的值用引号包裹", "Arguments, quote values with spaces")}
              aria-label={trUi("执行参数 ", "Arguments ") + task.name} disabled={busy} onChange={e => setArgs(e.target.value)}/>
            <Button disabled={busy || !task.runnable || !!args.trim()} title={args.trim() ? trUi("工作流引用不支持额外参数", "Workflow references cannot take extra arguments") : undefined}
              onClick={() => { setImporting(task); setError(""); }}>{trUi("保存为工作流", "Save as workflow")}</Button>
            {presets.length > 0 && <div className="ops-task-presets">{presets.map(preset => <span key={preset.value}>
              <Button density="compact" disabled={busy} onClick={() => setArgs(preset.value)}>{preset.value}</Button>
              <Button variant="danger" density="compact" disabled={busy} aria-label={trUi("删除参数 ", "Delete arguments ") + preset.value}
                onClick={() => void save({ taskArgumentPresets: removeTaskArgumentPreset(data.taskArgumentPresets, target, preset.value) })}>
                <X size={12}/>
              </Button>
            </span>)}</div>}
          </div>}
        </div>;
      })}
    </div>
    <div ref={output}><ProjectTerminal ref={terminal} cwd={source.root} taskMode/></div>
    {dialog && createPortal(dialog, document.body)}
    {importing && createPortal(<WorkflowImportDialog taskName={importing.name}
      workflows={listUserCreatedWorkflows(workflows)} busy={busy} error={error}
      onConfirm={target => void importTask(target)}
      onClose={() => { if (!busy) { setImporting(undefined); setError(""); } }}/>, document.body)}
  </>;
}
