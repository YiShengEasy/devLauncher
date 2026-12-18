import { wrapPanelTab } from "./panelFocus";
import { DependencyHelp } from "@/components/DependencyHelp";
import { isMacPlatform } from "@/platform/shortcuts";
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

const envLabel = { local: "本地", test: "测试", production: "生产" };

export function LocalLaunchImport({ projects, onClose, onImport }: Props) {
  const [catalog, setCatalog] = useState<string | null>(null);
  const [plans, setPlans] = useState<LocalPlan[]>([]);
  const [pythonHint, setPythonHint] = useState("");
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
    setPythonHint("");
    setPlans([]);
    try {
      const list = await invoke<LocalPlan[]>("local_launch_catalog", { catalog: path });
      if (token !== request.current) return;
      if (!list.length) throw new Error("清单中没有可导入的启动方案");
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

  // Reading a catalog needs no interpreter. Check only after it contains a usable plan.
  useEffect(() => {
    if (!plans.length || !isMacPlatform()) return;
    let generation = 0;
    const check = async () => {
      const current = ++generation;
      try {
        const rows = await invoke<{ id: string; state: string; detail: string }[]>("check_environment", { scope: "python" });
        const python = rows.find(row => row.id === "python");
        if (current === generation) setPythonHint(python && python.state !== "ready" ? python.detail : "");
      } catch {
        if (current === generation) setPythonHint("");
      }
    };
    void check();
    window.addEventListener("focus", check);
    return () => { ++generation; window.removeEventListener("focus", check); };
  }, [plans]);

  async function chooseFile(kind: "catalog" | "config") {
    const token = request.current;
    const isCatalog = kind === "catalog";
    const extensions = isCatalog ? ["json"] : source.extensions.map(ext => ext.replace(/^\./, ""));
    try {
      const path = await open({
        title: isCatalog ? "选择 profiles.local.json" : "选择项目内的配置文件",
        defaultPath: isCatalog ? undefined : source.root,
        multiple: false, directory: false,
        filters: extensions.length ? [{ name: isCatalog ? "启动清单" : "配置文件", extensions }] : undefined,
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
      if (projectId && !existing) throw new Error("目标项目已变更，请重新选择");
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
        <h2 id="local-launch-title">导入本机启动方案</h2>
        <Button type="button" autoFocus disabled={saving} onClick={() => void chooseFile("catalog")}>
          <FolderOpen size={15} />选择清单
        </Button>
        <Button type="button" disabled={loading || saving} title="重新读取清单" aria-label="重新读取清单"
          onClick={() => void readCatalog(catalog)}><RefreshCw size={15} /></Button>
      </header>
      <div className="local-launch-body" inert={saving}>
        {loading && <p role="status">正在读取本机启动清单…</p>}
        {!loading && !source && <p>请选择本机的 <code>profiles.local.json</code> 文件。</p>}
        {source && <>
          {pythonHint && <p role="status">启动时需要 Python 3.10+（{pythonHint}）。可先导入方案。<DependencyHelp id="python" /></p>}
          <div className="ops-form-row">
            <label>清单中的方案
              <Select aria-label="清单中的方案" value={index} onValueChange={value => chooseSource(plans, Number(value))}>
                {plans.map((p, i) => <option key={i} value={i}>{p.profile} / {p.plan}</option>)}
              </Select>
            </label>
            <label>导入到
              <Select aria-label="导入到" value={projectId} onValueChange={value => chooseTarget(source, projects.find(p => p.id === value))}>
                <option value="">新建本地项目</option>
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
            {!existing && <label>项目名称
              <Input required maxLength={60} value={projectName} onChange={e => setProjectName(e.target.value)} />
            </label>}
            <label>方案名称
              <Input required maxLength={50} value={planName} onChange={e => {
                setPlanName(e.target.value); setReplaceId(undefined); setError("");
              }} />
            </label>
            {existing && <p className="local-launch-context">保留原工作流、默认方案及其他检查</p>}
          </div>
          {!existing && projects.some(p => importSuggestion(p, source)) &&
            <p>已有匹配项目，可在“导入到”中选择并保留原有配置。</p>}
          {source.note && <p>{source.note}</p>}
          <dl>
            <dt>清单</dt><dd>{source.catalog}</dd>
            <dt>项目目录</dt><dd>{source.root}</dd>
            {existing?.localDirectory && existing.localDirectory !== source.root && <>
              <dt>原目录</dt><dd className="local-launch-warning">{existing.localDirectory} · 目录不同，请确认项目和工作树</dd>
            </>}
            <dt>配置文件</dt>
            <dd>{selectedFile ?? "由启动命令决定"}{source.configEnv && <span> · 变量 {source.configEnv}</span>}
              {source.selectable && <Button density="compact" type="button" onClick={() => void chooseFile("config")}>选择文件</Button>}
              {config && <Button density="compact" type="button" onClick={() => {
                setConfig(null); setReplaceId(undefined); setError("");
              }}>恢复默认</Button>}
            </dd>
          </dl>
          <ol aria-label="服务和检查">
            {source.services.map(service => <li key={service.stepId}>
              <strong>{service.name}</strong>
              <span>{service.ports.map((port, i) => i === 0 && service.healthPath
                ? `HTTP :${port}${service.healthPath} → 200` : `TCP :${port}`).join(" · ")}</span>
              <span>工作树 · {service.worktree}</span>
              {service.reuse && !config && <span>可复用同一目录、接口身份一致的服务，实际配置需另行核实。</span>}
              <code>{service.command.replaceAll("{config}", () => selectedFile ?? "{config}")}</code>
            </li>)}
          </ol>
          {collision && (canUpdate
            ? <label className="ops-check-label"><Input type="checkbox" checked={replaceId === collision.id}
                onChange={e => setReplaceId(e.target.checked ? collision.id : undefined)} />
              更新同来源的“{collision.name}”及其服务检查。另存请更换方案名称。
            </label>
            : <p className="ops-error" role="alert">名称已被其他方案使用，请更换方案名称。</p>)}
          {production && <label className="ops-check-label local-launch-warning">
            <Input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
            确认绑定到生产分组中的“{existing.name}”
          </label>}
        </>}
      </div>
      {error && <p role="alert" className="ops-error">{error}</p>}
      <footer>
        <span>仅保存方案，不执行命令</span>
        <Button type="button" disabled={saving} onClick={onClose}>取消</Button>
        <Button variant="primary" type="submit" disabled={loading || saving || !source || (production && !confirmed)
          || Boolean(collision && (!canUpdate || replaceId !== collision.id))}>
          {saving ? "保存中…" : canUpdate ? "更新方案" : existing ? "添加方案" : "新建并导入"}
        </Button>
      </footer>
    </form>
  </div>;
}
