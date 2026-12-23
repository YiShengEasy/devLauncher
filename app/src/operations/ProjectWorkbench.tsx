import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { Button, Select } from "@/components/ui/controls";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { lazy, Suspense, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { hub } from "@/builtins/filehub/api";
import { Activity, ClipboardCopy, ExternalLink, FolderOpen, History, ListChecks, Maximize2, Minimize2,
  Play, RotateCw, Settings2, Square, Star, Terminal, Workflow } from "lucide-react";
import type { WorkflowDefinition } from "@/types/actions";
import { ENVIRONMENTS } from "./ProjectList";
import { ServiceDetails } from "./ServiceDetails";
import { canLaunch, ORIGINAL_PLAN, projectPlans, runTitle, type LaunchPlan } from "./launchPlans";
import { configDirectory, currentLocalSource, listedConfigFile, localConfigFile, type LocalConfigFile, type LocalPlan } from "./localLaunch";
import { failureInfo, reverifyBlock, runDiagnosis } from "./runDiagnosis";
import { runStatusLabel } from "@/components/workflowContext";
import { OperationsLogs } from "./OperationsLogs";
import { ProjectRunHistory } from "./ProjectRunHistory";
import { canStop, planPorts, projectVisitUrl, serviceState, STATE_LABELS, type OperationsProject, type OperationsStatus } from "./model";

const ProjectTasks = lazy(() => import("./ProjectTasks").then(m => ({ default: m.ProjectTasks })));

interface Props {
  view: "services" | "tasks";
  onView: (view: "services" | "tasks") => void;
  onTaskModal: (open: boolean) => void;
  onPort: (port: number) => void;
  workflows: WorkflowDefinition[];
  onWorkflow: (id: string) => void;
  targetRunId?: string;
  requestedPlanId?: string;
  onDismissPlan: () => void;
  lastChecked: string;
  onFiles: (file?: LocalConfigFile) => void;
  onFavorite: () => void;
  onMessage: (message: string) => void;
  onAdd: () => void;
  hasProjects: boolean;
  project?: OperationsProject;
  status?: OperationsStatus;
  planId?: string;
  busy: boolean;
  canPrepare: boolean;
  loading: boolean;
  preview: boolean;
  onPlan: (id: string) => void;
  onPrepare: (failedRunId?: string) => void;
  onRestart: () => void;
  onStop: () => void;
  onCopy: (text: string) => void;
  onEdit: (checks?: boolean) => void;
  onVisit: (url: string) => void;
}

function LocalSource({ project, plan, label, onFiles, disabled }: {
  project: OperationsProject; plan: LaunchPlan; label: string; onFiles: Props["onFiles"]; disabled: boolean;
}) {
  const [checked, setChecked] = useState<{ plan: LaunchPlan; project: OperationsProject; source: LocalPlan; file?: LocalConfigFile }>();
  const [error, setError] = useState("");
  const [revision, recheck] = useState(0);
  const retry = <Button density="compact" disabled={disabled} onClick={() => recheck(r => r + 1)}>{tr("重查依赖", "Check dependencies")}</Button>;
  const target = plan.target;
  useEffect(() => {
    let disposed = false;
    setError(""); setChecked(undefined);
    void currentLocalSource(plan).then(async source => {
      if (disposed) return;
      const file = localConfigFile(project, plan, source);
      setChecked({ project, plan, source });
      if (!file) return;
      // Only probe directory metadata here. Raw configuration is read on explicit navigation.
      const listing = await invoke<{ entries: { path: string; directory: boolean; size: number }[] }>(
        "operations_files_list", { projectId: project.id, directory: configDirectory(file) },
      ).catch(() => undefined);
      if (!disposed && listing && listedConfigFile(file, listing.entries)) setChecked({ project, plan, source, file });
    }).catch(e => { if (!disposed) setError(nativeMessage(e)); });
    return () => { disposed = true; };
  }, [plan, project, revision]);
  if (target.type !== "local") return null;
  if (!checked || checked.project !== project || checked.plan !== plan) {
    return <p role={error ? "alert" : "status"}>{error || tr("正在核对本机方案…", "Checking local plan…")}{error && retry}</p>;
  }
  const { source } = checked;
  const file = target.config ?? source.configFile;
  const issues = source.services.flatMap(service =>
    service.issues?.length ? [service.name + " · " + service.issues.join("、")] : []);
  return <><div className="ops-source-line"><details className="ops-source">
    <summary>{label} · {source.profile} / {source.plan} · {file || tr("项目默认", "Project default")}{source.configEnv && ` · ${source.configEnv}`}</summary>
    <p>{source.note}</p>
    {!issues.length && <div className="ops-source-line">{tr("启动依赖检查通过", "Dependencies ready")} {retry}</div>}
    {source.services.map(s => <div key={s.stepId}>
      <p>{s.name} · {s.worktree}</p><code>{s.command.replaceAll("{config}", () => file ?? "{config}")}</code>
      {s.reuse && !target.config && <p>{tr("允许复用同目录、接口身份一致的服务，原进程仍由原启动方管理。", "Matching services can be reused and stay under their original process manager.")}</p>}
    </div>)}
  </details>
    {checked.file && <Button density="compact" disabled={disabled} title={checked.file.path} aria-label={label + tr(" · 查看配置", " · View settings")}
      onClick={() => onFiles(checked.file)}>{tr("查看配置", "View settings")}</Button>}
  </div>
  {issues.length > 0 && <div className="ops-incident" role="alert">
    <div><strong>{tr("启动前需补齐依赖", "Missing dependencies")}</strong>{issues.map((issue, i) => <p key={i}>{issue}</p>)}
      <p>{tr("已确认可复用的服务无需重新启动。", "Verified services can be reused.")}</p></div>
    {retry}
  </div>}</>;
}


export function ProjectWorkbench(props: Props) {
  const { project, status, view, onView, preview, onPrepare, busy, workflows } = props;
  const [dock, setDock] = useState<"output" | "history">(props.targetRunId ? "history" : "output");
  const [expanded, setExpanded] = useState(!!props.targetRunId);
  const [focus, setFocus] = useState<{ runId: string; stepId: string }>();
  const live = canStop(status);
  const run = status?.run;
  const latest = status?.latestAttempt ?? run;
  const plans = project ? projectPlans(project) : [];
  const next = plans.find(p => p.id === props.planId);
  const currentId = run?.operationsLaunch?.planId ?? ORIGINAL_PLAN;
  const current = live ? plans.find(p => p.id === currentId) : next;
  const changed = live && next?.id !== currentId;
  const tasks = <Suspense fallback={<p role="status">{tr("正在读取任务…", "Loading tasks…")}</p>}>
    <ProjectTasks project={project} plan={current} workflows={workflows} preview={preview}
      onFiles={() => props.onFiles()} onMessage={props.onMessage} onModalChange={props.onTaskModal}/>
  </Suspense>;

  if (!project) return <section className="ops-workspace-detail" aria-label={tr("项目工作台", "Workspace")}>
    {view === "tasks" ? <>
      <div className="ops-project-header"><h1>{tr("项目任务", "Project tasks")}</h1><Button onClick={() => onView("services")}>{tr("返回项目", "Back to projects")}</Button></div>
      {tasks}
    </> : <div className="ops-empty">{props.loading ? tr("正在读取项目…", "Loading projects…") : props.hasProjects ? tr("请选择项目", "Select a project") : <>
      <h2>{tr("添加第一个项目", "Add your first project")}</h2><p>{tr("从现有启动步骤、项目目录或本机清单开始。", "Start with steps, a folder or a local manifest.")}</p>
      <Button variant="primary" onClick={props.onAdd}>{tr("添加项目", "Add project")}</Button>
      <Button onClick={() => onView("tasks")}>{tr("浏览项目任务", "Browse tasks")}</Button>
    </>}</div>}
  </section>;

  const target = next?.target;
  const workflow = target?.type === "workflow" ? workflows.find(w => w.id === target.workflowId) : undefined;
  const configId = target?.type === "workflow" ? target.configId ?? workflow?.defaultConfigId : undefined;
  const file = workflow?.configFiles?.find(f => f.id === configId);
  const primary = workflows.find(w => w.id === project.workflowId);
  const planName = (p: LaunchPlan) => p.id === ORIGINAL_PLAN ? primary?.name ?? tr("工作流不可用", "Workflow unavailable") : p.name;
  const disabled = props.loading || busy || preview;
  const requested = plans.find(p => p.id === props.requestedPlanId && p.id !== next?.id);
  const describe = (p: LaunchPlan) => {
    const ports = planPorts(project, p.id);
    return planName(p) + (ports.length ? " · " + ports.join(" / ") : "");
  };
  const state = serviceState(status);
  const visitUrl = projectVisitUrl(project, status);
  const failure = latest?.status === "failed" ? latest : undefined;
  const failedStep = failure?.steps.find(s => s.status === "failed");
  const info = failureInfo(failedStep?.failure);
  const port = info.port;
  const blocked = failure && reverifyBlock(failure, plans, live ? currentId : undefined);
  const retryButton = failure && !blocked && <Button variant="primary" onClick={() => onPrepare(failure.id)}
    disabled={disabled || !next} title={tr("复验前会核对原工作树与启动版本，不改变下次启动方案", "Checks the original worktree and version without changing the next plan")}>
    <Play size={14}/>{tr("按原方案复验 ·", "Verify original ·")} {failure.operationsLaunch?.name}
  </Button>;
  const showService = (stepId: string) => {
    if (run) setFocus({ runId: run.id, stepId });
    setDock("output");
  };
  const editableSteps = workflow?.steps.filter(s => s.enabled) ?? [];

  return <section className="ops-workspace-detail" aria-label={tr("项目工作台", "Workspace")}>
    <header className="ops-project-header">
      <div>
        <div className="ops-project-name">
          <h1>{project.name}</h1>
          <Button variant="ghost" density="compact" aria-pressed={project.favorite} aria-label={project.favorite ? tr("取消收藏", "Unfavorite") : tr("收藏项目", "Favorite project")} onClick={props.onFavorite}>
            <Star size={15} fill={project.favorite ? "currentColor" : "none"}/>
          </Button>
        </div>
        <p><span className={"ops-state " + state}>{STATE_LABELS[state]}</span> · {ENVIRONMENTS[project.environment ?? "local"]}
          {live && run && " · " + runTitle(run)}</p>
      </div>
      <div className="ops-project-actions">
        {plans.length > 1 && <label>{live ? tr("下次启动", "Next launch") : tr("启动方案", "Launch plan")}
          <Select aria-label={live ? tr("下次启动", "Next launch") : tr("启动方案", "Launch plan")} value={props.planId ?? ""} disabled={disabled} onValueChange={value => props.onPlan(value)}>
            {!next && <option value="">{tr("选择方案", "Select plan")}</option>}
            {plans.map(p => <option value={p.id} key={p.id}>{planName(p)}{p.id === (project.defaultPlanId ?? ORIGINAL_PLAN) && tr("（默认）", " (default)")}</option>)}
          </Select>
        </label>}
        {(!live || state === "unhealthy") && <Button variant="primary" onClick={() => onPrepare()}
          disabled={disabled || !props.canPrepare || changed || !!requested}><Play size={15}/>{busy ? tr("处理中…", "Working…") : tr("准备环境", "Set up")}</Button>}
        {live && <>
          <Button disabled={disabled} onClick={props.onRestart}><RotateCw size={14}/>{tr("重启当前", "Restart")}</Button>
          <Button variant="danger" disabled={disabled} onClick={props.onStop}><Square size={13}/>{tr("停止", "Stop")}</Button>
        </>}
        <Button aria-label={tr("项目配置", "Project settings")} title={tr("项目配置", "Project settings")} onClick={() => props.onEdit()}><Settings2 size={16}/></Button>
      </div>
    </header>
    {requested && <section className="ops-plan-preview" aria-label={tr("搜索方案预览", "Plan preview")}>
      <div>
        {current && <span>{live ? tr("运行中", "Running") : tr("已选", "Selected")} · {describe(current)}</span>}
        <strong>{tr("搜索命中 ·", "Match ·")} {describe(requested)}</strong>
        {requested.target.type === "local" && <LocalSource key={requested.id} project={project}
          plan={requested} label={tr("目标配置", "Target config")} onFiles={props.onFiles} disabled={disabled}/>}
        {!canLaunch(requested, workflows) && <p role="alert">{tr("请先检查方案中的工作流或配置引用。", "Check workflow and config references.")}</p>}
      </div>
      <Button density="compact" variant="ghost" disabled={busy} onClick={props.onDismissPlan}>{tr("取消", "Cancel")}</Button>
      <Button density="compact" variant="primary" disabled={disabled || !canLaunch(requested, workflows)}
        onClick={() => props.onPlan(requested.id)}>{live ? tr("选为下次启动", "Use next time") : tr("选用此方案", "Use plan")}</Button>
    </section>}
    <nav className="ops-detail-nav" aria-label={tr("项目视图", "Project view")}>
      <Button variant="plain" aria-pressed={view === "services"} onClick={() => onView("services")}><Activity size={15}/>{tr("服务", "Services")}</Button>
      <Button variant="plain" aria-pressed={view === "tasks"} onClick={() => onView("tasks")}>
        <ThemedIcon kind="projecttasks" size={15} classic={<ListChecks size={15}/>} />{tr("项目任务", "Project tasks")}
      </Button>
      <Button variant="plain" onClick={() => props.onFiles()}>
        <ThemedIcon kind="folder" size={15} classic={<FolderOpen size={15}/>} />{tr("文件与配置", "Files & config")}
      </Button>
      <Button variant="plain" onClick={() => void hub.show(`project:${project.name}`).catch(e => props.onMessage(nativeMessage(e)))}>{tr("项目资料", "Resources")}</Button>
      {workflow && <Button variant="plain" onClick={() => props.onWorkflow(workflow.id)}>
        <ThemedIcon kind="workflow" size={15} classic={<Workflow size={15}/>} />{changed ? tr("下次启动步骤", "Next steps") : tr("启动步骤", "Launch steps")}
      </Button>}
      {visitUrl && <Button variant="plain" onClick={() => props.onVisit(visitUrl)}>
        <ThemedIcon kind="url" size={15} classic={<ExternalLink size={15}/>} />{tr("访问项目", "Open project")}
      </Button>}
    </nav>
    {view === "tasks" ? tasks : <>
      {!expanded && <div className="ops-overview">
        {!props.canPrepare && !preview && <p role="alert">{tr("启动方案不可用，请检查项目配置中的工作流和配置引用。", "Plan unavailable. Check workflow and config references.")}</p>}
        {changed && <p>{tr("当前服务按", "Running with ")} {run && runTitle(run)} {tr("运行。切换到下次方案前，请先停止当前服务。", ". Stop services before switching.")}</p>}
        {!preview && changed && current?.target.type === "local" && <LocalSource key={current.id}
          disabled={disabled} project={project} onFiles={props.onFiles} plan={current} label={tr("运行中配置来源", "Active config")}/>}
        {!preview && target?.type === "local" && next && <LocalSource key={next.id}
          disabled={disabled} project={project} onFiles={props.onFiles} plan={next} label={changed ? tr("下次启动配置来源", "Next config") : tr("配置来源", "Config source")}/>}
        {target?.type === "task" && <p>{target.taskName} · {target.file}</p>}
        {workflow && <div className="ops-step-strip">
          <span title={file?.path}>{changed && tr("下次 · ", "Next · ")}{workflow.name}{file && " · " + file.name}</span>
          {editableSteps.map(step => {
            const result = !changed && run?.workflowId === workflow.id ? run.steps.find(s => s.stepId === step.id) : undefined;
            const label = result?.status === "skipped" ? tr("已跳过", "Skipped") : result ? runStatusLabel(result.status) : "";
            return <Button variant="plain" key={step.id} disabled={!result?.terminalSessionId}
              title={label ? step.name + " · " + label : step.name} onClick={() => showService(step.id)}>
              <i className={"ops-dot " + (result?.status === "failed" ? "unhealthy" : result?.status === "succeeded" ? "running" : result?.status === "running" ? "starting" : "")}/>
              {step.name}{label && " · " + label}
            </Button>;
          })}
        </div>}
        {failure && <div className="ops-incident" role="status">
          <div><strong>{[failedStep?.name ?? tr("启动失败", "Launch failed"), info.reason, ...info.evidence].join(" · ")}</strong>
            <p>{info.next}</p>
            {blocked && <p>{blocked}</p>}
          </div>
          {port && <Button density="compact" onClick={() => props.onPort(port)}>{tr("检查端口", "Check port")} {port}</Button>}
          <Button density="compact" onClick={() => props.onCopy(runDiagnosis(failure))}><ClipboardCopy size={14}/>{tr("复制给 Codex", "Copy for Codex")}</Button>
          {retryButton}
        </div>}
        {status?.configVerified === false && <p>{tr("外部服务的实际配置未核实，停止项目时会保留外部进程。", "External configuration unverified. External processes will stay active.")}</p>}
        <ServiceDetails project={project} status={status} lastChecked={props.lastChecked} onVisit={props.onVisit}
          onPort={props.onPort} onLogs={showService} onEdit={() => props.onEdit(true)}/>
      </div>}
      <section className={"ops-output" + (expanded ? " expanded" : "")} aria-label={tr("项目输出", "Output")}>
        <nav aria-label={tr("输出视图", "Output view")}>
          <Button variant="plain" aria-pressed={dock === "output"} onClick={() => setDock("output")}>
            <ThemedIcon kind="terminal" size={15} classic={<Terminal size={15}/>} />{tr("运行终端", "Terminal")}
          </Button>
          <Button variant="plain" aria-pressed={dock === "history"} onClick={() => setDock("history")}><History size={15}/>{tr("运行历史", "History")}</Button>
          {latest && <span>{runStatusLabel(latest.status)} · {new Date(latest.startedAt).toLocaleTimeString()}</span>}
          <Button variant="plain" aria-label={expanded ? tr("还原输出区", "Restore output") : tr("展开输出区", "Expand output")} title={expanded ? tr("还原", "Restore") : tr("展开", "Expand")}
            onClick={() => setExpanded(!expanded)}>{expanded ? <Minimize2 size={15}/> : <Maximize2 size={15}/>}</Button>
        </nav>
        {dock === "history" ? <ProjectRunHistory projectId={project.id} targetRunId={props.targetRunId}
          latest={latest} retryButton={retryButton} blocked={blocked} preview={preview} onCopy={props.onCopy} onPort={props.onPort}/> :
          <OperationsLogs key={run?.id} run={run} preview={preview} focus={focus?.runId === run?.id ? focus : undefined}
            onMessage={props.onMessage}/>}
      </section>
    </>}
  </section>;
}
