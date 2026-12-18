import { Button, Input } from "@/components/ui/controls";
import { DependencyHelp } from "@/components/DependencyHelp";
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
      title: "确认执行 " + task.name,
      message: source.root + "\n" + task.command + (args ? " " + args : ""),
      confirmLabel: "执行任务",
    })) return;
    onBusy(true);
    setError("");
    const session = terminal.current;
    try {
      const command = await taskCommand(source, task, args);
      if (!session || session !== terminal.current) return;
      if (copy) {
        await invoke("set_clipboard_text", { text: command, suppressHistory: true });
        onMessage("已复制命令");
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
      onMessage("任务已保存到“" + result.workflowName + "”");
    } catch (reason) { setError(String(reason)); }
    finally { onBusy(false); }
  };

  return <>
    {source.warnings.length > 0 && <details className="ops-task-warning">
      <summary>扫描提示 · {source.warnings.length}</summary>
      {source.warnings.map(warning => <p key={warning}>{warning}</p>)}
      {source.runmeAvailable === false && source.tasks.some(task => task.provider === "runme") && <DependencyHelp id="runme" />}
    </details>}
    {source.tasks.length ? <div className="ops-task-filter">
      <Input type="search" aria-label="筛选任务" placeholder="搜索任务、文件或命令" value={query} onChange={e => setQuery(e.target.value)}/>
      <span>{rows.length} 项任务</span>
    </div> : <div className="ops-workspace-empty">
      <p>扫描了 {source.scannedFiles} 个来源，未找到 Runme 或 package.json 任务。</p>
      <Button onClick={() => void invoke("set_clipboard_text", {
        text: buildRunmeRefactorPrompt({ ...source, taskCount: 0 }), suppressHistory: true,
      }).then(() => onMessage("已复制任务整理提示词")).catch(reason => setError(String(reason)))}>
        复制任务整理提示词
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
            <Button variant="ghost" density="compact" className="ops-task-star" aria-label={(favorite ? "取消收藏 " : "收藏 ") + task.name}
              aria-pressed={favorite} disabled={busy}
              onClick={() => void save({ taskFavorites: toggleTaskFavorite(data.taskFavorites, ref) })}>
              <Star size={15} fill={favorite ? "currentColor" : "none"}/>
            </Button>
            <Button variant="plain" className="ops-task-info" aria-expanded={active} title={task.file + " · 参数与工作流"}
              onClick={() => setExpanded(active ? "" : task.id)}>
              <span><strong>{task.name}</strong> <small>{task.file}:{task.line}</small>
                {task.risk !== "safe" && <em>{task.risk === "dangerous" ? "高风险" : "需复核"}</em>}
              </span>
              <code>{task.command}{args && " " + args}</code>
              <ChevronDown size={14}/>
            </Button>
            <Button variant="ghost" density="compact" disabled={busy || !task.runnable} title="复制命令" aria-label={"复制命令 " + task.name}
              onClick={() => void execute(task, true)}><Copy size={14}/></Button>
            <Button density="compact" disabled={busy || !task.runnable} variant="primary" aria-label={"执行任务 " + task.name}
              onClick={() => void execute(task, false)}><Play size={13}/>{task.runnable ? "执行" : "不可执行"}</Button>
          </div>
          {active && <div className="ops-task-options">
            <Input value={args} spellCheck={false} placeholder="执行参数，含空格的值用引号包裹"
              aria-label={"执行参数 " + task.name} disabled={busy} onChange={e => setArgs(e.target.value)}/>
            <Button disabled={busy || !task.runnable || !!args.trim()} title={args.trim() ? "工作流引用不支持额外参数" : undefined}
              onClick={() => { setImporting(task); setError(""); }}>保存为工作流</Button>
            {presets.length > 0 && <div className="ops-task-presets">{presets.map(preset => <span key={preset.value}>
              <Button density="compact" disabled={busy} onClick={() => setArgs(preset.value)}>{preset.value}</Button>
              <Button variant="danger" density="compact" disabled={busy} aria-label={"删除参数 " + preset.value}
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
