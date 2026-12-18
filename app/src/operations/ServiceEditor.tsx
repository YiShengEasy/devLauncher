import { t as tr } from "../i18n";
import { Button, Input, Select } from "@/components/ui/controls";
import { Plus, Trash2 } from "lucide-react";
import type { WorkflowDefinition } from "@/types/actions";
import { projectPlans } from "./launchPlans";
import type { OperationsProject, OperationsService } from "./model";

export function ServiceEditor({ project, workflows, onChange }: {
  project: OperationsProject;
  workflows: WorkflowDefinition[];
  onChange: (services: OperationsService[]) => void;
}) {
  const services = project.services ?? [];
  const plans = projectPlans(project);
  const options = plans.flatMap((plan) => {
    const target = plan.target;
    if (target.type === "local") return [];
    const steps = target.type === "task" ? [{ id: "launch", name: target.taskName }] :
      workflows.find((w) => w.id === target.workflowId)?.steps.filter((s) => s.enabled && ["script", "project_task"].includes(s.action.type)) ?? [];
    return steps.map((step) => ({ planId: plan.id, stepId: step.id, label: `${plan.name} · ${step.name}` }));
  });
  const update = (index: number, patch: Partial<OperationsService>) => onChange(services.map((s, i) => i === index ? { ...s, ...patch } : s));
  return <fieldset className="ops-service-config"><legend>{tr("命名服务", "Named services")}</legend>
    {services.map((service, index) => {
      const local = plans.find(p => p.id === service.launch?.planId && p.target.type === "local");
      if (local) return <section className="ops-service-config-row" key={service.id ?? index}>
        <strong>{local.name} · {service.name} · {service.port}</strong>
        <small>{tr("由本机清单管理 ·", "Managed locally ·")} {service.health?.path ?? "TCP"} · {service.launch?.worktree}</small>
        <label>{tr("网站地址", "Website")}<Input type="url" value={service.url} onChange={e => update(index, { url: e.target.value })} /></label>
      </section>;
      return <section className="ops-service-config-row" key={service.id ?? index}>
      <div className="ops-service-config-heading"><strong>{tr("服务", "Services")} {index + 1}</strong><Button variant="danger" type="button" title={tr("删除服务", "Delete service")} aria-label={tr(`删除服务 ${index + 1}`, `Delete service ${index + 1}`)} onClick={() => onChange(services.filter((_, i) => i !== index))}><Trash2 size={16} /></Button></div>
      <div className="ops-form-row"><label>{tr("服务名称", "Service name")}<Input aria-label={tr(`服务 ${index + 1} 名称`, `Service ${index + 1} name`)} value={service.name} maxLength={80} onChange={(e) => update(index, { name: e.target.value })} /></label><label>{tr("本机端口", "Local port")}<Input aria-label={tr(`服务 ${index + 1} 端口`, `Service ${index + 1} port`)} type="number" min={1} max={65535} value={service.port} onChange={(e) => update(index, { port: Number(e.target.value) })} /></label></div>
      <label>{tr("准备环境时的启动步骤", "Setup step")}<Select aria-label={tr(`服务 ${index + 1} 准备环境时的启动步骤`, `Service ${index + 1} setup step`)} value={service.launch ? JSON.stringify([service.launch.planId, service.launch.stepId]) : ""}
        onValueChange={value => {
          const option = options.find((o) => JSON.stringify([o.planId, o.stepId]) === value);
          update(index, { checkOnly: false, launch: option ? { planId: option.planId, stepId: option.stepId, worktree: service.launch?.worktree || project.localDirectory || "" } : null });
        }}>
        <option value="">{tr("未绑定启动步骤", "No linked step")}</option>
        {options.map((o) => <option key={JSON.stringify([o.planId, o.stepId])} value={JSON.stringify([o.planId, o.stepId])}>{o.label}</option>)}
      </Select></label>
      {!service.launch && <label className="ops-dependency"><Input type="checkbox" checked={Boolean(service.checkOnly)}
        onChange={e => update(index, { checkOnly: e.target.checked })} />{tr("外部依赖 · 启动前必须可用，由其他程序管理", "External dependency · Must be available before launch and managed separately")}</label>}
      {service.launch && <label>{tr("服务工作树目录", "Service worktree")}<Input required aria-label={tr(`${service.name || "服务"}工作树目录`, `${service.name || "服务"} worktree`)} value={service.launch.worktree} placeholder={tr("本机工作树绝对路径", "Absolute local worktree path")}
        onChange={(e) => update(index, { launch: { ...service.launch!, worktree: e.target.value } })} /></label>}
      <label>{tr("网站地址", "Website")}<Input aria-label={tr(`服务 ${index + 1} 网站地址`, `Service ${index + 1} website`)} type="url" placeholder="http://127.0.0.1:3000" value={service.url} onChange={(e) => update(index, { url: e.target.value })} /></label>
      <label>{tr("健康检查", "Health check")}<Select aria-label={tr(`服务 ${index + 1} 健康检查`, `Service ${index + 1} health check`)} value={service.health ? "http" : "tcp"} onValueChange={value => update(index, { health: value === "tcp" ? null : { protocol: "http", path: "/health", expectedStatus: 200, timeoutMs: 2000 } })}><option value="tcp">{tr("TCP 端口连通", "TCP connection")}</option><option value="http">{tr("HTTP 状态码", "HTTP status")}</option></Select></label>
      {service.health && <div className="ops-health-fields">
        <label>{tr("协议", "Protocol")}<Select aria-label={tr(`服务 ${index + 1} 协议`, `Service ${index + 1} protocol`)} value={service.health.protocol} onValueChange={value => update(index, { health: { ...service.health!, protocol: value as "http" | "https" } })}><option value="http">HTTP</option><option value="https">HTTPS</option></Select></label>
        <label>{tr("检查路径", "Check path")}<Input aria-label={tr(`服务 ${index + 1} 检查路径`, `Service ${index + 1} path`)} placeholder="/health" value={service.health.path} onChange={(e) => update(index, { health: { ...service.health!, path: e.target.value } })} /></label>
        <label>{tr("预期状态码", "Expected status")}<Input aria-label={tr(`服务 ${index + 1} 预期状态码`, `Service ${index + 1} expected status`)} type="number" min={200} max={599} value={service.health.expectedStatus} onChange={(e) => update(index, { health: { ...service.health!, expectedStatus: Number(e.target.value) } })} /></label>
        <label>{tr("超时（ms）", "Timeout (ms)")}<Input aria-label={tr(`服务 ${index + 1} 超时`, `Service ${index + 1} timeout`)} type="number" min={100} max={5000} step={100} value={service.health.timeoutMs} onChange={(e) => update(index, { health: { ...service.health!, timeoutMs: Number(e.target.value) } })} /></label>
      </div>}
    </section>; })}
    <Button type="button" disabled={services.length >= 8} onClick={() => onChange([...services, { id: crypto.randomUUID(), name: "", port: 3000, url: "" }])}><Plus size={15} />{tr("添加服务", "Add service")}</Button>
  </fieldset>;
}
