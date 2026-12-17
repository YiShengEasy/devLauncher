import { Button, Input, Select } from "@/components/ui/controls";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { useState } from "react";
import { FolderInput, Trash2, Workflow } from "lucide-react";
import type { WorkflowDefinition } from "@/types/actions";
import { matchingOfficialTemplateId } from "@/api/workflowTemplates";
import { EditorDialog } from "./EditorDialog";
import { ServiceEditor } from "./ServiceEditor";
import { LaunchPlanEditor } from "./LaunchPlanEditor";
import { ENVIRONMENTS } from "./ProjectList";
import { nextLaunchPlan, projectPlans, workflowPorts } from "./launchPlans";
import { parsePorts, validateHealth, type OperationsProject } from "./model";

export function checkUrl(value: string) {
  if (!value) return;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("访问地址仅支持不含账号密码的 HTTP/HTTPS 地址");
}

function validatedProject(project: OperationsProject, portText: string) {
  if (!project.name.trim() || !nextLaunchPlan(project)) throw new Error("请填写项目名称并选择启动方式");
  const names = projectPlans(project).map(plan => plan.name.trim().toLowerCase());
  if (names.some(name => !name) || new Set(names).size !== names.length) throw new Error("请为每个环境填写不同的名称");
  checkUrl(project.url ?? "");
  for (const s of project.services ?? []) {
    if (!s.name.trim() || !Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new Error("服务需要名称和有效端口");
    checkUrl(s.url);
    validateHealth(s.health);
  }
  return { ...project, name: project.name.trim(), group: project.group.trim() || "开发服务",
    services: project.services?.map(s => ({ ...s, id: s.id || crypto.randomUUID() })), ports: parsePorts(portText) };
}

interface Props {
  initial?: OperationsProject;
  environment?: OperationsProject["environment"];
  projects: OperationsProject[];
  workflows: WorkflowDefinition[];
  preview: boolean;
  checks: boolean;
  canRemove: boolean;
  onRemove: (project: OperationsProject) => Promise<void>;
  onClose: () => void;
  onSave: (project: OperationsProject) => Promise<void>;
  onImport: () => void;
  onSteps: () => void;
  workflowId?: string;
}

export function ProjectEditor(props: Props) {
  const { initial, onClose, projects, preview } = props;
  const created = props.workflows.find(w => w.id === props.workflowId);
  const [project, setProject] = useState<OperationsProject>(() => initial ?? {
    id: crypto.randomUUID(), name: created?.name ?? "", workflowId: created?.id ?? "", group: "开发服务", favorite: false, color: "teal", icon: "boxes",
    environment: props.environment ?? "local", ports: [], services: [], url: "",
  });
  const [portText, setPortText] = useState(project.ports.join(", "));
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const workflows = props.workflows.filter(w => !matchingOfficialTemplateId(w));
  const primaryChoices = workflows.filter(w => !projects.some(p => p.workflowId === w.id && p.id !== project.id));
  const bound = new Set(projectPlans(project).flatMap(p => p.target.type === "workflow" ? [p.target.workflowId] : []));
  const suggested = projectPlans(project).length === 1 && workflowPorts(workflows.find(w => bound.has(w.id)))
    .filter(port => !project.services?.some(s => s.port === port));
  const submit = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      if (confirm && initial) await props.onRemove(initial);
      else await props.onSave(validatedProject(project, portText));
    } catch (e) { setError(String(e)); }
    finally { setSaving(false); }
  };
  return <EditorDialog title={confirm ? "移除项目" : initial ? "项目配置" : "添加项目"} busy={saving} onClose={onClose}>
    <form onSubmit={e => { e.preventDefault(); void submit(); }}>
      {confirm ? <p>从工作台移除“{initial?.name}”？关联的工作流和本地文件会保留。</p> : <>
        {!initial && !project.name && !project.workflowId && !project.launchPlans?.length &&
          <div className="ops-form-row">
            <Button type="button" disabled={saving} onClick={props.onSteps}>
              <ThemedIcon kind="workflow" size={16} classic={<Workflow size={16}/>} />管理启动步骤
            </Button>
            <Button type="button" disabled={preview || saving} onClick={props.onImport}><FolderInput size={16}/>导入启动方案</Button>
          </div>}
        <LaunchPlanEditor project={project} workflows={workflows} primaryChoices={primaryChoices} preview={preview} onChange={setProject}/>
        <label>项目名称<Input required maxLength={60} value={project.name} onChange={e => setProject({ ...project, name: e.target.value })}/></label>
        <div className="ops-form-row">
          <label>分组<Input value={project.group} onChange={e => setProject({ ...project, group: e.target.value })}/></label>
          <label>环境标签<Select aria-label="环境标签" value={project.environment ?? "local"} onValueChange={value => setProject({ ...project, environment: value as OperationsProject["environment"] })}>
            {Object.entries(ENVIRONMENTS).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </Select></label>
        </div>
        <details open={props.checks || undefined}>
          <summary>访问地址与服务检查</summary>
          <label>访问地址<Input type="url" value={project.url ?? ""} onChange={e => setProject({ ...project, url: e.target.value })} placeholder="https://"/></label>
          <label>额外检查端口<Input value={portText} onChange={e => setPortText(e.target.value)} placeholder="5173, 8888"/></label>
          {!portText && suggested && suggested.length > 0 && suggested.length <= 8 &&
            <Button type="button" onClick={() => setPortText(suggested.join(", "))}>使用工作流检查端口 · {suggested.join(", ")}</Button>}
          <ServiceEditor project={project} workflows={workflows} onChange={services => setProject({ ...project, services })}/>
        </details>
      </>}
      {error && <p className="ops-error" role="alert">{error}</p>}
      <footer>
        {initial && !confirm && <Button variant="danger" type="button" className="ops-remove" disabled={saving || !props.canRemove}
          onClick={() => setConfirm(true)}><Trash2 size={15}/>移除项目</Button>}
        <Button type="button" disabled={saving} onClick={confirm ? () => setConfirm(false) : onClose}>取消</Button>
        <Button variant={confirm ? "danger" : "primary"} type="submit" disabled={saving || (confirm && !props.canRemove)}>
          {saving ? "保存中…" : confirm ? "确认移除" : "保存"}
        </Button>
      </footer>
    </form>
  </EditorDialog>;
}
