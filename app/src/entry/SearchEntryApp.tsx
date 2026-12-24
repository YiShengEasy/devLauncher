import { t as tr } from "../i18n";
import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { BUILTIN_FEATURES, QUICK_BUILTINS } from "@/builtins/catalog";
import { hub } from "@/builtins/filehub/api";
import { loadConfig } from "@/api/config";
import { loadActionImages } from "@/icons/actionImages";
import type { OperationsDesktop } from "@/operations/model";
import {
  buildBuiltinActionRecords,
  buildKeyboardActionRecords,
  buildProjectActionRecords,
  activityTime,
  recentSearchFilter,
  searchRecentProjects,
  searchActionRecords,
  mergeActionRecords,
  searchRecentFailures,
  type LauncherActionRecord,
  type RecentFailure,
  type RecentProject,
} from "@/launcher/actionIndex";
import { commandRecords, searchClipboard } from "@/launcher/copySearch";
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
    { filter: "常用命令"; items: LauncherActionRecord[] } |
    { filter: "最近失败"; items: RecentFailure[] } | { filter: "最近项目"; items: RecentProject[] }
  >();
  const [loading, setLoading] = useState(true);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const scope = recentSearchFilter(query);
  const filter = scope?.filter;
  const term = scope?.term ?? "";
  const searchClipboardOnly = filter === "剪贴记录";
  const historyFilter = filter === "最近文件" || searchClipboardOnly ? undefined : filter;
  const [asyncResults, setAsyncResults] = useState<{ query: string; items: LauncherActionRecord[] }>();
  const asyncQuery = historyFilter ? "" : query.trim();
  useEffect(() => {
    setAsyncResults(undefined);
    if (!asyncQuery) return;
    let active = true;
    const timer = window.setTimeout(() => {
      if (searchClipboardOnly) {
        void searchClipboard(term).then(items => {
          if (active) setAsyncResults({ query: asyncQuery, items });
        }).catch(reason => {
          if (!active) return;
          setAsyncResults({ query: asyncQuery, items: [] });
          setError(tr("剪贴记录加载失败 · ", "Clipboard unavailable · ") + String(reason));
        });
        return;
      }
      const recent = filter === "最近文件";
      const text = recent ? term : asyncQuery.replace(/^(文件|file)[：:]\s*/i, "");
      void hub.search(text, recent).then(files => {
        if (!active) return;
        setAsyncResults({ query: asyncQuery, items: files.map(f => ({
          id: `file:${f.id}`, source: "file", actionKind: "open-file", fileId: f.id, favorite: f.favorite, restrictedFile: f.sensitive || f.missing,
          title: f.name, subtitle: [
            recent ? tr("使用 ", "Use ") + activityTime(f.used) : undefined, f.project, f.source, f.kind,
            recent ? undefined : new Date(f.created).toLocaleDateString(),
          ].filter(Boolean).join(" · "),
          keywords: [],
        })) });
      }).catch(reason => {
        if (!active) return;
        setAsyncResults({ query: asyncQuery, items: [] });
        setError(tr(`文件检索失败 · ${String(reason)}`, `File search failed · ${String(reason)}`));
      });
    }, (filter === "最近文件" || searchClipboardOnly) && !term ? 0 : 120);
    return () => { active = false; window.clearTimeout(timer); };
  }, [asyncQuery, filter, term, revision, searchClipboardOnly]);

  useEffect(() => {
    if (!searchClipboardOnly && filter !== "常用命令") return;
    const clear = () => { setQuery(""); setError(""); };
    const onVisibility = () => { if (document.hidden) clear(); };
    window.addEventListener("blur", clear);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [searchClipboardOnly, filter]);

  useEffect(() => {
    const refresh = () => setRevision(current => current + 1);
    const refreshOnFocus = () => {
      // Picking a foreground app opens a native dialog. Keep the binding draft on return.
      if (!document.querySelector("dialog.bind-tool[open]")) refresh();
    };
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<SearchPrefillPayload>).detail;
      setQuery(detail?.text ?? "");
    };
    window.addEventListener(SEARCH_PREFILL_EVENT, handler);
    window.addEventListener("focus", refreshOnFocus);
    const listener = listen("plugins-changed", refresh).catch(console.error);
    return () => {
      window.removeEventListener(SEARCH_PREFILL_EVENT, handler);
      window.removeEventListener("focus", refreshOnFocus);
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
        const bindings = buildKeyboardActionRecords(config);
        loadActionImages(bindings.map(item => item.action));
        setRecords(mergeActionRecords([
          ...buildProjectActionRecords(projects, config), ...tools, ...buildPluginActionRecords(installed),
        ], bindings, loadRecentActions()));
        const missing = [keyboard, desktop, plugins].flatMap((result, i) =>
          result.status === "rejected" ? [tr("键位", "Keys"), tr("项目", "Projects"), tr("插件", "Plugins")][i] : []);
        setLoadError(missing.length ? tr(`${missing.join("、")}加载失败`, `Could not load ${missing.join("、")}`) : "");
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
        const next = historyFilter === "常用命令"
          ? { filter: historyFilter, items: await commandRecords() } as const
          : historyFilter === "最近失败"
          ? { filter: historyFilter, items: await invoke<RecentFailure[]>("operations_recent_failures") } as const
          : { filter: "最近项目", items: await invoke<RecentProject[]>("operations_recent_projects") } as const;
        if (!disposed) setHistory(next);
      } catch (reason) {
        if (!disposed && historyFilter) {
          setHistory({ filter: historyFilter, items: [] });
          setError(tr(`读取${historyFilter}出错：${String(reason)}`, `Could not read ${historyFilter}: ${String(reason)}`));
        }
      }
    }
    void readHistory();
    return () => { disposed = true; };
  }, [revision, historyFilter]);

  const matches = asyncResults?.query === asyncQuery ? asyncResults.items : undefined;
  const recentResults = useMemo(() => {
    if (!filter) return null;
    if (filter === "最近文件" || filter === "剪贴记录") return matches ?? [];
    if (history?.filter !== filter) return [];
    if (history.filter === "常用命令") {
      return term ? searchActionRecords(history.items, term, history.items.length).map(hit => hit.record) : history.items;
    }
    return history.filter === "最近项目"
      ? searchRecentProjects(records, history.items, term)
      : searchRecentFailures(records, history.items, "最近失败 " + term);
  }, [filter, term, records, history, matches]);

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
      fileResults={searchClipboardOnly ? undefined : matches}
      onFileAction={(id, action) => {
        void hub.action([id], action).then(() => {
          if (action !== "preview") close();
        }).catch(reason => setError(String(reason)));
      }}
      quickActions={quickActions}
      query={query}
      onRefresh={() => setRevision(current => current + 1)}
      onQueryChange={value => { setQuery(value); setError(""); }}
      filter={filter}
      recentResults={recentResults}
      loading={filter === "最近文件" || searchClipboardOnly ? !matches : loading || (!!historyFilter && history?.filter !== historyFilter)}
      executing={executing}
      error={error || loadError}
      onExecute={execute}
      onClose={close}
    />
  );
}
