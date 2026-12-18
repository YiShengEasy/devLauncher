import { invoke } from "@tauri-apps/api/core";
import { projectPlans, type LaunchPlan } from "./launchPlans";
import { validateHealth, type OperationsProject, type OperationsService } from "./model";

export interface LocalPlan {
  profile: string;
  plan: string;
  catalog: string;
  digest: string;
  root: string;
  note: string;
  configFile: string | null;
  configEnv: string | null;
  selectable: boolean;
  extensions: string[];
  services: {
    name: string;
    stepId: string;
    worktree: string;
    ports: number[];
    healthPath: string | null;
    command: string;
    nativeIni?: boolean;
    issues?: string[];
    reuse: boolean;
  }[];
}

interface ImportOptions {
  existing?: OperationsProject;
  projectName: string;
  planName: string;
  config: string | null;
  replaceId?: string;
  confirmProduction?: boolean;
}

const normalized = (value: string) => value.trim().toLowerCase();

export function sameLocalSource({ target }: LaunchPlan, source: LocalPlan): boolean {
  return target.type === "local" && target.catalog === source.catalog
    && target.profile === source.profile && target.plan === source.plan;
}

export async function currentLocalSource(plan: LaunchPlan) {
  const { target } = plan;
  if (target.type !== "local") throw new Error("本机方案不存在");
  const { catalog, profile, plan: name, digest } = target;
  const source = await invoke<LocalPlan>("local_launch_inspect", { catalog, profile, plan: name, digest });
  if (!source?.digest || !sameLocalSource(plan, source) || source.digest !== target.digest) throw new Error("此启动方案已变更，请重新导入并核对。");
  return source;
}

export interface LocalConfigFile {
  projectId: string;
  planId: string;
  root: string;
  path: string;
}

/** Local catalog paths use macOS semantics. ProjectFiles takes only root-relative paths. */
export function localConfigFile(project: OperationsProject, plan: LaunchPlan, source: LocalPlan): LocalConfigFile | undefined {
  const { target } = plan;
  const { root } = source;
  if (target.type !== "local" || !sameLocalSource(plan, source) || !source.digest || target.digest !== source.digest
      || !root.startsWith("/") || root === "/" || project.localDirectory !== root) return;
  const file = target.config ?? source.configFile;
  if (!file || file.startsWith("~") || /[\\\u0000-\u001f]/.test(file)) return;
  if (target.config != null && (!source.selectable || !file.startsWith("/"))) return;
  if (file.startsWith("/") && !file.startsWith(root + "/")) return;
  const path = file.startsWith("/") ? file.slice(root.length + 1) : file;
  const parts = path.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) return;
  const name = parts[parts.length - 1].toLowerCase();
  if (!/^\.env(?:$|[.-])/.test(name) && !/\.(yaml|yml|jsonc?|toml|ini|properties)$/.test(name)) return;
  if (source.extensions.length && !source.extensions.some(ext => name.endsWith("." + ext.replace(/^\./, "").toLowerCase()))) return;
  return { projectId: project.id, planId: plan.id, root, path };
}

export function configDirectory(file: LocalConfigFile): string {
  return file.path.split("/").slice(0, -1).join("/");
}

// operations_files_list omits symlinks and refuses links in parent directories.
export function listedConfigFile(file: LocalConfigFile, entries: { path: string; directory: boolean; size: number }[]) {
  return entries.some(entry => entry.path === file.path && !entry.directory && entry.size <= 1024 * 1024);
}

export function importSuggestion(project: OperationsProject, source: LocalPlan) {
  if (project.launchPlans?.some(plan => sameLocalSource(plan, source))) return "已导入";
  if (project.localDirectory === source.root) return "同一目录";
  const compact = (s: string) => normalized(s).replace(/[\s_-]+/g, "");
  // Match "Demo 前后端" and "UWB RodSense", never sibling repositories like demo-video.
  return compact(project.name).replace(/前后端$/, "") === compact(source.profile) ? "名称相近" : "";
}

