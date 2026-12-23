import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Boxes, ChevronLeft, ChevronRight, ExternalLink, Play, RefreshCw, Square, Star, X } from "lucide-react";
import { Button } from "@/components/ui/controls";
import { PROJECT_ICONS } from "@/operations/ProjectIcon";
import { useCardStrip } from "./island/useCardStrip";
import { t } from "@/i18n";
import { nativeMessage } from "@/nativeMessage";
import "./IslandShelf.css";
import "./IslandProjects.css";

const states = {
  stopped: t("已停止", "Stopped"), running: t("运行中", "Running"),
  starting: t("启动中", "Starting"), waiting: t("待确认", "Waiting"), failed: t("启动失败", "Failed"),
};
const environments = { local: t("本地", "Local"), test: t("测试", "Test"), production: t("生产", "Production") };
export type FavoriteProject = {
  projectId: string; name: string; revision: number; icon: string; color: string;
  environment: keyof typeof environments; state: keyof typeof states; activeRunId?: string | null;
  planId?: string | null; planName?: string | null;
};

export function projectCommand(project: FavoriteProject) {
  const { projectId, revision: expectedRevision, activeRunId, planId, state } = project;
  if (activeRunId) return { command: "operations_stop", args: { projectId, expectedRevision, expectedRunId: activeRunId } };
  if (planId && (state === "stopped" || state === "failed")) {
    return { command: "operations_prepare_environment", args: { projectId, expectedRevision, expectedPlanId: planId } };
  }
}

// A command can outlive the hover panel. Reopening it must not send the same request twice.
const pending = new Map<string, Promise<unknown>>();


export function IslandProjects({ open, close }: { open: (projectId?: string) => void; close: () => void }) {
  const [rows, setRows] = useState<FavoriteProject[]>();
  const [offline, setOffline] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(() => new Set(pending.keys()));
  const reload = useRef(() => {});
  useEffect(() => {
    let disposed = false, reading = false, dirty = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      clearTimeout(timer);
      if (disposed || document.hidden) return;
      if (reading) { dirty = true; return; }
      reading = true;
      try {
        const next = await invoke<FavoriteProject[]>("operations_island_favorites");
        if (disposed || dirty) return;
        setRows(next);
        setOffline(false);
        setBusy(new Set(pending.keys()));
      } catch {
        if (!disposed) setOffline(true);
      } finally {
        reading = false;
        if (!disposed && !document.hidden) timer = setTimeout(refresh, dirty ? 100 : 4500);
        dirty = false;
      }
    }
    function schedule() {
      clearTimeout(timer);
      if (!disposed) timer = setTimeout(refresh, 120);
    }
    reload.current = refresh;
    for (const task of pending.values()) void task.then(schedule, schedule);
    const subscriptions = ["project-run-summary", "operations-plan-selected"].map(event =>
      listen(event, schedule).catch(() => undefined));
    document.addEventListener("visibilitychange", refresh);
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      for (const sub of subscriptions) void sub.then(stop => stop?.());
    };
  }, []);

  async function run(project: FavoriteProject) {
    const request = projectCommand(project);
    if (!request || offline || pending.has(project.projectId) || busy.has(project.projectId)) return;
    setError("");
    const task = invoke(request.command, request.args);
    pending.set(project.projectId, task);
    setBusy(new Set(pending.keys()));
    try {
      await task;
    } catch (reason) {
      setError(project.name + " · " + nativeMessage(reason));
    } finally {
      pending.delete(project.projectId);
      reload.current();
    }
  }

  const rail = useCardStrip(rows?.length ?? 0);
  const title = t("收藏项目", "Favorite projects");
  return <section className="ishelf island-favorites" aria-label={title}>
    <div className="ishelf-bar">
      <Star size={14} aria-hidden /><strong>{title}</strong>
      <small role="status" title={error}>{offline ? t("状态不可用，请刷新", "Status unavailable. Refresh.") :
        error || rows?.length}</small>
      <Button variant="plain" aria-label={t("刷新项目", "Refresh projects")} onClick={() => { setError(""); reload.current(); }}><RefreshCw size={13}/></Button>
      <Button variant="plain" onClick={() => open()}>{t("工作台", "Workspace")}<ExternalLink size={13}/></Button>
      {(rail.edges.prev || rail.edges.next) && <>
        <Button variant="plain" aria-label={t("上一组项目", "Previous projects")} disabled={!rail.edges.prev} onClick={() => rail.scroll(-1)}><ChevronLeft size={15}/></Button>
        <Button variant="plain" aria-label={t("下一组项目", "Next projects")} disabled={!rail.edges.next} onClick={() => rail.scroll(1)}><ChevronRight size={15}/></Button>
      </>}
      <Button variant="plain" aria-label={t("关闭卡片", "Close cards")} onClick={close}><X size={15}/></Button>
    </div>
    {!rows?.length ? <div className="ip-empty">{offline ?
      <Button variant="plain" onClick={() => reload.current()}>{t("重试", "Retry")}</Button> :
      rows ? t("在工作台点亮项目旁的星标，即可在这里快捷启停。", "Star projects in Workspace to start and stop them here.") :
      t("正在读取收藏项目…", "Loading favorites…")}</div> :
      <div className="ip-list" ref={rail.strip} onScroll={rail.update}>{rows.map(project => {
        const Icon = PROJECT_ICONS[project.icon as keyof typeof PROJECT_ICONS] ?? Boxes;
        const working = busy.has(project.projectId);
        const stop = !!project.activeRunId;
        const action = projectCommand(project);
        const label = working ? t("处理中…", "Working…") : !action ? t("查看配置", "Review") :
          stop ? t("停止", "Stop") : t("启动", "Start");
        const plan = project.planId === "original" ? t("原启动工作流", "Original workflow") : project.planName || t("未配置方案", "No plan");
        return <article key={project.projectId} data-state={project.state}>
          <Button variant="plain" className="ip-name" title={project.name + " · " + plan}
            onClick={() => open(project.projectId)}>
            <span data-color={project.color}><Icon size={19}/></span>
            <div><strong>{project.name}</strong><small>{environments[project.environment]} · {plan}</small></div>
          </Button>
          <footer>
            <small>{states[project.state]}</small>
            <Button variant="plain" className="ip-run" data-stop={stop} aria-busy={working}
              aria-label={label + " " + project.name} disabled={working || offline}
              onClick={() => action ? void run(project) : open(project.projectId)}>
              {!working && (stop ? <Square size={11} fill="currentColor"/> : action ? <Play size={12} fill="currentColor"/> : <ExternalLink size={12}/>)}
              {label}
            </Button>
          </footer>
        </article>;
      })}</div>}
  </section>;
}
