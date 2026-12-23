import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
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
    throw new Error(tr("访问地址仅支持不含账号密码的 HTTP/HTTPS 地址", "Enter an HTTP or HTTPS URL without credentials"));
}

function validatedProject(project: OperationsProject, portText: string) {
  if (!project.name.trim() || !nextLaunchPlan(project)) throw new Error(tr("请填写项目名称并选择启动方式", "Enter a name and select a launch method"));
  const names = projectPlans(project).map(plan => plan.name.trim().toLowerCase());
  if (names.some(name => !name) || new Set(names).size !== names.length) throw new Error(tr("请为每个环境填写不同的名称", "Use unique environment names"));
  checkUrl(project.url ?? "");
  for (const s of project.services ?? []) {
    if (!s.name.trim() || !Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new Error(tr("服务需要名称和有效端口", "Enter a service name and valid port"));
    checkUrl(s.url);
    validateHealth(s.health);
  }
  return { ...project, name: project.name.trim(), group: project.group.trim() || tr("开发服务", "Dev service"),
    services: project.services?.map(s => ({ ...s, id: s.id || crypto.randomUUID() })), ports: parsePorts(portText) };
}

interface Props {
  initial?: OperationsProject;
  directory?: string;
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
    id: crypto.randomUUID(), localDirectory: props.directory,
    name: created?.name ?? props.directory?.split(/[/\\]/).filter(Boolean).at(-1)?.slice(0, 60) ?? "",
    workflowId: created?.id ?? "", group: tr("开发服务", "Dev service"), favorite: false, color: "teal", icon: "boxes",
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
    } catch (e) { setError(nativeMessage(e)); }
    finally { setSaving(false); }
  };
  return <EditorDialog title={confirm ? tr("移除项目", "Remove project") : initial ? tr("项目配置", "Project settings") : tr("添加项目", "Add project")} busy={saving} onClose={onClose}>
    <form onSubmit={e => { e.preventDefault(); void submit(); }}>
      {confirm ? <p>{tr("从工作台移除“", "Remove “")}{initial?.name}{tr("”？关联的工作流和本地文件会保留。", "” from the workspace? Workflows and files will remain.")}</p> : <>
        {!initial && !project.name && !project.workflowId && !project.launchPlans?.length &&
          <div className="ops-form-row">
            <Button type="button" disabled={saving} onClick={props.onSteps}>
              <ThemedIcon kind="workflow" size={16} classic={<Workflow size={16}/>} />{tr("管理启动步骤", "Manage steps")}
            </Button>
            <Button type="button" disabled={preview || saving} onClick={props.onImport}><FolderInput size={16}/>{tr("导入启动方案", "Import plan")}</Button>
          </div>}
        {props.directory && <label>{tr("项目目录", "Project folder")}<Input readOnly value={props.directory}/></label>}
        <LaunchPlanEditor project={project} workflows={workflows} primaryChoices={primaryChoices} preview={preview} onChange={setProject}/>
        <label>{tr("项目名称", "Project name")}<Input required maxLength={60} value={project.name} onChange={e => setProject({ ...project, name: e.target.value })}/></label>
        <div className="ops-form-row">
          <label>{tr("分组", "Group")}<Input value={project.group} onChange={e => setProject({ ...project, group: e.target.value })}/></label>
          <label>{tr("环境标签", "Environment label")}<Select aria-label={tr("环境标签", "Environment label")} value={project.environment ?? "local"} onValueChange={value => setProject({ ...project, environment: value as OperationsProject["environment"] })}>
            {Object.entries(ENVIRONMENTS).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </Select></label>
        </div>
        <details open={props.checks || undefined}>
          <summary>{tr("访问地址与服务检查", "URL and service checks")}</summary>
          <label>{tr("访问地址", "URL")}<Input type="url" value={project.url ?? ""} onChange={e => setProject({ ...project, url: e.target.value })} placeholder="https://"/></label>
          <label>{tr("额外检查端口", "Extra ports")}<Input value={portText} onChange={e => setPortText(e.target.value)} placeholder="5173, 8888"/></label>
          {!portText && suggested && suggested.length > 0 && suggested.length <= 8 &&
            <Button type="button" onClick={() => setPortText(suggested.join(", "))}>{tr("使用工作流检查端口 ·", "Workflow ports ·")} {suggested.join(", ")}</Button>}
          <ServiceEditor project={project} workflows={workflows} onChange={services => setProject({ ...project, services })}/>
        </details>
      </>}
      {error && <p className="ops-error" role="alert">{error}</p>}
      <footer>
        {initial && !confirm && <Button variant="danger" type="button" className="ops-remove" disabled={saving || !props.canRemove}
          onClick={() => setConfirm(true)}><Trash2 size={15}/>{tr("移除项目", "Remove project")}</Button>}
        <Button type="button" disabled={saving} onClick={confirm ? () => setConfirm(false) : onClose}>{tr("取消", "Cancel")}</Button>
        <Button variant={confirm ? "danger" : "primary"} type="submit" disabled={saving || (confirm && !props.canRemove)}>
          {saving ? tr("保存中…", "Saving…") : confirm ? tr("确认移除", "Confirm removal") : tr("保存", "Save")}
        </Button>
      </footer>
    </form>
  </EditorDialog>;
}
