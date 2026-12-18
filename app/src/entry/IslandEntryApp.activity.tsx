import { t as tr } from "../i18n";
import { Button } from "@/components/ui/controls";
import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { CircleAlert, Activity } from "lucide-react";

export type ProjectTarget = { projectId: string; runId?: string } | { section: "tasks"; runId: string };
type ActivityRow = {
  projectId?: string;
  progress?: { runId: string; step: number; total: number; waiting: boolean; startedAt: number };
  name: string;
  startedAt: number;
  running: boolean;
  failedRunId?: string | null;
};

export function activityLinks(rows: ActivityRow[], now = Date.now()) {
  const sorted = [...rows].sort((a, b) => b.startedAt - a.startedAt);
  // A live workflow is actionable. Give it precedence over healthy services
  // which can keep a terminal for days, even after the workflow finished.
  const running = sorted.filter(row => row.running && (row.projectId || row.progress)).sort((a, b) =>
    (b.progress?.startedAt ?? 0) - (a.progress?.startedAt ?? 0));
  const failed = sorted.filter(row => row.projectId && row.failedRunId && row.startedAt >= now - 86_400_000);
  return [running, failed].flatMap((group, i) => {
    const latest = group[0];
    if (!latest) return [];
    const failure = i === 1;
    const progress = failure ? undefined : latest.progress;
    const label = failure ? tr("失败", "Failed") : progress ? progress.waiting ? tr("等待", "Waiting") : progress.step ? tr("执行", "Run") : tr("排队", "Queued") : tr("运行中", "Running");
    const position = progress?.total && progress.step ? ` ${progress.step}/${progress.total}` : "";
    const title = failure ? tr("查看最近失败详情：", "View latest failure: ") + latest.name
      : progress ? tr(`${latest.name} · ${label}${position} · 查看运行记录`, `${latest.name} · ${label}${position} · View history`) : tr("打开运行中的项目：", "Open running project: ") + latest.name;
    const runId = failure ? latest.failedRunId : progress?.runId;
    const target: ProjectTarget = latest.projectId
      ? { projectId: latest.projectId, ...(runId && { runId }) }
      : { section: "tasks", runId: progress!.runId };
    return [{
      label, failure, target, name: latest.name, count: group.length, position, progress: !!progress,
      title: group.length > 1 ? title + tr("（共 ", " (") + group.length + tr(" 项", " items") + (failure ? tr("失败", "Failed") : tr("运行中", "Running")) + "）" : title,
    }];
  });
}

// Only mounted while the action row is expanded. Coalesce workflow updates,
// and recheck active sessions occasionally because their terminal can exit independently.
export function watchActivity(render: (links: ReturnType<typeof activityLinks>) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let disposed = false;

  async function refresh() {
    clearTimeout(timer);
    const request = ++generation;
    if (disposed || document.hidden) return;
    try {
      const rows = await invoke<ActivityRow[]>("operations_island_activity");
      if (disposed || request !== generation) return;
      render(activityLinks(rows));
      if (rows.some(row => row.running)) timer = setTimeout(refresh, 15_000);
    } catch {
      // The other shortcuts must remain available with older hosts.
      if (!disposed && request === generation) render([]);
    }
  }
  const stop = listen("project-run-summary", () => {
    if (disposed || document.hidden) return;
    generation++;
    clearTimeout(timer);
    timer = setTimeout(refresh, 200);
  }).catch(() => undefined);
  document.addEventListener("visibilitychange", refresh);
  void refresh();
  return () => {
    disposed = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", refresh);
    void stop.then(unlisten => unlisten?.());
  };
}

export function IslandActivity({ open }: { open: (target: ProjectTarget) => void }) {
  const [links, setLinks] = useState<ReturnType<typeof activityLinks>>([]);
  useEffect(() => {
    if (isTauri()) return watchActivity(setLinks);
  }, []);
  if (!links.length) return null;
  return (
    <div className="island-activity" role="group" aria-label={tr("工作台状态", "Workspace status")}>
      {links.map(({ failure, title, target, count, name, label, position, progress }) => {
        const Icon = failure ? CircleAlert : Activity;
        return (
          <Button variant="plain" type="button" key={label} data-failure={failure} aria-label={title} title={title}
            onClick={() => open(target)}>
            <Icon size={13} aria-hidden="true" />
            {links.length === 1 && count === 1 ? <span>{name}</span> : null}
            {progress ? label + position : links.length === 1 && count === 1 ? label : `${label} ${count}`}
          </Button>
        );
      })}
    </div>
  );
}
