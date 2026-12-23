import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { Button, Select, isSelectPopupTarget } from "@/components/ui/controls";
import { lazy, Suspense, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Box, Network, RefreshCw, X } from "lucide-react";
import { confirmWorkflowStep } from "@/api/workflow";
import { canStop, type OperationsProject } from "./model";
import { canLaunch, nextLaunchPlan } from "./launchPlans";
import { LocalLaunchImport } from "./LocalLaunchImport";
import type { LocalConfigFile } from "./localLaunch";
import { ProjectWorkbench } from "./ProjectWorkbench";
import { ProjectList } from "./ProjectList";
import { ProjectEditor, checkUrl } from "./ProjectEditor";
import { ProjectFiles } from "./ProjectFiles";
import { OperationsTools, type Tool } from "./OperationsTools";
import { useProjectRuntime } from "./useProjectRuntime";
import "./operations.css";
import "./service-health.css";
const TaskPanel = lazy(() => import("./ProjectTasks").then(m => ({ default: m.TaskPanel })));
const ProjectWorkflowEditor = lazy(() => import("./ProjectWorkflowEditor").then(m => ({ default: m.ProjectWorkflowEditor })));

const preview = new URLSearchParams(location.search).get("preview") === "operations";
interface Navigation { projectId?: string; runId?: string; planId?: string; section?: "tasks" | "workflows" | "mysql" | "postgres" | "files"; prefill?: string; serial: number }
type Panel = { type: "import" }
  | { type: "history"; runId: string }
  | { type: "files"; file?: LocalConfigFile }
  | { type: "tool"; tool: Tool; port?: number; initialSql?: string }
  | { type: "workflow"; workflowId?: string; adding?: boolean; saved?: string; environment?: OperationsProject["environment"] }
  | { type: "editor"; directory?: string; workflowId?: string; project?: OperationsProject; environment?: OperationsProject["environment"]; checks?: boolean };

