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
  const retry = <Button density="compact" disabled={disabled} onClick={() => recheck(r => r + 1)}>重查依赖</Button>;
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
    }).catch(e => { if (!disposed) setError(String(e)); });
    return () => { disposed = true; };
  }, [plan, project, revision]);
  if (target.type !== "local") return null;
  if (!checked || checked.project !== project || checked.plan !== plan) {
    return <p role={error ? "alert" : "status"}>{error || "正在核对本机方案…"}{error && retry}</p>;
  }
  const { source } = checked;
  const file = target.config ?? source.configFile;
  const issues = source.services.flatMap(service =>
    service.issues?.length ? [service.name + " · " + service.issues.join("、")] : []);
  return <><div className="ops-source-line"><details className="ops-source">
    <summary>{label} · {source.profile} / {source.plan} · {file || "项目默认"}{source.configEnv && ` · ${source.configEnv}`}</summary>
    <p>{source.note}</p>
    {!issues.length && <div className="ops-source-line">启动依赖检查通过 {retry}</div>}
    {source.services.map(s => <div key={s.stepId}>
      <p>{s.name} · {s.worktree}</p><code>{s.command.replaceAll("{config}", () => file ?? "{config}")}</code>
      {s.reuse && !target.config && <p>允许复用同目录、接口身份一致的服务，原进程仍由原启动方管理。</p>}
    </div>)}
  </details>
    {checked.file && <Button density="compact" disabled={disabled} title={checked.file.path} aria-label={label + " · 查看配置"}
      onClick={() => onFiles(checked.file)}>查看配置</Button>}
  </div>
  {issues.length > 0 && <div className="ops-incident" role="alert">
    <div><strong>启动前需补齐依赖</strong>{issues.map((issue, i) => <p key={i}>{issue}</p>)}
      <p>已确认可复用的服务无需重新启动。</p></div>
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
  const tasks = <Suspense fallback={<p role="status">正在读取任务…</p>}>
    <ProjectTasks project={project} plan={current} workflows={workflows} preview={preview}
      onFiles={() => props.onFiles()} onMessage={props.onMessage} onModalChange={props.onTaskModal}/>
  </Suspense>;

  if (!project) return <section className="ops-workspace-detail" aria-label="项目工作台">
    {view === "tasks" ? <>
      <div className="ops-project-header"><h1>项目任务</h1><Button onClick={() => onView("services")}>返回项目</Button></div>
      {tasks}
    </> : <div className="ops-empty">{props.loading ? "正在读取项目…" : props.hasProjects ? "请选择项目" : <>
      <h2>添加第一个项目</h2><p>从现有启动步骤、项目目录或本机清单开始。</p>
      <Button variant="primary" onClick={props.onAdd}>添加项目</Button>
      <Button onClick={() => onView("tasks")}>浏览项目任务</Button>
    </>}</div>}
  </section>;

  const target = next?.target;
  const workflow = target?.type === "workflow" ? workflows.find(w => w.id === target.workflowId) : undefined;
  const configId = target?.type === "workflow" ? target.configId ?? workflow?.defaultConfigId : undefined;
  const file = workflow?.configFiles?.find(f => f.id === configId);
  const primary = workflows.find(w => w.id === project.workflowId);
  const planName = (p: LaunchPlan) => p.id === ORIGINAL_PLAN ? primary?.name ?? "工作流不可用" : p.name;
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
    disabled={disabled || !next} title="复验前会核对原工作树与启动版本，不改变下次启动方案">
    <Play size={14}/>按原方案复验 · {failure.operationsLaunch?.name}
  </Button>;
  const showService = (stepId: string) => {
    if (run) setFocus({ runId: run.id, stepId });
    setDock("output");
  };
  const editableSteps = workflow?.steps.filter(s => s.enabled) ?? [];

  return <section className="ops-workspace-detail" aria-label="项目工作台">
    <header className="ops-project-header">
      <div>
        <div className="ops-project-name">
          <h1>{project.name}</h1>
          <Button variant="ghost" density="compact" aria-pressed={project.favorite} aria-label={project.favorite ? "取消收藏" : "收藏项目"} onClick={props.onFavorite}>
            <Star size={15} fill={project.favorite ? "currentColor" : "none"}/>
          </Button>
        </div>
        <p><span className={"ops-state " + state}>{STATE_LABELS[state]}</span> · {ENVIRONMENTS[project.environment ?? "local"]}
          {live && run && " · " + runTitle(run)}</p>
      </div>
      <div className="ops-project-actions">
        {plans.length > 1 && <label>{live ? "下次启动" : "启动方案"}
          <Select aria-label="下次启动" value={props.planId ?? ""} disabled={disabled} onValueChange={value => props.onPlan(value)}>
            {!next && <option value="">选择方案</option>}
            {plans.map(p => <option value={p.id} key={p.id}>{planName(p)}{p.id === (project.defaultPlanId ?? ORIGINAL_PLAN) && "（默认）"}</option>)}
          </Select>
        </label>}
        {(!live || state === "unhealthy") && <Button variant="primary" onClick={() => onPrepare()}
          disabled={disabled || !props.canPrepare || changed || !!requested}><Play size={15}/>{busy ? "处理中…" : "准备环境"}</Button>}
        {live && <>
          <Button disabled={disabled} onClick={props.onRestart}><RotateCw size={14}/>重启当前</Button>
          <Button variant="danger" disabled={disabled} onClick={props.onStop}><Square size={13}/>停止</Button>
        </>}
        <Button aria-label="项目配置" title="项目配置" onClick={() => props.onEdit()}><Settings2 size={16}/></Button>
      </div>
    </header>
    {requested && <section className="ops-plan-preview" aria-label="搜索方案预览">
      <div>
        {current && <span>{live ? "运行中" : "已选"} · {describe(current)}</span>}
        <strong>搜索命中 · {describe(requested)}</strong>
        {requested.target.type === "local" && <LocalSource key={requested.id} project={project}
          plan={requested} label="目标配置" onFiles={props.onFiles} disabled={disabled}/>}
        {!canLaunch(requested, workflows) && <p role="alert">请先检查方案中的工作流或配置引用。</p>}
      </div>
      <Button density="compact" variant="ghost" disabled={busy} onClick={props.onDismissPlan}>取消</Button>
      <Button density="compact" variant="primary" disabled={disabled || !canLaunch(requested, workflows)}
        onClick={() => props.onPlan(requested.id)}>{live ? "选为下次启动" : "选用此方案"}</Button>
    </section>}
    <nav className="ops-detail-nav" aria-label="项目视图">
      <Button variant="plain" aria-pressed={view === "services"} onClick={() => onView("services")}><Activity size={15}/>服务</Button>
      <Button variant="plain" aria-pressed={view === "tasks"} onClick={() => onView("tasks")}>
        <ThemedIcon kind="projecttasks" size={15} classic={<ListChecks size={15}/>} />项目任务
      </Button>
      <Button variant="plain" onClick={() => props.onFiles()}>
        <ThemedIcon kind="folder" size={15} classic={<FolderOpen size={15}/>} />文件与配置
      </Button>
      <Button variant="plain" onClick={() => void hub.show(`project:${project.name}`).catch(e => props.onMessage(String(e)))}>项目资料</Button>
      {workflow && <Button variant="plain" onClick={() => props.onWorkflow(workflow.id)}>
        <ThemedIcon kind="workflow" size={15} classic={<Workflow size={15}/>} />{changed ? "下次启动步骤" : "启动步骤"}
      </Button>}
      {visitUrl && <Button variant="plain" onClick={() => props.onVisit(visitUrl)}>
        <ThemedIcon kind="url" size={15} classic={<ExternalLink size={15}/>} />访问项目
      </Button>}
    </nav>
    {view === "tasks" ? tasks : <>
      {!expanded && <div className="ops-overview">
        {!props.canPrepare && !preview && <p role="alert">启动方案不可用，请检查项目配置中的工作流和配置引用。</p>}
        {changed && <p>当前服务按 {run && runTitle(run)} 运行。切换到下次方案前，请先停止当前服务。</p>}
        {!preview && changed && current?.target.type === "local" && <LocalSource key={current.id}
          disabled={disabled} project={project} onFiles={props.onFiles} plan={current} label="运行中配置来源"/>}
        {!preview && target?.type === "local" && next && <LocalSource key={next.id}
          disabled={disabled} project={project} onFiles={props.onFiles} plan={next} label={changed ? "下次启动配置来源" : "配置来源"}/>}
        {target?.type === "task" && <p>{target.taskName} · {target.file}</p>}
        {workflow && <div className="ops-step-strip">
          <span title={file?.path}>{changed && "下次 · "}{workflow.name}{file && " · " + file.name}</span>
          {editableSteps.map(step => {
            const result = !changed && run?.workflowId === workflow.id ? run.steps.find(s => s.stepId === step.id) : undefined;
            const label = result?.status === "skipped" ? "已跳过" : result ? runStatusLabel(result.status) : "";
            return <Button variant="plain" key={step.id} disabled={!result?.terminalSessionId}
              title={label ? step.name + " · " + label : step.name} onClick={() => showService(step.id)}>
              <i className={"ops-dot " + (result?.status === "failed" ? "unhealthy" : result?.status === "succeeded" ? "running" : result?.status === "running" ? "starting" : "")}/>
              {step.name}{label && " · " + label}
            </Button>;
          })}
        </div>}
        {failure && <div className="ops-incident" role="status">
          <div><strong>{[failedStep?.name ?? "启动失败", info.reason, ...info.evidence].join(" · ")}</strong>
            <p>{info.next}</p>
            {blocked && <p>{blocked}</p>}
          </div>
          {port && <Button density="compact" onClick={() => props.onPort(port)}>检查端口 {port}</Button>}
          <Button density="compact" onClick={() => props.onCopy(runDiagnosis(failure))}><ClipboardCopy size={14}/>复制给 Codex</Button>
          {retryButton}
        </div>}
        {status?.configVerified === false && <p>外部服务的实际配置未核实，停止项目时会保留外部进程。</p>}
        <ServiceDetails project={project} status={status} lastChecked={props.lastChecked} onVisit={props.onVisit}
          onPort={props.onPort} onLogs={showService} onEdit={() => props.onEdit(true)}/>
      </div>}
      <section className={"ops-output" + (expanded ? " expanded" : "")} aria-label="项目输出">
        <nav aria-label="输出视图">
          <Button variant="plain" aria-pressed={dock === "output"} onClick={() => setDock("output")}>
            <ThemedIcon kind="terminal" size={15} classic={<Terminal size={15}/>} />运行终端
          </Button>
          <Button variant="plain" aria-pressed={dock === "history"} onClick={() => setDock("history")}><History size={15}/>运行历史</Button>
          {latest && <span>{runStatusLabel(latest.status)} · {new Date(latest.startedAt).toLocaleTimeString()}</span>}
          <Button variant="plain" aria-label={expanded ? "还原输出区" : "展开输出区"} title={expanded ? "还原" : "展开"}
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
