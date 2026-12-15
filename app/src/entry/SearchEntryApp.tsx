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
  failureSearchTerm,
  mergeActionRecords,
  searchRecentFailures,
  type LauncherActionRecord,
  type RecentFailure,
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
  const [failures, setFailures] = useState<RecentFailure[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const searchingFailures = failureSearchTerm(query) !== undefined;
  const [fileResults, setFileResults] = useState<{ query: string; items: LauncherActionRecord[] }>();
  const fileQuery = searchingFailures ? "" : query.trim();
  useEffect(() => {
    setFileResults(undefined);
    if (!fileQuery) return;
    let active = true;
    const timer = window.setTimeout(() => {
      const text = fileQuery.replace(/^(文件|file)[：:]\s*/i, "");
      void hub.search(text).then(files => {
        if (!active) return;
        setFileResults({ query: fileQuery, items: files.map(f => ({
          id: `file:${f.id}`, source: "file", actionKind: "open-file", fileId: f.id,
          title: f.name, subtitle: [f.project, f.source, f.kind, new Date(f.created).toLocaleDateString()].filter(Boolean).join(" · "),
          keywords: [],
        })) });
      }).catch(reason => {
        if (!active) return;
        setFileResults({ query: fileQuery, items: [] });
        setError(`文件检索失败 · ${String(reason)}`);
      });
    }, 120);
    return () => { active = false; window.clearTimeout(timer); };
  }, [fileQuery, revision]);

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
    setFailures(null);
    if (!searchingFailures) return;
    let disposed = false;
    void invoke<RecentFailure[]>("operations_recent_failures")
      .then(items => { if (!disposed) setFailures(items); })
      .catch(reason => {
        if (!disposed) {
          setFailures([]);
          setError(`读取失败记录出错：${String(reason)}`);
        }
      });
    return () => { disposed = true; };
  }, [revision, searchingFailures]);

  const failureResults = useMemo(() => searchingFailures
    ? searchRecentFailures(records, failures ?? [], query) : null, [searchingFailures, records, failures, query]);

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
      fileResults={fileResults?.query === fileQuery ? fileResults.items : undefined}
      onFileAction={(id, action) => {
        void hub.action([id], action).then(() => {
          if (action !== "preview") close();
        }).catch(reason => setError(String(reason)));
      }}
      quickActions={quickActions}
      query={query}
      onQueryChange={value => { setQuery(value); setError(""); }}
      failureResults={failureResults}
      loading={loading || (searchingFailures && !failures)}
      executing={executing}
      error={error || loadError}
      onExecute={execute}
      onClose={close}
    />
  );
}
