import { executeAction } from "./actionExecutor";
import { Button, Select } from "../components/ui/controls";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { FolderOpen, Play, RotateCw, Square } from "lucide-react";
import { t as tr } from "../i18n";
import { planPorts, STATE_LABELS } from "../operations/model";
import type { LauncherActionRecord } from "./actionIndex";
import { projectChoice, type ProjectSnapshot } from "./projectChoice";
import { nativeMessage } from "../nativeMessage";
import "./projectActions.css";

type Listener = { port: number; pid: number; process: string; directory?: string; projectName?: string };

function PortOwner({ port }: { port: number }) {
  const [info, show] = useState("");
  const [busy, lock] = useState(false);
  async function inspect() {
    lock(true);
    try {
      const rows = await invoke<Listener[]>("operations_ports");
      const owners = rows.filter(r => r.port === port).map(r =>
        [r.process + " · PID " + r.pid, r.projectName, r.directory].filter(Boolean).join(" · "));
      show([...new Set(owners)].join(" / ") || tr("当前未发现占用进程", "No listener found now"));
    } catch { show(tr("无法读取端口信息", "Could not inspect port")); }
    finally { lock(false); }
  }
  return <>
    <Button density="compact" variant="ghost" disabled={busy} onClick={inspect}>
      {tr("查看占用进程", "Inspect listener")}
    </Button>
    {info && <div role="status">{info}</div>}
  </>;
}

interface Props {
  record: LauncherActionRecord;
  active: boolean;
  selectedRow: boolean;
  selectRow: () => void;
  menu?: (children: ReactNode) => ReactNode;
}

export function ProjectActions({ record, active, selectedRow, selectRow, menu }: Props) {
  const { projectId } = record;
  const [selected, select] = useState(record.planId);
  const [snapshot, setSnapshot] = useState<ProjectSnapshot>();
  const [refresh, reload] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, report] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [armed, arm] = useState<string>();
  const [hidden, setHidden] = useState(document.hidden);
  const lock = useRef(false);
  const choice = snapshot && projectChoice(snapshot, selected, submitted ? undefined : record.runId);
  const visible = active || !!menu;

  useEffect(() => {
    if (!visible) { arm(undefined); setSnapshot(undefined); return; }
    const update = () => {
      setHidden(document.hidden);
      if (document.hidden) {
        arm(undefined);
        setSnapshot(undefined);
        select(record.planId);
        setSubmitted(false);
        report("");
      }
    };
    const refocus = () => { arm(undefined); reload(n => n + 1); };
    update();
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", refocus);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", refocus);
    };
  }, [visible, record.planId]);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => arm(undefined), 4000);
    return () => clearTimeout(timer);
  }, [armed]);

  useEffect(() => {
    if (!visible || pending || hidden || !projectId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const result = await invoke<ProjectSnapshot>("operations_search_project", { projectId });
        if (cancelled) return;
        if (result?.[0]?.id !== projectId) throw Error();
        setSnapshot(result);
        setUnavailable(false);
        if (projectChoice(result).state === "starting") timer = setTimeout(read, 2000);
      } catch {
        if (!cancelled) setUnavailable(true);
      }
    };
    timer = setTimeout(read, submitted ? 0 : 125);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [projectId, refresh, pending, hidden, visible, submitted]);

  async function execute() {
    const request = choice?.action ?? choice?.stop;
    if (!request || lock.current || unavailable) return;
    selectRow();
    if (choice?.stop && armed !== choice.stop.args.expectedRunId) {
      arm(choice.stop.args.expectedRunId);
      return;
    }
    arm(undefined);
    lock.current = true;
    setPending(true);
    report("");
    select(choice?.plan?.id);
    try {
      await invoke(request.command, request.args);
      setSubmitted(true);
    } catch (reason) {
      report(nativeMessage(reason) || tr("操作未完成，请查看工作台。", "Check workbench history."));
    } finally {
      lock.current = false;
      setSnapshot(undefined);
      setPending(false);
    }
  }

  function controls() {
    if (!visible) return null;
    if (unavailable) return <Button density="compact" variant="ghost" onClick={() => {
      setUnavailable(false); reload(n => n + 1);
    }}>{tr("重新检查", "Retry check")}</Button>;
    if (!choice || !snapshot) return <span className="project-loading" role="status">
      {visible ? tr("检查中…", "Checking…") : record.planName}</span>;
    const { plans, plan, state, diagnosis, hint, action, stop } = choice;
    const directory = snapshot[0].localDirectory;
    const verify = action?.command === "operations_reverify";
    const stateLabel = state === "unknown" && !snapshot[1].run && !snapshot[1].ports.some(p => p.reachable)
      ? tr("待启动", "Ready to start") : STATE_LABELS[state];
    const label = stop ? armed === stop.args.expectedRunId ? tr("确认停止", "Confirm stop") : tr("停止", "Stop")
      : verify ? tr("按原方案复验", "Reverify plan") : tr("启动", "Start");
    const Icon = stop ? Square : verify ? RotateCw : Play;
    return <>
      <div className="project-quick-row">
        <span data-state={state} role="status">{pending ? tr("提交中…", "Submitting…") : stateLabel}</span>
        {!!plans.length && <Select density="compact" aria-label={tr("启动方案", "Launch plan")} value={plan?.id ?? ""}
          disabled={pending || state === "starting"} onValueChange={value => {
            selectRow(); select(value); report(""); arm(undefined);
          }}>
          {!plan && <option value="" disabled>{tr("请选择方案", "Choose plan")}</option>}
          {plans.map(p => <option key={p.id} value={p.id}>{[p.name, ...planPorts(snapshot[0], p.id)].join(" · ")}</option>)}
        </Select>}
        {(action || stop) && <Button density="compact" variant={stop ? "danger" : "primary"} disabled={pending}
          title={label} onClick={execute}><Icon size={13} />{label}</Button>}
      </div>
      {(!!menu || selectedRow) && (diagnosis || hint || armed || error || menu) &&
        <div className="project-detail">
          {armed && <div role="alert">{tr("再次点击将停止此项目的托管服务。", "Click again to stop this project’s managed services.")}</div>}
          {diagnosis && <div role="status"><strong>{[diagnosis.reason, ...diagnosis.evidence].join(" · ")}</strong> {diagnosis.next}
            {diagnosis.port && <PortOwner key={diagnosis.port} port={diagnosis.port}/>}</div>}
          {hint && <div>{hint}</div>}
          {error && <div role="alert">{error}</div>}
          {menu && directory && <Button density="compact" variant="ghost" title={directory}
            onClick={() => void executeAction({ type:"folder", target: directory, name: record.title }, {invoke})
              .catch(() => report(tr("无法打开项目目录", "Could not open project folder")))}>
            <FolderOpen size={14}/>{tr("打开项目目录", "Open project folder")}</Button>}
          {menu && <Button density="compact" variant="ghost" disabled={pending} onClick={() => reload(n => n + 1)}>
            <RotateCw size={14}/>{tr("刷新状态", "Refresh status")}</Button>}
        </div>}
    </>;
  }
  const content = <div className="project-quick" aria-label={tr("项目快捷操作", "Project actions")}>{controls()}</div>;
  return menu ? menu(content) : content;
}
