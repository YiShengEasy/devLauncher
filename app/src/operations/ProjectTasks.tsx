import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { Button, Select } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderOpen, RefreshCw, Trash2, X } from "lucide-react";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { ProjectConfigsPanel } from "@/builtins/projecttasks/ProjectConfigsPanel";
import { RunHistoryPanel } from "@/builtins/projecttasks/RunHistoryPanel";
import { TaskList } from "@/builtins/projecttasks/TaskList";
import { cacheProjectTasksData, loadProjectTasksData, updateProjectTasksData, type ProjectProfile, type ProjectTasksData } from "@/builtins/projecttasks/storage";
import { taskDirectories, type TaskDiscovery } from "@/builtins/projecttasks/taskCatalog";
import type { WorkflowDefinition } from "@/types/actions";
import type { LaunchPlan } from "./launchPlans";
import type { OperationsProject } from "./model";
import { projectTaskDirectories } from "./projectTaskDirectories";
import "@/builtins/projecttasks/projecttasks.css";
import "./project-tasks.css";

interface Props {
  project?: OperationsProject;
  plan?: LaunchPlan;
  workflows: WorkflowDefinition[];
  preview: boolean;
  onMessage: (message: string) => void;
  onFiles: () => void;
  onModalChange?: (open: boolean) => void;
}

