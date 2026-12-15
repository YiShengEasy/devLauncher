import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { BUILTIN_FEATURES, QUICK_BUILTINS } from "@/builtins/catalog";
import { hub } from "@/builtins/filehub/api";
import { loadConfig } from "@/api/config";
import type { OperationsDesktop } from "@/operations/model";
import {
  buildBuiltinActionRecords,
  buildKeyboardActionRecords,
  buildProjectActionRecords,
  activityTime,
  recentSearchFilter,
  searchRecentProjects,
  mergeActionRecords,
  searchRecentFailures,
  type LauncherActionRecord,
  type RecentFailure,
  type RecentProject,
} from "@/launcher/actionIndex";
import { executeLauncherAction } from "@/launcher/actionExecutor";
import { loadRecentActions, recordRecentAction } from "@/launcher/recentActions";
import { listInstalledPlugins } from "@/plugins/api";
import { buildPluginActionRecords } from "@/plugins/registry";
import { SearchPanel } from "./SearchPanel";
import { SEARCH_PREFILL_EVENT, type SearchPrefillPayload } from "./entryEvents";

const tools = buildBuiltinActionRecords(Object.values(BUILTIN_FEATURES));
const quickActions = QUICK_BUILTINS.map(feature => tools.find(item => item.builtinFeature === feature)!);

export function SearchEntryApp() {
  const [records, setRecords] = useState<LauncherActionRecord[]>(tools);
  const [query, setQuery] = useState("");
  const [revision, setRevision] = useState(0);
  const [history, setHistory] = useState<
    { filter: "最近失败"; items: RecentFailure[] } | { filter: "最近项目"; items: RecentProject[] }
  >();
  const [loading, setLoading] = useState(true);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const scope = recentSearchFilter(query);
  const filter = scope?.filter;
  const term = scope?.term ?? "";
  const historyFilter = filter === "最近文件" ? undefined : filter;
  const [fileResults, setFileResults] = useState<{ query: string; items: LauncherActionRecord[] }>();
  const fileQuery = historyFilter ? "" : query.trim();
  useEffect(() => {
    setFileResults(undefined);
    if (!fileQuery) return;
    let active = true;
    const timer = window.setTimeout(() => {
      const recent = filter === "最近文件";
      const text = recent ? term : fileQuery.replace(/^(文件|file)[：:]\s*/i, "");
      void hub.search(text, recent).then(files => {
        if (!active) return;
        setFileResults({ query: fileQuery, items: files.map(f => ({
          id: `file:${f.id}`, source: "file", actionKind: "open-file", fileId: f.id,
          title: f.name, subtitle: [
            recent ? "使用 " + activityTime(f.used) : undefined, f.project, f.source, f.kind,
            recent ? undefined : new Date(f.created).toLocaleDateString(),
          ].filter(Boolean).join(" · "),
          keywords: [],
        })) });
      }).catch(reason => {
        if (!active) return;
        setFileResults({ query: fileQuery, items: [] });
        setError(`文件检索失败 · ${String(reason)}`);
      });
    }, filter === "最近文件" && !term ? 0 : 120);
    return () => { active = false; window.clearTimeout(timer); };
  }, [fileQuery, filter, term, revision]);

  useEffect(() => {
    const refresh = () => setRevision(current => current + 1);
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<SearchPrefillPayload>).detail;
      setQuery(detail?.text ?? "");
    };
    window.addEventListener(SEARCH_PREFILL_EVENT, handler);
    window.addEventListener("focus", refresh);
    const listener = listen("plugins-changed", refresh).catch(console.error);
    return () => {
      window.removeEventListener(SEARCH_PREFILL_EVENT, handler);
      window.removeEventListener("focus", refresh);
      void listener.then(unlisten => unlisten?.());
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    setLoading(true);
    setError("");
    void Promise.allSettled([loadConfig(), invoke<OperationsDesktop>("operations_load"), listInstalledPlugins()])
      .then(([keyboard, desktop, plugins]) => {
        if (disposed) return;
        const config = keyboard.status === "fulfilled" ? keyboard.value : null;
        const projects = desktop.status === "fulfilled" ? desktop.value.projects : [];
        const installed = plugins.status === "fulfilled" ? plugins.value : [];
        setRecords(mergeActionRecords([
          ...buildProjectActionRecords(projects, config), ...tools, ...buildPluginActionRecords(installed),
        ], buildKeyboardActionRecords(config), loadRecentActions()));
        const missing = [keyboard, desktop, plugins].flatMap((result, i) =>
          result.status === "rejected" ? ["键位", "项目", "插件"][i] : []);
        setLoadError(missing.length ? `${missing.join("、")}加载失败` : "");
        setLoading(false);
      });
    return () => { disposed = true; };
  }, [revision]);

  useEffect(() => {
    setHistory(undefined);
    if (!historyFilter) return;
    let disposed = false;
    async function readHistory() {
      try {
        const next = historyFilter === "最近失败"
          ? { filter: historyFilter, items: await invoke<RecentFailure[]>("operations_recent_failures") } as const
          : { filter: "最近项目", items: await invoke<RecentProject[]>("operations_recent_projects") } as const;
        if (!disposed) setHistory(next);
      } catch (reason) {
        if (!disposed && historyFilter) {
          setHistory({ filter: historyFilter, items: [] });
          setError(`读取${historyFilter}出错：${String(reason)}`);
        }
      }
    }
    void readHistory();
    return () => { disposed = true; };
  }, [revision, historyFilter]);

  const files = fileResults?.query === fileQuery ? fileResults.items : undefined;
  const recentResults = useMemo(() => {
    if (!filter) return null;
    if (filter === "最近文件") return files ?? [];
    if (history?.filter !== filter) return [];
    return history.filter === "最近项目"
      ? searchRecentProjects(records, history.items, term)
      : searchRecentFailures(records, history.items, "最近失败 " + term);
  }, [filter, term, records, history, files]);

  function close() {
    setQuery("");
    setError("");
    void getCurrentWindow().hide().catch(reason => setError(String(reason)));
  }

  async function execute(record: LauncherActionRecord) {
    if (executing) return;
    setExecuting(true);
    try {
      await executeLauncherAction(record, { invoke });
      if (!record.fileId) recordRecentAction(record);
      close();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setExecuting(false);
    }
  }

  return (
    <SearchPanel
      records={records}
      fileResults={files}
      onFileAction={(id, action) => {
        void hub.action([id], action).then(() => {
          if (action !== "preview") close();
        }).catch(reason => setError(String(reason)));
      }}
      quickActions={quickActions}
      query={query}
      onQueryChange={value => { setQuery(value); setError(""); }}
      filter={filter}
      recentResults={recentResults}
      loading={filter === "最近文件" ? !files : loading || (!!historyFilter && history?.filter !== historyFilter)}
      executing={executing}
      error={error || loadError}
      onExecute={execute}
      onClose={close}
    />
  );
}
