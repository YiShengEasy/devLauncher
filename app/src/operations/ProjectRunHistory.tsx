import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { Button, Input } from "@/components/ui/controls";
import { runTitle } from "./launchPlans";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ClipboardCopy } from "lucide-react";
import type { WorkflowRun } from "@/types/actions";
import { failureInfo, laterRun, runDiagnosis } from "./runDiagnosis";

const runLabels = {
  pending: tr("等待执行", "Pending"), running: tr("执行中", "Working"), waiting: tr("等待中", "Waiting"), failed: tr("失败", "Failed"),
  succeeded: tr("已完成", "Done"), cancelled: tr("已取消", "Canceled"), interrupted: tr("已中断", "Interrupted"), skipped: tr("已跳过", "Skipped"),
};
type Copy = (text: string) => void;
function RunSummary({ run }: { run: WorkflowRun }) {
  return <>
    <strong className={run.status === "failed" ? "ops-error" : ""}>{runLabels[run.status]}</strong>
    <span>{runTitle(run)}{run.configName && ' · ' + run.configName}</span>
    <time>{new Date(run.startedAt).toLocaleString()}</time>
  </>;
}

export function RunDetails({ run, onCopy, onPort }: { run: WorkflowRun; onCopy: Copy; onPort: (port: number) => void }) {
  const handoff = runDiagnosis(run);
  return <>
    <div className="ops-workspace-run">
      <Button onClick={() => onCopy(handoff)} title={tr("仅复制运行标识、步骤和故障证据", "Copy run ID, steps and evidence only")}><ClipboardCopy size={15}/>{tr("复制给 Codex", "Copy for Codex")}</Button>
    </div>
    <p>{tr("运行编号", "Run ID")} <code>{run.id}</code>{run.recipeRevision && <> {tr("· 版本", "· Version")} <code>{run.recipeRevision.slice(0, 12)}</code></>}
      {run.worktreeId && <> {tr("· 工作树", "· Worktree")} <code>{run.worktreeId.slice(0, 12)}</code></>}</p>
    <details><summary>{tr("预览复制内容", "Preview copy")}</summary><pre>{handoff}</pre></details>
    <ol>{run.steps.map(s => {
      const info = s.status === "failed" ? failureInfo(s.failure) : undefined;
      const port = info?.port;
      return <li key={s.stepId}><span>{s.name}</span>
        <strong>{info ? [info.reason, ...info.evidence].join(" · ") :
          s.externalReuse ? tr("复用外部服务", "Reused external service") : s.message === "已复用健康服务" ? nativeMessage(s.message) : runLabels[s.status]}</strong>
        {port && <Button density="compact" onClick={() => onPort(port)}>{tr("检查端口", "Check port")} {port}</Button>}
        {info && <p>{info.next}</p>}
        {info && !info.code && s.message && <p>{nativeMessage(s.message)}</p>}
        {s.output && <details><summary>{tr("查看步骤输出", "Step output")}</summary><pre>{s.output}</pre></details>}
      </li>;
    })}</ol>
  </>;
}

interface Props {
  projectId: string;
  targetRunId?: string;
  latest?: WorkflowRun;
  retryButton?: ReactNode;
  blocked?: string;
  preview: boolean;
  onCopy: Copy;
  onPort: (port: number) => void;
}

export function ProjectRunHistory({ projectId, targetRunId, latest, retryButton, blocked, preview, onCopy, onPort }: Props) {
  const [records, setRecords] = useState<WorkflowRun[]>();
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(targetRunId);
  const [failedOnly, setFailedOnly] = useState(false);
  const [reload, setReload] = useState(0);
  const target = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (preview) { setRecords(latest ? [latest] : []); return; }
    let disposed = false;
    setError("");
    void invoke<WorkflowRun[]>("operations_project_history", { projectId })
      .then(runs => { if (!disposed) setRecords(runs); })
      .catch(e => { if (!disposed) setError(nativeMessage(e)); });
    return () => { disposed = true; };
  }, [projectId, latest?.id, latest?.status, reload, preview]);
  const found = records?.some(run => run.id === targetRunId);
  const runs = records?.filter(run => !failedOnly || run.status === "failed");
  const selected = runs?.find(run => run.id === expanded);
  const later = selected && records && laterRun(selected, records);
  useEffect(() => {
    if (selected) target.current?.scrollIntoView({ block: "nearest" });
  }, [selected?.id]);
  return <div className="ops-history">
    <div className="ops-history-actions">
      <label><Input type="checkbox" checked={failedOnly} onChange={e => setFailedOnly(e.target.checked)}/>{tr("只看失败", "Failures only")}</label>
      <Button onClick={() => setReload(v => v + 1)}>{tr("刷新记录", "Refresh history")}</Button>
    </div>
    {error && <p role="alert">{error}</p>}
    {!error && !records && <p role="status">{tr("正在读取运行记录…", "Loading history…")}</p>}
    {records && targetRunId && !found && <p role="alert">{tr("在此项目中找不到所选运行，记录可能已清理。", "Run missing or cleared.")}</p>}
    {runs?.length === 0 && <p>{failedOnly ? tr("没有失败记录", "No failures") : tr("尚无运行记录", "No runs yet")}</p>}
    {runs?.map(run => <details key={run.id} ref={run.id === expanded ? target : undefined}
      open={expanded === run.id} className="ops-history-item">
      <summary onClick={event => { event.preventDefault(); setExpanded(expanded === run.id ? undefined : run.id); }}>
        <span className="ops-workspace-run"><RunSummary run={run}/></span>
      </summary>
      {expanded === run.id && <>
        <RunDetails run={run} onCopy={onCopy} onPort={onPort}/>
        {run.status === "failed" && (later ?
          <Button density="compact" onClick={() => { setFailedOnly(false); setExpanded(later.id); }}>
            {tr("查看同条件后续运行 ·", "Later runs with same settings ·")} {runLabels[later.status]}{later.steps.some(s => s.externalReuse) && tr(" · 外部配置未核实", " · External settings unverified")}
          </Button>
          : run.id === latest?.id ? (blocked ? <p>{blocked}</p> : retryButton)
          : <p>{tr("仅最近一次失败的本机方案可按原方案复验。", "Only the latest failed local plan can be verified again.")}</p>)}
      </>}
    </details>)}
  </div>;
}
