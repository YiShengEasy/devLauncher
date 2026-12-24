import { t as tr } from "../i18n";
import type { BuiltinManifest } from "@/builtins/types";
import { catalogFeature, isBuiltinFeature } from "@/builtins/catalog";
import type { OperationsProject } from "@/operations/model";
import { actionDisplayName, type Action, type BuiltinFeature, type KeyboardConfig, type KeyId } from "@/types/actions";
import type { RecentAction } from "./recentActions";

export type LauncherActionSource = "keyboard" | "builtin" | "project" | "plugin" | "file" | "clipboard" | "memory";
export type LauncherActionKind = "execute-action" | "toggle-builtin" | "open-project" | "open-file" | "copy-entry" | "copy-command";

export interface RecentProject {
  projectId: string;
  startedAt: number;
}

export interface RecentFailure extends RecentProject {
  runId: string;
}

export interface LauncherActionRecord {
  id: string;
  title: string;
  subtitle?: string;
  source: LauncherActionSource;
  actionKind: LauncherActionKind;
  action?: Action;
  builtinFeature?: BuiltinFeature;
  projectId?: string;
  fileId?: number;
  restrictedFile?: boolean;
  clipboardId?: string;
  copyValue?: string;
  planId?: string;
  planName?: string;
  planOptions?: { id: string; name: string; terms: string[] }[];
  launchWorkflowIds?: string[];
  launchNames?: string[];
  runId?: string;
  favorite?: boolean;
  bindings?: string[];
  keywords: string[];
  pageName?: string;
  keyId?: KeyId;
  lastUsedAt?: number;
}

export interface LauncherSearchResult {
  record: LauncherActionRecord;
  score: number;
}

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

function unique(values: Array<string | number | undefined | null>): string[] {
  return Array.from(new Set(values.map((value) => normalize(String(value ?? ""))).filter(Boolean)));
}

function actionKeywords(action: Action): string[] {
  const base: Array<string | number | undefined> = [action.type, actionDisplayName(action)];

  if (
    action.type === "app" ||
    action.type === "folder" ||
    action.type === "file" ||
    action.type === "url"
  ) {
    base.push(action.target);
  }

  if (action.type === "ssh") {
    base.push(action.host, action.user, action.port, action.identity, action.terminal);
  }

  if (action.type === "script") {
    base.push(action.shell, action.content, action.file);
  }

  if (action.type === "system") {
    base.push(action.command);
  }

  if (action.type === "builtin") {
    base.push(action.feature);
  }

  if (action.type === "plugin") {
    base.push(action.pluginId, action.actionId);
  }

  return unique(base);
}

export function buildKeyboardActionRecords(config: KeyboardConfig | null): LauncherActionRecord[] {
  if (!config) return [];

  return config.pages.flatMap((page, pageIndex) => (
    Object.entries(page.keys).flatMap(([keyId, binding]) => {
      const action = binding?.action;
      if (!action) return [];
      const builtinFeature = action.type === "builtin" ? catalogFeature(action.feature) : undefined;
      if (action.type === "builtin" && (!builtinFeature || !isBuiltinFeature(builtinFeature))) return [];

      return [{
        id: `keyboard:${pageIndex}:${keyId}`,
        title: actionDisplayName(action),
        subtitle: `${page.name} / ${keyId}`,
        source: "keyboard" as const,
        actionKind: action.type === "builtin" ? "toggle-builtin" as const : "execute-action" as const,
        action,
        builtinFeature,
        keywords: unique([page.name, keyId, ...actionKeywords(action)]),
        pageName: page.name,
        keyId: keyId as KeyId,
      }];
    })
  ));
}

export function buildBuiltinActionRecords(manifests: BuiltinManifest[]): LauncherActionRecord[] {
  return manifests.map((manifest) => ({
    id: `builtin:${manifest.id}`,
    title: manifest.name,
    subtitle: manifest.description,
    source: "builtin",
    actionKind: "toggle-builtin",
    builtinFeature: manifest.id as BuiltinFeature,
    keywords: unique([manifest.id, manifest.name, manifest.description, ...(manifest.keywords ?? [])]),
  }));
}

