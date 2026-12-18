import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { Button } from "@/components/ui/controls";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Copy } from "lucide-react";
import type { WorkflowRun } from "@/types/actions";
import { PREVIEW_LOG } from "./preview";
import { cleanOutput } from "./logText";
import { subscribeTerminal } from "./terminalStream";

const WorkflowRunTerminal = lazy(() => import("@/components/WorkflowRunTerminal").then(m => ({ default: m.WorkflowRunTerminal })));

function LogText({ text, preview, onError }: { text: string; preview: boolean; onError: (message: string) => void }) {
  return text.split(/(https?:\/\/[^\s]+|\[前端\]|\[后端\]|\[数据库\])/g).map((part, i) => {
    if (/^https?:\/\//.test(part)) return <a key={i} href={part} target="_blank" rel="noreferrer" onClick={(event) => {
      if (!preview) { event.preventDefault(); void openUrl(part).catch((e) => onError(nativeMessage(e))); }
    }}>{part}</a>;
    return <span key={i} className={part === "[前端]" ? "ops-log-front" : part === "[后端]" ? "ops-log-back" : part === "[数据库]" ? "ops-log-db" : undefined}>{part}</span>;
  });
}

export function OperationsLogs({ run, preview, onMessage, focus }: {
  run?: WorkflowRun; preview: boolean; onMessage: (text: string) => void; focus?: { stepId: string };
}) {
  const [tab, setTab] = useState(focus?.stepId ?? "all");
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [readError, setReadError] = useState("");
  const terminal = useRef<{ getText: () => string }>(null);
  const sessions = run?.steps.filter((step) => step.terminalSessionId) ?? [];
  const selected = sessions.find(s => s.stepId === tab);
  const sessionKey = JSON.stringify(sessions.map((s) => s.terminalSessionId));
  useEffect(() => { setTab(focus?.stepId ?? "all"); }, [focus]);
  useEffect(() => {
    if (preview || selected || sessionKey === "[]") return;
    const text: Record<string, string> = {};
    let frame = 0;
    setReadError("");
    const stops = (JSON.parse(sessionKey) as string[]).map(id => {
      const decoder = new TextDecoder();
      return subscribeTerminal(id, bytes => {
        text[id] = ((text[id] ?? "") + decoder.decode(bytes, { stream: true })).slice(-120000);
        if (!frame) frame = requestAnimationFrame(() => {
          frame = 0;
          setOutputs(Object.fromEntries(Object.entries(text).map(([key, value]) => [key, cleanOutput(value)])));
        });
      }, () => {}, () => setReadError(tr("部分会话已结束，显示保留的输出", "Some sessions ended. Showing saved output.")));
    });
    return () => { cancelAnimationFrame(frame); for (const stop of stops) stop(); };
  }, [sessionKey, preview, run?.id, selected?.stepId]);
  const aggregate = preview ? PREVIEW_LOG : (run?.steps ?? []).map((step) => {
    const text = (step.terminalSessionId && outputs[step.terminalSessionId]) || step.output || step.message || "";
    return text ? `[${step.name}]\n${text}` : "";
  }).filter(Boolean).join("\n\n");
  return <section className="ops-terminal">
    <header><div className="ops-terminal-tabs" role="tablist" aria-label={tr("终端服务", "Terminal service")}>
      <Button variant="plain" density="compact" role="tab" aria-selected={tab === "all"} onClick={() => setTab("all")}>{tr("全部", "All")}</Button>
      {(preview ? ["前端", "后端", tr("数据库", "Database")].map((name) => ({ stepId: name, name })) : sessions).map((s) => <Button variant="plain" density="compact" key={s.stepId} role="tab" aria-selected={tab === s.stepId} onClick={() => setTab(s.stepId)}>{s.name}</Button>)}
    </div><Button variant="ghost" density="compact" disabled={preview} aria-label={tr("复制日志", "Copy logs")} title={tr("复制日志", "Copy logs")} onClick={() => void invoke("set_clipboard_text", { text: tab === "all" ? aggregate : terminal.current?.getText() ?? "", suppressHistory: true }).then(() => onMessage(tr("日志已复制", "Logs copied"))).catch((e) => onMessage(nativeMessage(e)))}><Copy size={17} /></Button></header>
    {!selected && readError && <div role="alert" className="ops-log-error">{readError}</div>}
    {selected && run && !preview ? <div className="ops-session-terminal"><Suspense fallback={<p>{tr("正在载入终端…", "Loading terminal…")}</p>}><WorkflowRunTerminal key={`${run.id}-${tab}`} ref={terminal} sessionId={selected.terminalSessionId!} /></Suspense></div> : <pre className="ops-log-output"><LogText preview={preview} onError={onMessage} text={preview && tab !== "all" ? PREVIEW_LOG.split("\n").filter((line) => line.includes(`[${tab}]`)).join("\n") : aggregate || tr("暂无终端输出", "No output yet")} /></pre>}
  </section>;
}
