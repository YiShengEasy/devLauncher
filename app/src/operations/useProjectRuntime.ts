import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { loadConfig } from "@/api/config";
import type { WorkflowDefinition } from "@/types/actions";
import type { OperationsDesktop, OperationsStatus } from "./model";
import { PREVIEW_DESKTOP, PREVIEW_WORKFLOWS, previewStatuses } from "./preview";

export type ProjectCommand =
  | { type: "select_plan"; planId: string }
  | { type: "prepare_environment"; planId: string }
  | { type: "reverify"; runId: string }
  | { type: "stop" | "restart"; activeRunId: string };

const messages = {
  prepare_environment: "已提交环境准备", reverify: "已提交复验",
  stop: "已提交停止", restart: "已提交重启", select_plan: "",
};

export function useProjectRuntime(preview: boolean, editing: boolean) {
  const [desktop, setDesktop] = useState<OperationsDesktop>({ revision: 0, projects: [] });
  const [workflows, setWorkflows] = useState<WorkflowDefinition[]>([]);
  const [statuses, setStatuses] = useState<OperationsStatus[]>([]);
  const [lastChecked, setLastChecked] = useState("");
  const [loading, setLoading] = useState(true);
  const [stale, setStale] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<string[]>([]);
  const locks = useRef(new Set<string>());
  const catalog = useRef<OperationsDesktop | undefined>(undefined);
  const workflowRevision = useRef(-1);
  const generation = useRef(0);
  const frozen = useRef(editing);
  frozen.current = editing;

  const acceptDesktop = useCallback((next: OperationsDesktop) => {
    if (catalog.current && next.revision <= catalog.current.revision) return;
    catalog.current = next;
    setDesktop(next);
  }, []);

  const reloadCatalog = useCallback(async () => {
    const [next, config] = await Promise.all([invoke<OperationsDesktop>("operations_load"), loadConfig()]);
    if ((config.revision ?? 0) >= workflowRevision.current) {
      workflowRevision.current = config.revision ?? 0;
      setWorkflows(config.workflows ?? []);
    }
    // An editor must submit the same revision it started from.
    if (!catalog.current || !frozen.current) acceptDesktop(next);
    return catalog.current!;
  }, [acceptDesktop]);

  const refresh = useCallback(async (full = false) => {
    if (preview) return;
    const ticket = ++generation.current;
    try {
      const current = !catalog.current || full ? await reloadCatalog() : catalog.current;
      if (ticket !== generation.current) return;
      const result = await invoke<OperationsStatus[]>("operations_status");
      if (ticket !== generation.current) return;
      const ids = new Set(result.map(s => s.projectId));
      if (current.projects.length !== ids.size || current.projects.some(p => !ids.has(p.id))) {
        await reloadCatalog();
        if (ticket !== generation.current) return;
      }
      setStatuses(result);
      setLastChecked(new Date().toLocaleTimeString());
      setStale("");
    } catch (reason) {
      if (ticket === generation.current) setStale(String(reason));
    } finally {
      if (ticket === generation.current) setLoading(false);
    }
  }, [preview, reloadCatalog]);

  useEffect(() => {
    if (preview) {
      acceptDesktop(structuredClone(PREVIEW_DESKTOP));
      setWorkflows(PREVIEW_WORKFLOWS);
      setStatuses(previewStatuses());
      setLastChecked("刚刚");
      setLoading(false);
      return;
    }
    let disposed = false;
    let timer: number;
    const poll = async () => {
      if (!document.hidden) await refresh();
      if (!disposed) timer = window.setTimeout(poll, 4000);
    };
    const sync = () => { if (!disposed && !document.hidden) void refresh(true); };
    const events = ["workflow-config-saved", "projecttasks-workflow-saved", "operations-plan-selected"];
    const subscriptions = events.map(name => listen(name, sync).catch(e => setError(String(e))));
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", sync);
    void poll();
    return () => {
      disposed = true;
      ++generation.current;
      clearTimeout(timer);
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", sync);
      for (const sub of subscriptions) void sub.then(stop => stop?.());
    };
  }, [preview, refresh, acceptDesktop]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  const persist = async (data: OperationsDesktop) => {
    const next = preview ? { ...data, revision: data.revision + 1 }
      : await invoke<OperationsDesktop>("operations_save", { desktop: data });
    ++generation.current;
    acceptDesktop(next);
    return next;
  };

  const execute = async (projectId: string, command: ProjectCommand, revision = desktop.revision) => {
    if (locks.current.has(projectId) || preview) return;
    locks.current.add(projectId);
    setBusy([...locks.current]);
    setError("");
    setNotice("");
    const project = catalog.current?.projects.find(p => p.id === projectId);
    try {
      const args = { projectId, expectedRevision: revision };
      const target = command.type === "select_plan" ? { planId: command.planId }
        : command.type === "prepare_environment" ? { expectedPlanId: command.planId }
        : command.type === "reverify" ? { runId: command.runId }
        : { expectedRunId: command.activeRunId, ...(command.type === "restart" && { expectedPlanId: null }) };
      await invoke("operations_" + command.type, { ...args, ...target });
      if (messages[command.type]) setNotice(project?.name + " · " + messages[command.type]);
    } catch (e) {
      setError((project?.name ?? "项目") + " · " + String(e));
    } finally {
      // Never attach the old probes to a different plan. Read selection and probes together.
      await refresh(true);
      locks.current.delete(projectId);
      setBusy([...locks.current]);
    }
  };
  return { desktop, workflows, statuses, lastChecked, loading, busy, error, notice, stale,
    setError, setNotice, refresh, reloadCatalog, persist, execute };
}