const ENVIRONMENTS = { local: tr("本地", "Local"), test: tr("测试", "Test"), production: tr("生产", "Production") };

export function buildProjectActionRecords(projects: OperationsProject[], config: Pick<KeyboardConfig, "workflows"> | null): LauncherActionRecord[] {
  const workflows = new Map(config?.workflows?.map(w => [w.id, w.name]));
  return projects.map(project => {
    const env = project.environment ?? "local";
    const plans = project.launchPlans ?? [];
    const services = project.services ?? [];
    const ports = [...new Set([...project.ports, ...services.map(s => s.port)])];
    const subtitle = [ENVIRONMENTS[env], project.group, plans.map(p => p.name).join(" / "), ports.join(", ")];
    const serviceNames = services.map(s => s.name);
    const frontAndBack = serviceNames.some(s => s.includes("前端")) && serviceNames.some(s => s.includes("后端"));
    // IDs are case-sensitive. Only startup targets belong to the project.
    const launchWorkflowIds = [...new Set([
      project.workflowId,
      ...plans.flatMap(({ target }) => target.type === "workflow" ? [target.workflowId] : []),
    ].filter(Boolean))];
    const launchNames = unique([
      frontAndBack ? `${project.name} 前后端` : undefined,
      ...launchWorkflowIds.map(id => workflows.get(id)),
    ]);
    return {
      id: `project:${project.id}`,
      projectId: project.id,
      planOptions: plans.map(({ id, name, target }) => ({
        id, name,
        terms: unique([name, target.type === "local" ? target.plan : undefined])
          .flatMap(label => label.split(/[\s·]+/)),
      })),
      launchWorkflowIds,
      launchNames,
      favorite: project.favorite,
      source: "project",
      actionKind: "open-project",
      title: project.name,
      subtitle: subtitle.filter(Boolean).join(" · "),
      keywords: unique([
        project.name, project.group, env, ENVIRONMENTS[env], ...ports, ...serviceNames,
        ...launchNames,
        ...plans.flatMap(({ name, target }) => {
          if (target.type === "workflow") return [name];
          if (target.type === "task") return [name, target.taskName];
          return [name, target.profile, target.plan];
        }),
      ]),
    };
  });
}

// Only the search catalog is folded. Physical shortcuts still execute their
// original action, and shared workflows have no unambiguous project to open.
export function mergeActionRecords(
  catalog: LauncherActionRecord[], bindings: LauncherActionRecord[], recent: RecentAction[],
): LauncherActionRecord[] {
  const records = new Map(catalog.map(item => [item.id, item]));
  const projectByWorkflow = new Map<string, string | null>();
  const recentById = new Map(recent.map(item => [item.id, item]));
  const lastUse = (item: LauncherActionRecord) => {
    const match = recentById.get(item.id);
    if (item.id === "builtin:remotedesk") {
      return Math.max(match?.lastUsedAt ?? 0, recentById.get("builtin:codexremote")?.lastUsedAt ?? 0);
    }
    if (item.source === "keyboard" && match?.title !== item.title) return 0;
    return match?.lastUsedAt ?? 0;
  };
  for (const item of records.values()) {
    for (const id of item.launchWorkflowIds ?? []) {
      projectByWorkflow.set(id, projectByWorkflow.has(id) ? null : item.id);
    }
  }
  for (const binding of bindings) {
    const action = binding.action;
    const target = action?.type === "builtin" ? `builtin:${catalogFeature(action.feature)}`
      : action?.type === "plugin" ? `plugin:${action.pluginId}:${action.actionId}`
      : action?.type === "workflow" ? projectByWorkflow.get(action.workflowId) : null;
    if (!target) {
      records.set(binding.id, binding);
      continue;
    }
    const item = records.get(target);
    if (!item) continue;
    records.set(target, {
      ...item,
      lastUsedAt: Math.max(item.lastUsedAt ?? 0, lastUse(binding)) || undefined,
      ...(item.projectId && { launchNames: unique([...(item.launchNames ?? []), binding.title]) }),
      keywords: unique([...item.keywords, ...binding.keywords, binding.subtitle]),
      bindings: [...(item.bindings ?? []), binding.subtitle ?? binding.title],
    });
  }
  return Array.from(records.values(), item => {
    const lastUsedAt = Math.max(item.lastUsedAt ?? 0, lastUse(item));
    return lastUsedAt ? { ...item, lastUsedAt } : item;
  });
}