export function namedPlan(project: OperationsProject | undefined, name: string) {
  return project && projectPlans(project).find(p => normalized(p.name) === normalized(name));
}

export function validateConfig(source: LocalPlan, path: string) {
  if (!source.selectable) throw new Error("此方案使用固定配置文件");
  const root = source.root.replaceAll("\\", "/").replace(/\/+$/, "");
  const file = path.replaceAll("\\", "/");
  if (!file.startsWith(root + "/") || file.split("/").includes("..")) {
    throw new Error("请选择当前项目目录内的配置文件");
  }
  if (source.extensions.length && !source.extensions.some(ext =>
    file.toLowerCase().endsWith("." + ext.replace(/^\./, "").toLowerCase()))) {
    throw new Error(`请选择以下类型的配置文件 · ${source.extensions.join("、")}`);
  }
}

/** Only an explicitly confirmed binding to the same source may be replaced. */
export function buildLocalImport(source: LocalPlan, options: ImportOptions, newId: () => string) {
  const { existing, replaceId, config } = options;
  const name = options.planName.trim();
  const projectName = existing?.name ?? options.projectName.trim();
  if (!projectName || !name) throw new Error("请填写项目名称和方案名称");
  if (existing?.environment === "production" && !options.confirmProduction) {
    throw new Error("请确认将此方案绑定到生产分组项目");
  }
  const matched = namedPlan(existing, name);
  if (matched && !sameLocalSource(matched, source)) throw new Error("已有其他方案使用此名称，请更换方案名称");
  if (matched?.id !== replaceId) throw new Error("请核对并确认要更新的本机方案");
  if (config !== null) validateConfig(source, config);

  const planId = matched?.id ?? newId();
  const { profile, plan, catalog, digest } = source;
  const binding: LaunchPlan = {
    id: planId, name, target: { type: "local", profile, plan, catalog, digest, config },
  };
  const plans = existing?.launchPlans ?? [];
  if (!matched && plans.length >= 32) throw new Error("每个项目最多绑定 32 个启动方案");
  const launchPlans = matched ? plans.map(p => p.id === planId ? binding : p) : [...plans, binding];

  const prior = existing?.services ?? [];
  const retained = prior.filter(s => s.launch?.planId !== planId);
  const ports = new Set<number>();
  const imported = source.services.flatMap(service => {
    if (!service.ports.length) throw new Error(`${service.name} 缺少检查端口`);
    return service.ports.map((port, index): OperationsService => {
      if (!Number.isInteger(port) || port <= 0 || port > 65535 || ports.has(port)) {
        throw new Error(`清单中的端口无效或重复 · ${port}`);
      }
      if (retained.some(s => s.checkOnly && s.port === port)) {
        throw new Error(`端口 ${port} 已用于外部依赖检查，请核对项目或选择新建项目`);
      }
      ports.add(port);
      const old = prior.find(s => s.launch?.planId === planId && s.launch.stepId === service.stepId && s.port === port);
      const health = index === 0 && service.healthPath
        ? { protocol: "http" as const, path: service.healthPath, expectedStatus: 200, timeoutMs: 2000 }
        : null;
      validateHealth(health);
      return {
        id: old?.id ?? newId(), name: service.name, port, url: old?.url ?? "", health,
        launch: { planId, stepId: service.stepId, worktree: service.worktree },
      };
    });
  });
  if (!imported.length) throw new Error("此方案没有可导入的服务");
  const services = [...retained, ...imported];
  if (services.length > 8) throw new Error("导入后超过项目的 8 条服务检查上限，请精简检查或新建项目");
  const project: OperationsProject = existing ? { ...existing, launchPlans, services } : {
    id: newId(), name: projectName, localDirectory: source.root, environment: "local",
    group: "开发服务", favorite: false, color: "teal", icon: "boxes",
    workflowId: "", ports: [], defaultPlanId: planId, launchPlans, services,
  };
  return { project, planId };
}
