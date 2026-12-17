import { Button, Input, Select, TextArea } from "@/components/ui/controls";
import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { WorkflowDefinition } from "@/types/actions";
import { ORIGINAL_PLAN, projectPlans, type LaunchPlan, type LaunchTarget } from "./launchPlans";
import type { OperationsProject } from "./model";

interface Discovery {
  projectId: string;
  root: string;
  tasks: { id: string; provider: string; sourceKey: string; file: string; name: string; runnable: boolean }[];
}

export function LaunchPlanEditor({ project, workflows, primaryChoices, preview, onChange }: {
  project: OperationsProject; primaryChoices: WorkflowDefinition[]; workflows: WorkflowDefinition[]; preview: boolean; onChange: (next: OperationsProject) => void;
}) {
  const [discovery, setDiscovery] = useState<Discovery>();
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState("");
  const plans = project.launchPlans ?? [];
  const update = (id: string, patch: Partial<LaunchPlan>) =>
    onChange({ ...project, launchPlans: plans.map((p) => p.id === id ? { ...p, ...patch } : p) });
  const primary = primaryChoices.find(w => w.id === project.workflowId);
  const selectWorkflow = (workflowId: string) => {
    const workflow = primaryChoices.find(w => w.id === workflowId);
    const autoName = !project.name.trim() || project.name === primary?.name;
    onChange({ ...project, workflowId, name: autoName ? workflow?.name ?? "" : project.name,
      defaultPlanId: !workflowId && (!project.defaultPlanId || project.defaultPlanId === ORIGINAL_PLAN)
        ? plans[0]?.id : project.defaultPlanId });
  };
  const add = (name: string, target: LaunchTarget) => {
    const id = crypto.randomUUID();
    const directory = target.type === "task" ? discovery?.root : undefined;
    onChange({ ...project, localDirectory: project.localDirectory || directory,
      name: project.name.trim() ? project.name : directory?.split(/[/\\]/).filter(Boolean).at(-1) ?? "",
      defaultPlanId: !plans.length && !project.workflowId ? id : project.defaultPlanId,
      launchPlans: [...plans, { id, name, target }] });
  };
  const remove = (id: string) => {
    const remaining = plans.filter((p) => p.id !== id);
    const local = plans.some(p => p.id === id && p.target.type === "local");
    const services = project.services?.flatMap(s => s.launch?.planId !== id ? [s] : local ? [] : [{ ...s, launch: null }]);
    onChange({ ...project, services, launchPlans: remaining, defaultPlanId: id === project.defaultPlanId
      ? (project.workflowId ? undefined : remaining[0]?.id) : project.defaultPlanId });
  };
  const scan = async () => {
    if (scanning) return;
    setScanning(true); setError("");
    try {
      if (preview) { setError("在桌面应用中选择项目目录以发现任务。"); return; }
      const root = await open({ directory: true, multiple: false, defaultPath: discovery?.root || project.localDirectory || undefined, title: "选择启动任务所在项目" });
      if (typeof root !== "string") return;
      setDiscovery(undefined);
      const result = await invoke<Discovery>("discover_project_tasks", { root });
      setDiscovery(result);
      if (!result.tasks.some((t) => t.runnable)) setError("此目录未发现可运行的 package.json scripts 或 Runme 任务。");
    } catch (reason) { setError(String(reason)); } finally { setScanning(false); }
  };
  return <fieldset className="ops-plan-editor"><legend>启动方式</legend>
    {(project.workflowId || !plans.length) && <label>启动工作流<Select aria-label="启动工作流" value={project.workflowId} onValueChange={selectWorkflow}>
      <option value="">选择已有工作流</option>
      {project.workflowId && !primary && <option value={project.workflowId}>原工作流不可用</option>}
      {primaryChoices.map(w => <option value={w.id} key={w.id}>{w.name}{!w.enabled && "（已停用）"}</option>)}
    </Select></label>}
    {plans.map((plan) => {
      const target = plan.target;
      const workflow = target.type === "workflow" ? workflows.find((w) => w.id === target.workflowId) : undefined;
      return <div className="ops-plan-row" key={plan.id}>
        <label>环境名称<Input required maxLength={50} value={plan.name} placeholder="例如：联调" onChange={(e) => update(plan.id, { name: e.target.value })} /></label>
        {target.type === "workflow" ? <>
          <label>运行工作流<Select aria-label={`运行工作流 · ${plan.name || "未命名环境"}`} required value={target.workflowId} onValueChange={value => update(plan.id, { target: { type: "workflow", workflowId: value } })}>
            <option value="">选择工作流</option>
            {target.workflowId && !workflow && <option value={target.workflowId}>绑定的工作流已不存在</option>}
            {workflows.map((w) => <option key={w.id} value={w.id}>{w.name}{w.enabled ? "" : "（已停用）"}</option>)}
          </Select></label>
          {(Boolean(workflow?.configFiles?.length) || target.configId) && <label>启动配置<Select aria-label={`启动配置 · ${plan.name || "未命名环境"}`} value={target.configId ?? ""} onValueChange={value => update(plan.id, { target: { ...target, configId: value || undefined } })}>
            <option value="">跟随工作流默认配置</option>
            {target.configId && !workflow?.configFiles?.some((f) => f.id === target.configId) && <option value={target.configId}>绑定的配置已不存在</option>}
            {workflow?.configFiles?.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </Select></label>}
        </> : target.type === "local" ? <>
          <span>本机 · {target.profile} / {target.plan}</span>
          <span title={target.config ?? target.catalog}>{target.config?.split("/").at(-1) ?? "使用清单配置"}</span>
        </> : <>
          <span>{target.file} · {target.taskName}</span>
          <label>启动参数（每行一个）<TextArea rows={2} value={target.arguments.join("\n")} onChange={(e) => update(plan.id, { target: { ...target, arguments: e.target.value ? e.target.value.split("\n") : [] } })} /></label>
        </>}
        <Button variant="danger" type="button" onClick={() => remove(plan.id)}>移除方案</Button>
      </div>;
    })}
    <div className="ops-plan-tools">
      {(plans.length > 0 || project.workflowId || primaryChoices.length < workflows.length) &&
        <Button type="button" onClick={() => add("", { type: "workflow", workflowId: project.workflowId })}>添加环境方案</Button>}
      <Button type="button" disabled={scanning} onClick={() => void scan()}>{scanning ? "正在扫描…" : "从项目目录选择任务"}</Button>
    </div>
    {discovery && discovery.tasks.some((t) => t.runnable) && <label>绑定项目任务<Select aria-label="绑定项目任务" value="" onValueChange={value => {
      const t = discovery.tasks.find((item) => item.id === value);
      if (t) add(t.name, { type: "task", projectId: discovery.projectId, provider: t.provider, sourceKey: t.sourceKey, file: t.file, taskName: t.name, arguments: [] });
    }}>
      <option value="">选择任务</option>{discovery.tasks.filter((t) => t.runnable).map((t) => <option value={t.id} key={t.id}>{t.name} · {t.file}</option>)}
    </Select></label>}
    {error && <span role="alert">{error}</span>}
    {projectPlans(project).length > 1 && <label>默认启动方案<Select aria-label="默认启动方案" required value={project.defaultPlanId ?? (project.workflowId ? ORIGINAL_PLAN : "")} onValueChange={value => onChange({ ...project, defaultPlanId: value })}>
      <option disabled value="">选择默认方案</option>
      {projectPlans(project).map((p) => <option key={p.id} value={p.id}>{p.id === ORIGINAL_PLAN ? primary?.name ?? p.name : p.name || "未命名环境"}</option>)}
    </Select></label>}
  </fieldset>;
}