export function defaultSearchRecords(records: LauncherActionRecord[], shortcuts: LauncherActionRecord[]) {
  const projects = records.filter(item => item.source === "project")
    .sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite) || (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
  const recent = records.filter(item => item.lastUsedAt && item.source !== "project" && !shortcuts.some(s => s.id === item.id))
    .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
  return [...projects, ...recent];
}

function scoreRecord(record: LauncherActionRecord, query: string): number {
  const q = normalize(query);

  if (!q) {
    const recentScore = record.lastUsedAt ? 200 : 0;
    const builtinScore = record.source === "builtin" ? 100 : 0;
    return recentScore + builtinScore;
  }

  const title = normalize(record.title);
  const haystack = unique([record.title, record.subtitle ?? "", ...record.keywords]);

  if (title === q) return 1000;
  // Prefer opening the project over executing a matching launch binding.
  if (record.launchNames?.includes(q)) return 990;
  if (title.startsWith(q)) return 850;
  if (record.launchNames?.some(name => name.startsWith(q))) return 840;
  if (haystack.some((item) => item === q)) return 760;
  if (haystack.some((item) => item.startsWith(q))) return 620;
  if (haystack.some((item) => item.includes(q))) return 420;
  // A "page / key" shortcut must match as one phrase, not as loose tokens.
  if (/\s\/\s/.test(q)) return 0;
  const terms = q.split(/\s+/);
  if (terms.length > 1 && terms.every(term => haystack.some(item => item.includes(term)))) return 400;

  const chars = q.split("");
  const fuzzy = haystack.some((item) => {
    let pos = 0;

    for (const char of item) {
      if (char === chars[pos]) pos += 1;
      if (pos === chars.length) return true;
    }

    return false;
  });

  return fuzzy ? 180 : 0;
}

function matchProjectPlan(record: LauncherActionRecord, query: string): LauncherActionRecord {
  if (!record.planOptions?.length || record.runId) return record;
  // Require a project-name term and a separate, exact plan term. A partial
  // keyword match is still useful for ranking, but shouldn't choose a plan.
  const title = normalize(record.title);
  const terms = normalize(query).split(/[\s·]+/).filter(Boolean);
  const planTerms = terms.filter(term => !title.includes(term));
  if (!planTerms.length || planTerms.length === terms.length) return record;
  const matches = record.planOptions.filter(plan =>
    planTerms.every(term => plan.terms.some(word => word.includes(term))));
  if (matches.length !== 1 || !planTerms.every(term => matches[0].terms.includes(term))) return record;
  const { id, name } = matches[0];
  return { ...record, planId: id, planName: name, subtitle: tr(`启动方案 · ${name}`, `Launch plan · ${name}`) };
}

export function searchActionRecords(
  records: LauncherActionRecord[],
  query: string,
  limit = 12,
): LauncherSearchResult[] {
  const results = records
    .map((record) => {
      const score = scoreRecord(record, query);
      // Never let a recent unrelated command become the Enter target.
      const boost = record.source === "project" ? 50 : record.lastUsedAt ? 30 : 0;
      return { record, score: score ? score + boost : 0 };
    })
    .filter((item) => item.score > 0);
  // Resolve before truncation so a hidden second project still counts.
  // A dependent project's plan may mention the requested project's name.
  const terms = normalize(query).split(/[\s·]+/).filter(Boolean);
  const projects = results.filter(({ record }) => record.projectId &&
    terms.some(term => normalize(record.title).includes(term)));
  if (projects.length === 1) {
    const item = projects[0];
    item.record = matchProjectPlan(item.record, query);
    if (item.record.planId) item.score = Math.max(item.score, 980);
  }
  return results
    .sort((a, b) => b.score - a.score || a.record.title.localeCompare(b.record.title))
    .slice(0, limit);
}

// Match a separate filter at either end so titles such as “部署失败重试” stay searchable.
export function failureSearchTerm(query: string): string | undefined {
  const words = query.trim().split(/\s+/);
  const filter = /^(?:最近)?(?:启动|运行)?失败(?:记录)?$/;
  if (filter.test(words[0])) return words.slice(1).join(" ");
  if (filter.test(words[words.length - 1])) return words.slice(0, -1).join(" ");
  return undefined;
}