export function OperationsApp() {
  const [panel, setPanel] = useState<Panel>();
  const [view, setView] = useState<"services" | "tasks">(
    new URLSearchParams(location.search).get("view") === "projecttasks" ? "tasks" : "services");
  const [taskModal, setTaskModal] = useState(false);
  const blocked = !!panel || taskModal;
  const [navigation, setNavigation] = useState<Navigation>();
  const [target, setTarget] = useState<Navigation>();
  const [selected, setSelected] = useState("");
  const [listVersion, setListVersion] = useState(0);
  const { desktop, workflows, statuses, loading, stale, lastChecked, busy, error, notice, setError, setNotice,
    refresh, reloadCatalog, persist, execute } = useProjectRuntime(preview, blocked);
  const close = () => setPanel(undefined);

  useEffect(() => {
    if (preview || blocked) return;
    const key = (event: KeyboardEvent) => {
      if (isSelectPopupTarget(event.target)) return;
      if (event.key === "Escape" && !event.defaultPrevented) void getCurrentWindow().hide().catch(e => setError(nativeMessage(e)));
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [blocked, setError]);

  useEffect(() => {
    if (preview) return;
    let disposed = false;
    let serial = 0;
    let queue = Promise.resolve();
    const take = () => {
      queue = queue.then(async () => {
        if (disposed) return;
        const request = await invoke<Omit<Navigation, "serial"> | null>("take_operations_navigation");
        if (!disposed && request) setNavigation({ ...request, serial: ++serial });
      }).catch(reason => { if (!disposed) setError(String(reason)); });
    };
    const subscription = listen("operations-navigate", take, { target: "operations" });
    void subscription.then(take).catch(reason => { if (!disposed) setError(String(reason)); });
    return () => { disposed = true; void subscription.then(stop => stop()).catch(() => {}); };
  }, [setError]);

  useEffect(() => {
    if (!navigation || blocked) return;
    if (navigation.section === "mysql" || navigation.section === "postgres") {
      setPanel({ type: "tool", tool: navigation.section, initialSql: navigation.prefill });
      setNavigation(undefined);
      return;
    }
    if (navigation.section === "tasks" && navigation.runId && !navigation.projectId) {
      setPanel({ type: "history", runId: navigation.runId });
      setNavigation(undefined);
      return;
    }
    let disposed = false;
    void reloadCatalog().then(next => {
      if (disposed) return;
      const destination = next.projects.find(item => item.id === navigation.projectId);
      if (navigation.projectId && !destination) throw new Error(tr("所选项目已移除，请重新搜索", "Project removed. Search again."));
      if (navigation.planId && (!destination || !nextLaunchPlan(destination, navigation.planId))) {
        throw new Error(tr("所选方案已移除，请重新搜索", "Plan removed. Search again."));
      }
      if (navigation.projectId) setSelected(navigation.projectId);
      if (navigation.section === "workflows") setPanel({ type: "workflow" });
      if (navigation.section === "files" && destination) setPanel({ type: "files" });
      if (navigation.prefill && !destination) setPanel({ type: "editor", directory: navigation.prefill });
      setView(navigation.section === "tasks" ? "tasks" : "services");
      setTarget(navigation.prefill ? undefined : navigation);
      setListVersion(n => n + 1);
      setError("");
      setNotice("");
      void refresh();
    }).catch(reason => { if (!disposed) setError(String(reason)); })
      .finally(() => { if (!disposed) setNavigation(undefined); });
    return () => { disposed = true; };
  }, [navigation, blocked, reloadCatalog, refresh, setError, setNotice]);

  // Only the initial load chooses a project automatically. Changes to filters,
  // favorites or live status never redirect the currently displayed controls.
  useEffect(() => {
    if (!selected && !navigation && desktop.projects.length)
      setSelected((desktop.projects.find(p => p.favorite) ?? desktop.projects[0]).id);
  }, [desktop.projects, selected, navigation]);

  const project = desktop.projects.find(p => p.id === selected);
  const status = statuses.find(s => s.projectId === selected);
  const plan = project && nextLaunchPlan(project, status?.nextPlanId);
  const requested = target?.projectId === selected ? target.planId : undefined;
  const dismissPlan = () => setTarget(current => current && { ...current, planId: undefined });
  useEffect(() => {
    if (requested && status?.nextPlanId === requested) dismissPlan();
  }, [requested, status?.nextPlanId]);
  const run = status?.run;
  const workflow = workflows.find(w => w.id === run?.workflowId);
  const manualStep = run?.steps.find(s => s.status === "waiting" &&
    workflow?.steps.find(definition => definition.id === s.stepId)?.completion.type === "manual");
  const unavailable = Boolean(loading || stale || navigation || !status);
  const saveProject = async (p: OperationsProject, planId?: string) => {
    const exists = desktop.projects.some(item => item.id === p.id);
    const projects = exists ? desktop.projects.map(item => item.id === p.id ? p : item) : [...desktop.projects, p];
    const next = await persist({ ...desktop, projects });
    setView("services");
    setSelected(p.id);
    setTarget(undefined);
    setListVersion(n => n + 1);
    if (exists && planId) await execute(p.id, { type: "select_plan", planId }, next.revision);
    else await refresh();
    setNotice(p.name + (planId ? tr(" · 已保存启动方案，尚未执行", " · Plan saved but not started") : tr(" · 已保存", " · Saved")));
    close();
  };
  const removeProject = async (p: OperationsProject) => {
    await persist({ ...desktop, projects: desktop.projects.filter(item => item.id !== p.id) });
    setTarget(undefined);
    setSelected("");
    close();
    void refresh();
  };
  const visit = (url: string) => {
    try {
      checkUrl(url);
      if (preview) setNotice(tr("预览访问地址 · ", "Preview URL · ") + url);
      else void openUrl(url).catch(e => setError(nativeMessage(e)));
    } catch (e) { setError(nativeMessage(e)); }
  };
  const control = (action: "stop" | "restart") => {
    const activeRunId = status?.activeRunId ?? run?.id;
    if (!unavailable && activeRunId) void execute(selected, { type: action, activeRunId });
  };

  return <main className="ops-app theme-window-surface">
    <header className="ops-title" data-tauri-drag-region>
      <div className="ops-traffic">{([tr("关闭", "Close"), tr("最小化", "Minimize"), tr("缩放", "Zoom")] as const).map((label, i) =>
        <Button variant="plain" key={label} aria-label={label} title={label} disabled={preview} onClick={() => {
          const w = getCurrentWindow();
          void (i === 0 ? w.hide() : i === 1 ? w.minimize() : w.toggleMaximize()).catch(e => setError(nativeMessage(e)));
        }}/>)}</div>
      <div className="ops-brand"><strong>{tr("项目工作台", "Workspace")}</strong></div>
      {!blocked && <nav aria-label={tr("本机与远程", "Local & remote")}>
        <Button variant="ghost" onClick={() => setPanel({ type: "tool", tool: "ports" })}><Network size={14}/>{tr("端口", "Port")}</Button>
        <Button variant="ghost" onClick={() => setPanel({ type: "tool", tool: "containers" })}><Box size={14}/>{tr("容器", "Containers")}</Button>
        <Select aria-label={tr("连接工具", "Connection tools")} value="" onValueChange={value => setPanel({ type: "tool", tool: value as Tool })}>
          <option value="" disabled>{tr("连接", "Connect")}</option>
          <option value="ssh">SSH</option>
          <option value="sftp">SFTP</option>
          <option value="mysql">MySQL</option>
          <option value="postgres">PostgreSQL</option>
          <option value="rabbit">RabbitMQ</option>
        </Select>
        <Button variant="ghost" aria-label={tr("刷新项目状态", "Refresh status")} title={tr("刷新项目状态", "Refresh status")} onClick={() => void refresh(true)}><RefreshCw size={15}/></Button>
      </nav>}
    </header>
    {navigation && blocked && <div className="ops-message" role="status">{tr("请先完成当前操作，关闭面板后将打开所选内容。", "Finish the current action. Your selection will open when the panel closes.")}</div>}
    {stale && <div className="ops-message ops-error" role="alert">{tr("状态检查失败，当前数据可能已过期。", "Status check failed. Data may be stale.")}{stale}
      <Button density="compact" onClick={() => void refresh(true)}>{tr("重新检查", "Check again")}</Button></div>}
    {error && <div className="ops-message ops-error" role="alert">{error}<Button variant="ghost" density="compact" aria-label={tr("关闭错误", "Dismiss error")} onClick={() => setError("")}><X size={16}/></Button></div>}
    {notice && <div className="ops-message" role="status">{notice}<Button variant="ghost" density="compact" aria-label={tr("关闭提示", "Dismiss")} onClick={() => setNotice("")}><X size={16}/></Button></div>}
    {!blocked && manualStep && run && <div className="ops-message" role="status"><span>{project?.name} {tr("· 等待人工确认 ·", "· Awaiting confirmation ·")} {manualStep.name}</span>
      <Button density="compact" disabled={preview || unavailable} onClick={() => void confirmWorkflowStep(run.id, manualStep.stepId)
        .then(() => refresh()).catch(e => setError(nativeMessage(e)))}>{tr("确认上一步已完成", "Confirm previous step")}</Button></div>}
    {panel?.type === "workflow" ? <Suspense fallback={<p role="status">{tr("正在读取启动步骤…", "Loading steps…")}</p>}>
      <ProjectWorkflowEditor workflowId={panel.workflowId} preview={preview}
        onClose={() => {
          if (!panel.adding) return close();
          const available = !desktop.projects.some(p => p.workflowId === panel.saved);
          setPanel({ type: "editor", environment: panel.environment, workflowId: available ? panel.saved : undefined });
        }}
        onSaved={saved => {
          setPanel({ ...panel, saved });
          void refresh(true);
        }}/>
    </Suspense> : <div className="ops-workspace">
      <ProjectList key={listVersion} projects={desktop.projects} workflows={workflows} statuses={statuses}
        locked={blocked}
        loading={loading || !!stale} selected={selected} onAdd={environment => setPanel({ type: "editor", environment })}
        onSelect={(id, planId) => {
          // Keep the current task browser open when switching between projects.
          if (planId) setView("services");
          setSelected(id);
          setTarget(planId ? { projectId: id, planId, serial: 0 } : undefined);
        }}/>
      {panel?.type === "files" && project ?
        <ProjectFiles key={JSON.stringify([selected, project.localDirectory, panel.file])}
          project={project} initialFile={panel.file} preview={preview} onClose={close}
          onDirectory={async root => {
            await persist({ ...desktop, projects: desktop.projects.map(p =>
              p.id === selected ? { ...p, localDirectory: root } : p) });
            setPanel({ type: "files" });
          }}/> :
      <ProjectWorkbench key={JSON.stringify([selected, target?.serial])} project={project} status={status} planId={plan?.id}
      view={view} onView={setView} onTaskModal={setTaskModal}
      onPort={port => setPanel({ type: "tool", tool: "ports", port })}
      workflows={workflows} lastChecked={lastChecked} hasProjects={desktop.projects.length > 0}
      targetRunId={target?.projectId === selected ? target.runId : undefined}
      requestedPlanId={requested} onDismissPlan={dismissPlan}
      onFiles={file => setPanel(project ? { type: "files", file } : { type: "editor" })} onAdd={() => setPanel({ type: "editor" })} onMessage={setNotice}
      onWorkflow={workflowId => setPanel({ type: "workflow", workflowId })}
      onFavorite={() => void persist({ ...desktop, projects: desktop.projects.map(p =>
        p.id === selected ? { ...p, favorite: !p.favorite } : p) }).catch(e => setError(nativeMessage(e)))}
      busy={busy.includes(selected)} canPrepare={canLaunch(plan, workflows)} loading={loading || !!navigation || !!project && unavailable}
      preview={preview} onCopy={text => {
        if (preview) return setNotice(tr("预览模式不写入剪贴板", "Clipboard disabled in preview"));
        void invoke("set_clipboard_text", { text, suppressHistory: true })
          .then(() => setNotice(tr("已复制诊断信息，可粘贴到 Codex", "Diagnostics copied for Codex"))).catch(reason => setError(String(reason)));
      }}
      onStop={() => control("stop")} onRestart={() => control("restart")}
      onPlan={planId => {
        if (requested && planId !== requested) dismissPlan();
        void execute(selected, { type: "select_plan", planId });
      }} onVisit={visit}
      onEdit={checks => setPanel({ type: "editor", project, checks })}
      onPrepare={runId => plan && void execute(selected, runId ? { type: "reverify", runId }
        : { type: "prepare_environment", planId: plan.id })}/>
      }
    </div>}
    {panel?.type === "tool" && <OperationsTools tool={panel.tool} port={panel.port} initialSql={panel.initialSql} preview={preview}
      onClose={() => { close(); void refresh(); }}/>}
    {panel?.type === "history" && <Suspense fallback={<p role="status">{tr("正在读取工作流记录…", "Loading history…")}</p>}>
      <TaskPanel panel="history" root="" targetRunId={panel.runId} onClose={close}/>
    </Suspense>}
    {panel?.type === "import" && <LocalLaunchImport projects={desktop.projects} onClose={close} onImport={saveProject}/>}
    {panel?.type === "editor" && <ProjectEditor initial={panel.project} directory={panel.directory} workflowId={panel.workflowId}
      onSteps={() => setPanel({ type: "workflow", adding: true, environment: panel.environment })} projects={desktop.projects} workflows={workflows}
      environment={panel.environment} checks={!!panel.checks} canRemove={!unavailable && !busy.includes(selected) && !canStop(status)}
      preview={preview} onClose={close} onSave={saveProject} onRemove={removeProject} onImport={() => setPanel({ type: "import" })}/>}
  </main>;
}