type Panel = "configs" | "history";
export function TaskPanel({ panel, root, projectId, targetRunId, onClose }: {
  panel: Panel; root: string; projectId?: string; targetRunId?: string; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [dirty, setDirty] = useState(false);
  const title = panel === "configs" ? tr("配置收藏", "Saved configs") : tr("工作流记录", "Workflow history");
  const close = () => {
    if (!dirty || window.confirm(tr("放弃未保存的配置修改？", "Discard unsaved changes?"))) onClose();
  };
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return createPortal(<dialog ref={dialog} aria-label={title} className="ops-task-panel"
    onCancel={event => { event.preventDefault(); close(); }}>
    <header><strong>{title}</strong><Button variant="ghost" onClick={close} aria-label={tr("关闭", "Close") + title}><X size={16}/></Button></header>
    {panel === "configs"
      ? <ProjectConfigsPanel initialRoot={root} onEditingChange={setDirty}/>
      : <RunHistoryPanel projectId={projectId} targetRunId={targetRunId} tauriRuntime/>}
  </dialog>, document.body);
}

export function ProjectTasks({ project: current, plan, workflows, preview, onMessage, onFiles, onModalChange }: Props) {
  const [archive, setArchive] = useState(false);
  const project = archive ? undefined : current;
  const [data, setData] = useState<ProjectTasksData>();
  const [paths, setPaths] = useState<string[]>([]);
  const [chosen, setChosen] = useState("");
  const [root, setRoot] = useState("");
  const [source, setSource] = useState<TaskDiscovery>();
  const [revision, setRevision] = useState(0);
  const [panel, setPanel] = useState<Panel>();
  const [taskDialog, setTaskDialog] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const { confirm, dialog } = useConfirmDialog();
  const modal = Boolean(panel || taskDialog || dialog);
  const profile = data?.projectProfiles.find(p => p.root === root || p.id === source?.projectId);
  const missing = profile?.status === "missing";

  useEffect(() => {
    if (!modal) return;
    onModalChange?.(true);
    return () => onModalChange?.(false);
  }, [modal, onModalChange]);

  // Full catalog refreshes on focus replace the workflow array. Only a change
  // in the active launch source should interrupt the task list or its terminal.
  const target = plan?.target;
  const workflow = target?.type === "workflow" ? workflows.find(w => w.id === target.workflowId) : undefined;
  const profileTarget = target?.type === "task" || workflow?.steps.some(step => step.enabled && step.action.type === "project_task");
  const directoryKey = JSON.stringify([project?.id, project?.localDirectory, plan,
    project?.services?.filter(s => s.launch?.planId === plan?.id), workflow?.updatedAt]);

  useEffect(() => {
    if (preview) return;
    let disposed = false;
    let resolved = false;
    setLoading(true);
    setError("");
    setSource(undefined);
    void (async () => {
      const stored = await loadProjectTasksData();
      if (disposed) return;
      const directories = project ? await projectTaskDirectories(project, plan, workflows) : taskDirectories(stored);
      if (disposed) return;
      if (!project && chosen && !directories.includes(chosen)) directories.unshift(chosen);
      const path = directories.includes(chosen) ? chosen : directories[0] ?? "";
      setData(stored);
      setPaths(directories);
      setRoot(path);
      resolved = true;
      if (!path || (!project && stored.projectProfiles.some(p => p.root === path && p.status === "missing"))) return;
      // Native discovery registers the canonical directory and its task profile.
      const result = await invoke<TaskDiscovery>("discover_project_tasks", { root: path });
      if (disposed) return;
      const updated = await loadProjectTasksData(false);
      if (disposed) return;
      setData(updated);
      setSource(result);
    })().catch(reason => {
      if (disposed) return;
      if (!resolved) {
        setPaths([]);
        setRoot("");
        setData(undefined);
      }
      setError(String(reason));
    }).finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; };
  }, [directoryKey, chosen, preview, revision]);

  const changeRoot = (path: string) => {
    setChosen(path);
    setRevision(value => value + 1);
  };

  const choose = async (relocate?: ProjectProfile) => {
    const path = await open({ directory: true, multiple: false, title: relocate ? tr("重新定位任务目录", "Locate task folder") : tr("选择任务目录", "Choose task folder") });
    if (typeof path !== "string") return;
    if (!relocate) { changeRoot(path); return; }
    const next = await invoke<ProjectProfile>("relocate_project_profile", { projectId: relocate.id, root: path });
    const stored = await loadProjectTasksData(false);
    // Favorites use canonical roots while task argument presets use profile IDs.
    const remap = <T extends { root: string }>(item: T) =>
      item.root === relocate.root ? { ...item, root: next.root } : item;
    await updateProjectTasksData({
      lastRoot: next.root, taskFavorites: stored.taskFavorites.map(remap),
      configFavorites: stored.configFavorites.map(remap),
    });
    changeRoot(next.root);
  };

  const remove = async () => {
    if (!profile || project || !await confirm({
      title: tr("移除任务档案", "Remove task profile"), confirmLabel: tr("移除档案", "Remove profile"),
      message: profile.root + "\n" + tr("此目录的任务收藏、配置收藏和参数记录也会移除。引用此档案的工作流将无法执行。磁盘文件会保留。",
        "This also removes saved tasks, configs and arguments for this folder. Workflows using this profile will stop working. Files on disk are kept."),
    })) return;
    await invoke("remove_project_profile", { projectId: profile.id });
    cacheProjectTasksData(await loadProjectTasksData(false));
    changeRoot("");
  };

  const save = async (patch: Partial<ProjectTasksData>) => {
    setBusy(true);
    try { setData(await updateProjectTasksData(patch)); }
    catch (reason) { setError(tr("保存任务记录失败：", "Could not save task: ") + String(reason)); }
    finally { setBusy(false); }
  };

  if (preview) return <section className="ops-tasks"><p>{tr("桌面应用会从项目目录读取任务。", "Open the desktop app to read tasks.")}</p></section>;
  return <section className="ops-tasks" aria-label={tr("项目任务", "Project tasks")}>
    <div className="ops-task-toolbar">
      {current && <Button disabled={loading || busy} aria-pressed={archive}
        onClick={() => { setArchive(!archive); changeRoot(""); }}>
        {archive ? tr("返回当前项目", "Back to project") : tr("本机任务档案", "Local task profiles")}
      </Button>}
      {paths.length === 1 && <span className="ops-task-root" title={root}><FolderOpen size={14} aria-hidden/><span><bdi dir="ltr">{root}</bdi></span></span>}
      {paths.length > 1 && <Select value={root} disabled={loading || busy} title={root} aria-label={tr("项目任务目录", "Task folder")}
        onValueChange={changeRoot}>
        {paths.map(path => <option key={path} value={path}>{path}</option>)}
      </Select>}
      {!project && <Button disabled={busy || loading} onClick={() => void choose().catch(e => setError(nativeMessage(e)))}>
        <FolderOpen size={14}/>{tr("选择目录", "Choose folder")}
      </Button>}
      <Button aria-label={tr("重新扫描任务", "Rescan tasks")} title={tr("重新扫描任务", "Rescan tasks")} disabled={busy || loading} onClick={() => setRevision(value => value + 1)}>
        <RefreshCw size={14}/>
      </Button>
      {!project && profile && <Button variant="danger" aria-label={tr("移除任务档案", "Remove task profile")} title={tr("移除任务档案", "Remove task profile")} disabled={busy || loading}
        onClick={() => void remove().catch(e => setError(nativeMessage(e)))}><Trash2 size={14}/></Button>}
      <Button disabled={busy || loading || (!!project && !root)} onClick={() => setPanel("configs")}>{tr("配置收藏", "Saved configs")}</Button>
      {!project && <Button onClick={() => setPanel("history")}>{tr("工作流记录", "Workflow history")}</Button>}
    </div>
    {archive && current && <p>{tr("正在浏览本机任务档案，命令在所选目录执行。", "Commands run in the selected folder.")}</p>}
    {error && <div role="alert" className="ops-error">{error}</div>}
    {loading ? <p role="status">{tr("正在读取项目任务…", "Loading tasks…")}</p> :
      !root ? <div className="ops-workspace-empty">
        {project && profileTarget ? <span>{tr("当前方案引用的任务档案不可用，请在本机任务档案中重新定位目录。", "Task profile unavailable. Locate its folder again.")}</span>
          : project ? <><span>{tr("未定位到当前方案的任务目录。", "Task folder missing.")}</span><Button onClick={onFiles}>{tr("配置项目目录", "Set project folder")}</Button></>
          : <span>{tr("选择项目目录，扫描 Runme 和 package.json 中的任务。", "Select a folder to scan Runme and package.json tasks.")}</span>}
      </div> : missing && !project ? <div className="ops-workspace-empty">
        <span>{tr("任务目录已移动", "Task folder moved")}</span><Button onClick={() => void choose(profile).catch(e => setError(nativeMessage(e)))}>{tr("重新定位", "Locate")}</Button>
      </div> : source && data && <TaskList key={source.root} source={source} data={data}
        save={save} busy={busy} onBusy={setBusy} workflows={workflows} onMessage={onMessage} onModalChange={setTaskDialog}/>}
    {panel && <TaskPanel panel={panel} root={source?.root ?? root} projectId={source?.projectId ?? profile?.id}
      onClose={() => { setPanel(undefined); if (!project && panel === "configs") setRevision(value => value + 1); }}/>}
    {dialog && createPortal(dialog, document.body)}
  </section>;
}