export function searchRecentFailures(
  records: LauncherActionRecord[], failures: RecentFailure[], query: string,
): LauncherActionRecord[] {
  const term = failureSearchTerm(query);
  if (term === undefined) return [];
  const projects = new Map(records.filter(item => item.projectId).map(item => [item.projectId, item]));
  return failures.flatMap(({ projectId, runId, startedAt }) => {
    const project = projects.get(projectId);
    if (!project || (term && !scoreRecord(project, term))) return [];
    return [{
      ...project, id: `failure:${projectId}:${runId}`, runId,
      planId: undefined, planName: undefined,
      subtitle: `${new Date(startedAt).toLocaleString()} · ${runId}`,
    }];
  });
}

export const recentFilters = ["最近文件", "最近项目", "最近失败", "剪贴记录", "常用命令"] as const;
export type RecentFilter = typeof recentFilters[number];

const englishFilters: Record<RecentFilter, string> = {
  最近文件: "Recent files", 最近项目: "Recent projects", 最近失败: "Recent failures",
  剪贴记录: "Clipboard history", 常用命令: "Commands",
};
export function filterLabel(filter: RecentFilter) {
  return tr(filter, englishFilters[filter]);
}

export function recentSearchFilter(query: string): { filter: RecentFilter; term: string } | undefined {
  const text = query.trim();
  if (/^(文件|file)[：:]/i.test(text)) return undefined;
  // Plain tool names still open their windows. Clipboard content must be
  // requested explicitly and never appear from a trailing keyword match.
  const prefix = /^(剪贴板|剪切板|clip|命令|cmd)[：:]\s*/i.exec(text);
  if (prefix) return {
    filter: /^(命令|cmd)$/i.test(prefix[1]) ? "常用命令" : "剪贴记录",
    term: text.slice(prefix[0].length),
  };
  // Leave filenames and action names such as 最近文件整理 intact.
  for (const filter of recentFilters) {
    const alias = englishFilters[filter];
    if (text.toLowerCase().startsWith(alias.toLowerCase())) {
      const rest = text.slice(alias.length);
      if (!rest || /^[：:\s]/.test(rest)) return { filter, term: rest.replace(/^[：:\s]+/, "") };
    }
    if (text === filter) return { filter, term: "" };
    if (text.startsWith(filter) && /^[：:\s]/.test(text.slice(filter.length))) {
      return { filter, term: text.slice(filter.length).replace(/^[：:\s]+/, "") };
    }
  }
  for (const filter of recentFilters) {
    if (filter !== "剪贴记录" && filter !== "常用命令" && text.endsWith(" " + filter)) {
      return { filter, term: text.slice(0, -filter.length).trim() };
    }
  }
  const failure = failureSearchTerm(text);
  if (failure !== undefined) return { filter: "最近失败", term: failure };
}

export function activityTime(ms: number) {
  return new Date(ms).toLocaleString(tr("zh-CN", "en-US"), {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

export function searchRecentProjects(
  records: LauncherActionRecord[], runs: RecentProject[], term: string,
): LauncherActionRecord[] {
  const started = new Map(runs.map(run => [run.projectId, run.startedAt]));
  const projects = records.filter(item => item.source === "project");
  // Resolve aliases and plan ambiguities against all projects before reducing to recent ones.
  const matches = term ? searchActionRecords(projects, term, projects.length).map(item => item.record) : projects;
  return matches.flatMap(item => {
    if (!item.projectId) return [];
    const run = started.get(item.projectId) ?? 0;
    const opened = item.lastUsedAt ?? 0;
    const lastUsedAt = Math.max(run, opened);
    if (!lastUsedAt) return [];
    const time = (run >= opened ? tr("运行 ", "Run ") : tr("打开 ", "Open ")) + activityTime(lastUsedAt);
    return [{ ...item, lastUsedAt, subtitle: [time, item.subtitle].filter(Boolean).join(" · ") }];
  }).sort((a, b) => b.lastUsedAt - a.lastUsedAt);
}
