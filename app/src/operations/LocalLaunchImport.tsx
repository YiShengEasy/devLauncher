import { t as tr } from "../i18n";
import { wrapPanelTab } from "./panelFocus";
import { Button, Input, Select, isSelectPopupTarget } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderOpen, RefreshCw } from "lucide-react";
import type { OperationsProject } from "./model";
import {
  buildLocalImport, importSuggestion, namedPlan, sameLocalSource, validateConfig, type LocalPlan,
} from "./localLaunch";
import "./localLaunch.css";

interface Props {
  projects: OperationsProject[];
  onClose: () => void;
  onImport: (project: OperationsProject, planId: string) => Promise<void>;
}

const envLabel = { local: tr("本地", "Local"), test: tr("测试", "Test"), production: tr("生产", "Production") };

export function LocalLaunchImport({ projects, onClose, onImport }: Props) {
  const [catalog, setCatalog] = useState<string | null>(null);
  const [plans, setPlans] = useState<LocalPlan[]>([]);
  const [index, setIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [projectId, setProjectId] = useState("");
  const [projectName, setProjectName] = useState("");
  const [planName, setPlanName] = useState("");
  const [config, setConfig] = useState<string | null>(null);
  const [replaceId, setReplaceId] = useState<string>();
  const [confirmed, setConfirmed] = useState(false);
  const request = useRef(0);
  const savingRef = useRef(false);
  const source = plans[index];
  const existing = projects.find(p => p.id === projectId);
  const collision = namedPlan(existing, planName);
  const canUpdate = collision && source && sameLocalSource(collision, source);
  const production = existing?.environment === "production";
  const selectedFile = config ?? source?.configFile;

  function chooseTarget(next: LocalPlan, project?: OperationsProject) {
    const matches = project?.launchPlans?.filter(p => sameLocalSource(p, next)) ?? [];
    const previous = matches.length === 1 ? matches[0] : undefined;
    setProjectId(project?.id ?? "");
    setPlanName(previous?.name ?? next.plan);
    setConfig(previous?.target.type === "local" ? previous.target.config ?? null : null);
    setReplaceId(undefined);
    setConfirmed(false);
    setError("");
  }

  function chooseSource(list: LocalPlan[], i: number) {
    setIndex(i);
    setProjectName(list[i].profile);
    chooseTarget(list[i]);
  }

  async function readCatalog(path: string | null) {
    const token = ++request.current;
    setCatalog(path);
    setLoading(true);
    setError("");
    setPlans([]);
    try {
      const list = await invoke<LocalPlan[]>("local_launch_catalog", { catalog: path });
      if (token !== request.current) return;
      if (!list.length) throw new Error(tr("清单中没有可导入的启动方案", "No plans to import"));
      setPlans(list);
      chooseSource(list, 0);
    } catch (reason) {
      if (token === request.current) setError(String(reason));
    } finally {
      if (token === request.current) setLoading(false);
    }
  }

  useEffect(() => {
    void readCatalog(null);
    return () => { ++request.current; };
  }, []);

  async function chooseFile(kind: "catalog" | "config") {
    const token = request.current;
    const isCatalog = kind === "catalog";
    const extensions = isCatalog ? ["json"] : source.extensions.map(ext => ext.replace(/^\./, ""));
    try {
      const path = await open({
        title: isCatalog ? tr("选择 profiles.local.json", "Choose profiles.local.json") : tr("选择项目内的配置文件", "Choose project config"),
        defaultPath: isCatalog ? undefined : source.root,
        multiple: false, directory: false,
        filters: extensions.length ? [{ name: isCatalog ? tr("启动清单", "Launch manifest") : tr("配置文件", "Config file"), extensions }] : undefined,
      });
      if (typeof path !== "string" || token !== request.current) return;
      if (isCatalog) return void readCatalog(path);
      validateConfig(source, path);
      setConfig(path);
      setReplaceId(undefined);
      setError("");
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function submit() {
    if (savingRef.current || loading || !source) return;
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      if (projectId && !existing) throw new Error(tr("目标项目已变更，请重新选择", "Project changed. Select again."));
      const result = buildLocalImport(source, {
        existing, projectName, planName, config, replaceId, confirmProduction: confirmed,
      }, () => crypto.randomUUID());
      await onImport(result.project, result.planId);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return <div className="ops-overlay">
    <form role="dialog" aria-modal="true" aria-labelledby="local-launch-title" className="ops-dialog local-launch"
      onSubmit={event => { event.preventDefault(); void submit(); }}
      onKeyDown={event => {
        if (isSelectPopupTarget(event.target)) return;
        if (event.key === "Escape") {
          event.stopPropagation();
          if (!savingRef.current) onClose();
        }
        wrapPanelTab(event, event.currentTarget);
      }}>
      <header>
        <h2 id="local-launch-title">{tr("导入本机启动方案", "Import local plan")}</h2>
        <Button type="button" autoFocus disabled={saving} onClick={() => void chooseFile("catalog")}>
          <FolderOpen size={15} />{tr("选择清单", "Select manifest")}
        </Button>
        <Button type="button" disabled={loading || saving} title={tr("重新读取清单", "Reload manifest")} aria-label={tr("重新读取清单", "Reload manifest")}
          onClick={() => void readCatalog(catalog)}><RefreshCw size={15} /></Button>
      </header>
      <div className="local-launch-body" inert={saving}>
        {loading && <p role="status">{tr("正在读取本机启动清单…", "Loading manifest…")}</p>}
        {!loading && !source && <p>{tr("请选择本机的", "Choose a local ")} <code>profiles.local.json</code> {tr("文件。", " file.")}</p>}
        {source && <>
          <div className="ops-form-row">
            <label>{tr("清单中的方案", "Plans")}
              <Select aria-label={tr("清单中的方案", "Plans")} value={index} onValueChange={value => chooseSource(plans, Number(value))}>
                {plans.map((p, i) => <option key={i} value={i}>{p.profile} / {p.plan}</option>)}
              </Select>
            </label>
            <label>{tr("导入到", "Import to")}
              <Select aria-label={tr("导入到", "Import to")} value={projectId} onValueChange={value => chooseTarget(source, projects.find(p => p.id === value))}>
                <option value="">{tr("新建本地项目", "New local project")}</option>
                {projects.map(project => {
                  const suggestion = importSuggestion(project, source);
                  return <option key={project.id} value={project.id}>
                    {project.name} · {envLabel[project.environment ?? "local"]} · {project.group}{suggestion && `（${suggestion}）`}
                  </option>;
                })}
              </Select>
            </label>
          </div>
          <div className="ops-form-row">
            {!existing && <label>{tr("项目名称", "Project name")}
              <Input required maxLength={60} value={projectName} onChange={e => setProjectName(e.target.value)} />
            </label>}
            <label>{tr("方案名称", "Plan name")}
              <Input required maxLength={50} value={planName} onChange={e => {
                setPlanName(e.target.value); setReplaceId(undefined); setError("");
              }} />
            </label>
            {existing && <p className="local-launch-context">{tr("保留原工作流、默认方案及其他检查", "Keep workflow, default plan and other checks")}</p>}
          </div>
          {!existing && projects.some(p => importSuggestion(p, source)) &&
            <p>{tr("已有匹配项目，可在“导入到”中选择并保留原有配置。", "Select a matching project to retain its settings.")}</p>}
          {source.note && <p>{source.note}</p>}
          <dl>
            <dt>{tr("清单", "Manifest")}</dt><dd>{source.catalog}</dd>
            <dt>{tr("项目目录", "Project folder")}</dt><dd>{source.root}</dd>
            {existing?.localDirectory && existing.localDirectory !== source.root && <>
              <dt>{tr("原目录", "Original folder")}</dt><dd className="local-launch-warning">{existing.localDirectory} {tr("· 目录不同，请确认项目和工作树", "· Different folders. Check project and worktree.")}</dd>
            </>}
            <dt>{tr("配置文件", "Config file")}</dt>
            <dd>{selectedFile ?? tr("由启动命令决定", "From launch command")}{source.configEnv && <span> {tr("· 变量", "· Variable")} {source.configEnv}</span>}
              {source.selectable && <Button density="compact" type="button" onClick={() => void chooseFile("config")}>{tr("选择文件", "Choose file")}</Button>}
              {config && <Button density="compact" type="button" onClick={() => {
                setConfig(null); setReplaceId(undefined); setError("");
              }}>{tr("恢复默认", "Reset")}</Button>}
            </dd>
          </dl>
          <ol aria-label={tr("服务和检查", "Services and checks")}>
            {source.services.map(service => <li key={service.stepId}>
              <strong>{service.name}</strong>
              <span>{service.ports.map((port, i) => i === 0 && service.healthPath
                ? `HTTP :${port}${service.healthPath} → 200` : `TCP :${port}`).join(" · ")}</span>
              <span>{tr("工作树 ·", "Worktree ·")} {service.worktree}</span>
              {service.reuse && !config && <span>{tr("可复用同一目录、接口身份一致的服务，实际配置需另行核实。", "Services with matching folders and identity can be reused. Verify settings separately.")}</span>}
              {service.nativeIni && <span>{tr("使用内置 Go 启动器，临时挂载所选 INI，保留项目原配置。", "The built-in Go launcher mounts the INI temporarily and preserves original settings.")}</span>}
              <code>{service.command.replaceAll("{config}", () => selectedFile ?? "{config}")}</code>
            </li>)}
          </ol>
          {collision && (canUpdate
            ? <label className="ops-check-label"><Input type="checkbox" checked={replaceId === collision.id}
                onChange={e => setReplaceId(e.target.checked ? collision.id : undefined)} />
              {tr("更新同来源的“", "Update “")}{collision.name}{tr("”及其服务检查。另存请更换方案名称。", "” and its checks. Rename to save separately.")}
            </label>
            : <p className="ops-error" role="alert">{tr("名称已被其他方案使用，请更换方案名称。", "Plan name taken.")}</p>)}
          {production && <label className="ops-check-label local-launch-warning">
            <Input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
            {tr("确认绑定到生产分组中的“", "Confirm production project “")}{existing.name}”
          </label>}
        </>}
      </div>
      {error && <p role="alert" className="ops-error">{error}</p>}
      <footer>
        <span>{tr("仅保存方案，不执行命令", "Save without running")}</span>
        <Button type="button" disabled={saving} onClick={onClose}>{tr("取消", "Cancel")}</Button>
        <Button variant="primary" type="submit" disabled={loading || saving || !source || (production && !confirmed)
          || Boolean(collision && (!canUpdate || replaceId !== collision.id))}>
          {saving ? tr("保存中…", "Saving…") : canUpdate ? tr("更新方案", "Update plan") : existing ? tr("添加方案", "Add plan") : tr("新建并导入", "Create and import")}
        </Button>
      </footer>
    </form>
  </div>;
}
