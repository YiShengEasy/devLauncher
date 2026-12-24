import { t as tr } from "../i18n";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { Button, Input, Select } from "@/components/ui/controls";
import { useMemo, useRef, useState } from "react";
import { Plus, Search } from "lucide-react";
import { buildProjectActionRecords, searchActionRecords } from "@/launcher/actionIndex";
import type { WorkflowDefinition } from "@/types/actions";
import { ProjectIcon } from "./ProjectIcon";
import { serviceState, STATE_LABELS, type OperationsProject, type OperationsStatus } from "./model";
import { runTitle } from "./launchPlans";

export const ENVIRONMENTS = { local: tr("本地", "Local"), test: tr("测试", "Test"), production: tr("生产", "Production") };
type Environment = keyof typeof ENVIRONMENTS;
interface Props {
  projects: OperationsProject[];
  statuses: OperationsStatus[];
  workflows: WorkflowDefinition[];
  selected?: string;
  loading: boolean;
  locked: boolean;
  onSelect: (id: string, planId?: string) => void;
  onAdd: (env: Environment) => void;
}

export function ProjectList({ projects, statuses, workflows, selected, loading, locked, onSelect, onAdd }: Props) {
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [environment, setEnvironment] = useState<Environment | "all">("all");
  const [filter, setFilter] = useState("all");
  const searchable = useMemo(() => buildProjectActionRecords(projects, { workflows }).map((record, i) => {
    const p = projects[i];
    const paths = [p.localDirectory, ...(p.launchPlans ?? []).map(plan =>
      plan.target.type === "local" ? plan.target.config : undefined)];
    return { ...record, keywords: [...record.keywords, ...paths.filter((path): path is string => Boolean(path))] };
  }), [projects, workflows]);
  const byId = new Map(projects.map(p => [p.id, p]));
  const statusById = new Map(statuses.map(s => [s.projectId, s]));
  const matches = query.trim() ? searchActionRecords(searchable, query, searchable.length) : undefined;
  const matchesById = new Map(matches?.map(({ record }) => [record.projectId, record]));
  const results = matches?.flatMap(r => byId.get(r.record.projectId!) ?? []) ?? projects;
  const select = (id: string) => onSelect(id, matchesById.get(id)?.planId);
  const scoped = results.filter(p => environment === "all" || (p.environment ?? "local") === environment);
  const counts = { all: scoped.length, running: 0, unhealthy: 0, starting: 0, stopped: 0, completed: 0, unknown: 0 };
  const groups = new Map<string, OperationsProject[]>([[tr("收藏项目", "Favorite projects"), []]]);
  for (const p of scoped) {
    const state = serviceState(statusById.get(p.id));
    counts[state]++;
    if (filter !== "all" && state !== filter) continue;
    const name = query.trim() ? tr("搜索结果", "Results") : p.favorite ? tr("收藏项目", "Favorite projects") : p.group;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(p);
  }
  const sections = [...groups].filter(([,items]) => items.length);
  return <aside inert={locked} aria-label={tr("项目列表", "Projects")} className="ops-sidebar">
    <div className="ops-sidebar-actions">
      <label className="ops-search"><ThemedIcon kind="search" size={15} classic={<Search size={15}/>} /><Input ref={search} density="plain" aria-label={tr("搜索项目或工作流", "Search projects or workflows")} type="search"
        placeholder={tr("项目、方案或端口", "Search projects")} value={query} onChange={e => setQuery(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && sections.length) select(sections[0][1][0].id);
          if (e.key === "Escape" && query) { e.stopPropagation(); setQuery(""); }
        }}/></label>
      <Button aria-label={tr("添加项目", "Add project")} title={tr("添加项目", "Add project")} disabled={loading}
        onClick={() => onAdd(environment === "all" ? "local" : environment)}><Plus size={17}/></Button>
    </div>
    <div className="ops-sidebar-filters">
      <div className="ops-environments" role="group" aria-label={tr("按环境筛选", "Filter by environment")}>
        {(["all", "local", "test", "production"] as const).map(value => {
          const label = value === "all" ? tr("全部环境", "All environments") : ENVIRONMENTS[value];
          return <Button key={value} density="compact" variant="plain" aria-label={label} title={label}
            aria-pressed={value === environment} onClick={() => setEnvironment(value)}>
            {value === "all" ? tr("全部", "All") : value === "production" ? tr("生产", "Prod") : label}
          </Button>;
        })}
      </div>
      <Select density="compact" aria-label={tr("按状态筛选", "Filter by status")} value={filter} onValueChange={setFilter}>
        {Object.entries({ all: tr("全部状态", "All statuses"), ...STATE_LABELS }).map(([value, name]) =>
          <option key={value} value={value}>{name} · {counts[value as keyof typeof counts]}</option>)}
      </Select>
    </div>
    <div className="ops-project-list">
      {!loading && projects.length > 0 && !sections.length && <div className="ops-no-results">
        <p role="status">{tr("没有匹配的项目", "No matching projects")}</p>
        <Button density="compact" onClick={() => {
          setQuery("");
          setEnvironment("all");
          setFilter("all");
          search.current?.focus();
        }}>{tr("清除筛选", "Clear filters")}</Button>
      </div>}
      {sections.map(([name, items]) => <section key={name}>
        <h2>{name} <small>{items.length}</small></h2>
        {items.map(item => {
          const status = statusById.get(item.id);
          const state = serviceState(status);
          const plan = status?.activeRunId && status.run ? runTitle(status.run)
            : item.launchPlans?.find(p => p.id === (status?.nextPlanId ?? item.defaultPlanId))?.name;
          const environment = ENVIRONMENTS[item.environment ?? "local"];
          const label = !plan || plan === item.name || plan === environment ? environment
            : plan.startsWith(environment + " · ") ? plan : environment + " · " + plan;
          const matchedPlan = matchesById.get(item.id)?.planName;
          return <Button variant="plain" key={item.id} aria-current={item.id === selected ? "true" : undefined} onClick={() => select(item.id)}>
            <ProjectIcon project={item} small />
            <span><strong>{item.name}</strong><small>{matchedPlan ? tr("方案 · ", "Plan · ") + matchedPlan : label + " · " + STATE_LABELS[state]}</small></span>
            <i aria-hidden="true" className={"ops-dot " + state}/>
          </Button>;
        })}
      </section>)}
    </div>
  </aside>;
}
