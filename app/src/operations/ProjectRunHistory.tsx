import { Button, Input } from "@/components/ui/controls";
import { runTitle } from "./launchPlans";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ClipboardCopy } from "lucide-react";
import type { WorkflowRun } from "@/types/actions";
import { failureInfo, laterRun, runDiagnosis } from "./runDiagnosis";

const runLabels = {
  pending: "等待执行", running: "执行中", waiting: "等待中", failed: "失败",
  succeeded: "已完成", cancelled: "已取消", interrupted: "已中断", skipped: "已跳过",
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
      <Button onClick={() => onCopy(handoff)} title="仅复制运行标识、步骤和故障证据"><ClipboardCopy size={15}/>复制给 Codex</Button>
    </div>
    <p>运行编号 <code>{run.id}</code>{run.recipeRevision && <> · 版本 <code>{run.recipeRevision.slice(0, 12)}</code></>}
      {run.worktreeId && <> · 工作树 <code>{run.worktreeId.slice(0, 12)}</code></>}</p>
    <details><summary>预览复制内容</summary><pre>{handoff}</pre></details>
    <ol>{run.steps.map(s => {
      const info = s.status === "failed" ? failureInfo(s.failure) : undefined;
      const port = info?.port;
      return <li key={s.stepId}><span>{s.name}</span>
        <strong>{info ? [info.reason, ...info.evidence].join(" · ") :
          s.externalReuse ? "复用外部服务" : s.message === "已复用健康服务" ? s.message : runLabels[s.status]}</strong>
        {port && <Button density="compact" onClick={() => onPort(port)}>检查端口 {port}</Button>}
        {info && <p>{info.next}</p>}
        {info && !info.code && s.message && <p>{s.message}</p>}
        {s.output && <details><summary>查看步骤输出</summary><pre>{s.output}</pre></details>}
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
      .catch(e => { if (!disposed) setError(String(e)); });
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
      <label><Input type="checkbox" checked={failedOnly} onChange={e => setFailedOnly(e.target.checked)}/>只看失败</label>
      <Button onClick={() => setReload(v => v + 1)}>刷新记录</Button>
    </div>
    {error && <p role="alert">{error}</p>}
    {!error && !records && <p role="status">正在读取运行记录…</p>}
    {records && targetRunId && !found && <p role="alert">在此项目中找不到所选运行，记录可能已清理。</p>}
    {runs?.length === 0 && <p>{failedOnly ? "没有失败记录" : "尚无运行记录"}</p>}
    {runs?.map(run => <details key={run.id} ref={run.id === expanded ? target : undefined}
      open={expanded === run.id} className="ops-history-item">
      <summary onClick={event => { event.preventDefault(); setExpanded(expanded === run.id ? undefined : run.id); }}>
        <span className="ops-workspace-run"><RunSummary run={run}/></span>
      </summary>
      {expanded === run.id && <>
        <RunDetails run={run} onCopy={onCopy} onPort={onPort}/>
        {run.status === "failed" && (later ?
          <Button density="compact" onClick={() => { setFailedOnly(false); setExpanded(later.id); }}>
            查看同条件后续运行 · {runLabels[later.status]}{later.steps.some(s => s.externalReuse) && " · 外部配置未核实"}
          </Button>
          : run.id === latest?.id ? (blocked ? <p>{blocked}</p> : retryButton)
          : <p>仅最近一次失败的本机方案可按原方案复验。</p>)}
      </>}
    </details>)}
  </div>;
}
