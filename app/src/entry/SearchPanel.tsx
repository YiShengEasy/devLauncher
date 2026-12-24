import { t as tr } from "../i18n";
import { Button, Input, isSelectPopupTarget } from "@/components/ui/controls";
import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { ArrowLeft, CircleAlert, ClipboardList, Terminal, CornerDownLeft, FileClock, Folder, FolderClock, LayoutGrid, Search, Star, X } from "lucide-react";
import { BUILTIN_GROUPS } from "@/builtins/catalog";
import { ACTION_TYPE_META } from "@/types/actions";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { ActionIcon } from "@/components/ActionIcon";
import { isMacPlatform } from "@/platform/shortcuts";
import { clipboardTerms } from "@/launcher/copySearch";
import { defaultSearchRecords, recentSearchFilter, filterLabel, recentFilters, searchActionRecords, type LauncherActionRecord, type RecentFilter } from "@/launcher/actionIndex";
import { MacWindowControls } from "@/components/MacWindowControls";
import { animatePanelEnter } from "@/motion/presets";
import { useGsapContext } from "@/motion/useGsapContext";
import { useReducedMotion } from "@/motion/useReducedMotion";
import { ResultRow } from "@/launcher/ResultRow";
import "@/launcher/search.css";

interface SearchPanelProps {
  records: LauncherActionRecord[];
  quickActions: LauncherActionRecord[];
  filter?: RecentFilter;
  recentResults: LauncherActionRecord[] | null;
  fileResults?: LauncherActionRecord[];
  onFileAction?: (id: number, action: "reveal" | "copy" | "preview" | "path") => void;
  query: string;
  onQueryChange: (query: string) => void;
  loading: boolean;
  executing: boolean;
  error: string;
  onExecute: (record: LauncherActionRecord) => void;
  onRefresh?: () => void;
  onClose: () => void;
}

const filterIcons = { 最近文件: FileClock, 最近项目: FolderClock, 最近失败: CircleAlert, 剪贴记录: ClipboardList, 常用命令: Terminal };
const filterGlyphs = { 最近文件: "file", 最近项目: "folder", 最近失败: null, 剪贴记录: "clipboard", 常用命令: "quickmemory" } as const;
const emptyMessages = {
  最近文件: tr("没有匹配的文件使用记录。打开、预览或复制文件后可在这里找到。", "No recent files. Open, preview or copy a file to see it here."),
  最近项目: tr("没有匹配的项目记录。搜索打开或运行项目后可在这里找到。", "No recent projects. Open or run a project to see it here."),
  最近失败: tr("没有匹配的失败记录", "No matching failures"),
  剪贴记录: tr("没有匹配的剪贴记录。试试文字片段、文件名或「图片」。", "No clipboard matches. Try text or a file name."),
  常用命令: tr("没有匹配的命令。试试名称、分类或命令片段。", "No commands found. Try a name, category or snippet."),
};

function ResultIcon({ record }: { record: LauncherActionRecord }) {
  if (record.runId) return <CircleAlert size={21} color="var(--dl-danger)" aria-hidden />;
  if (record.projectId) return <ThemedIcon kind="folder" size={21} classic={<Folder size={21} color="var(--dl-focus)" aria-hidden />} />;
  if (record.action) return <ActionIcon action={record.action} size={22} searchResult />;
  const kind = record.source === "clipboard" ? "clipboard"
    : record.source === "memory" ? "quickmemory"
    : record.fileId ? "filehub" : record.builtinFeature;
  return kind ? <ThemedIcon kind={kind} size={22} /> : null;
}

function actionLabel(record: LauncherActionRecord) {
  if (record.source === "clipboard" || record.source === "memory") return tr("复制", "Copy");
  if (record.fileId) return tr("打开文件", "Open file");
  if (record.runId) return tr("查看失败", "View failure");
  if (record.projectId) return tr("打开项目", "Open project");
  if (record.bindings?.length) return record.bindings.join(" · ");
  if (record.action?.type === "workflow") return tr("运行工作流", "Run workflow");
  return record.action ? ACTION_TYPE_META[record.action.type].label : tr("内置工具", "Built-in tools");
}

export function SearchPanel({
  records, quickActions, query, onQueryChange, filter, recentResults, fileResults, onFileAction, loading, executing, error, onExecute, onRefresh, onClose,
}: SearchPanelProps) {
  const shellRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 3200);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const [actionId, setActionId] = useState<string>();
  function dismissActions() {
    setActionId(undefined);
    requestAnimationFrame(() => inputRef.current?.focus());
  }
  useEffect(() => {
    setNotice("");
    setActionId(undefined);
    const clear = () => { if (document.hidden) setActionId(undefined); };
    document.addEventListener("visibilitychange", clear);
    return () => document.removeEventListener("visibilitychange", clear);
  }, [query]);
  const home = !query.trim();
  const clip = filter === "剪贴记录" ? clipboardTerms(recentSearchFilter(query)?.term ?? "") : undefined;
  const results = useMemo(() => {
    if (recentResults) return recentResults;
    if (home) return defaultSearchRecords(records, quickActions);
    if (/^(文件|file)[：:]/i.test(query.trim())) return fileResults ?? [];
    const actions = searchActionRecords(records, query).map(({ record }) => record);
    return [...actions, ...(fileResults ?? [])];
  }, [home, records, quickActions, query, recentResults, fileResults]);
  const hasHome = records.some(record => record.projectId || (record.lastUsedAt && !quickActions.some(q => q.id === record.id)));
  const showTools = home && (toolsOpen || !hasHome);
  const selected = !showTools && !loading ? results[selectedIndex] : undefined;

  useEffect(() => {
    if (actionId && selected?.id !== actionId) setActionId(undefined);
  }, [selected?.id, actionId]);

  useGsapContext(shellRef, () => {
    if (shellRef.current) animatePanelEnter(shellRef.current, reducedMotion);
  }, []);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, records, toolsOpen]);

  useEffect(() => {
    if (selected) resultsRef.current?.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  useEffect(() => {
    function focus() { inputRef.current?.focus(); }
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || isSelectPopupTarget(event.target) || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      if (filter) {
        onQueryChange("");
        focus();
      } else if (toolsOpen) {
        setToolsOpen(false);
        focus();
      } else onClose();
    }
    window.addEventListener("focus", focus);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("focus", focus);
      window.removeEventListener("keydown", escape);
    };
  }, [onClose, onQueryChange, toolsOpen, filter]);

  function changeQuery(value: string) {
    setToolsOpen(false);
    onQueryChange(value);
    inputRef.current?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || executing) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && selected) {
      event.preventDefault();
      if (!event.repeat) setActionId(selected.id);
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && /^Digit[1-5]$/.test(event.code)) {
      event.preventDefault();
      if (!event.repeat) {
        const next = recentFilters[Number(event.code.at(-1)) - 1];
        changeQuery(next === filter ? "" : filterLabel(next) + " ");
      }
      return;
    }
    if (loading || showTools) return;
    if (selected?.fileId && onFileAction && !event.repeat) {
      const modifier = event.metaKey || event.ctrlKey;
      const action = modifier && event.key === "Enter" ? "reveal"
        : modifier && event.key.toLowerCase() === "c" && event.currentTarget.selectionStart === event.currentTarget.selectionEnd
          ? event.shiftKey ? "path" : "copy"
          : event.key === " " && event.altKey ? "preview" : undefined;
      if (action) {
        event.preventDefault();
        onFileAction(selected.fileId, action);
        return;
      }
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setSelectedIndex(current => Math.max(0, Math.min(current + step, results.length - 1)));
    } else if (event.key === "Enter" && !event.repeat && selected) {
      event.preventDefault();
      onExecute(selected);
    }
  }

  function toolButton(record: LauncherActionRecord) {
    return <Button variant="plain" type="button" key={record.id} data-result-id={record.id}
      title={record.subtitle} disabled={executing} onClick={() => { setToolsOpen(false); onExecute(record); }}>
      <ResultIcon record={record} /><span>{record.title}</span>
    </Button>;
  }

  const heading = showTools ? tr("内置工具", "Built-in tools") : home ? tr("项目与最近使用", "Projects & recents") : filter ?? tr("搜索结果", "Results");
  return (
    <div ref={shellRef} className="theme-window-surface launcher-search">
      <header data-tauri-drag-region>
        <label>
          <ThemedIcon kind="search" size={20} classic={<Search size={20} aria-hidden />} />
          <Input density="plain" ref={inputRef} autoFocus value={query} aria-label={tr("搜索项目、文件、工具或键位", "Find projects, files, tools or keys")}
            placeholder={tr("搜索项目、文件、工具或键位", "Find projects, files, tools or keys")} onChange={event => changeQuery(event.target.value)}
            onKeyDown={handleKeyDown} />
          {query && <Button variant="plain" type="button" aria-label={tr("清空搜索", "Clear search")} onClick={() => changeQuery("")}><X size={16} /></Button>}
        </label>
        {selected && <Button variant="ghost" density="compact" disabled={executing} aria-haspopup="dialog"
          aria-keyshortcuts="Meta+K Control+K" onClick={() => setActionId(selected.id)}>
          {tr("操作", "Actions")} <kbd>{isMacPlatform() ? "⌘K" : "Ctrl K"}</kbd>
        </Button>}
        <MacWindowControls onClose={onClose} closeTitle={tr("关闭搜索", "Close search")} />
      </header>
      {notice && <div className="binding-saved" role="status">{notice}</div>}
      {error && <div className="launcher-search-error" role="alert" title={error}>{error}</div>}
      <div className="launcher-search-bar">
        {clip ? <Button variant="plain" type="button" aria-pressed={clip.favoritesOnly}
          onClick={() => changeQuery(filterLabel("剪贴记录") + " " + (clip.favoritesOnly ? "" : tr("收藏 ", "favorites: ")) + clip.query)}>
          <Star size={14} aria-hidden />{tr("仅收藏", "Favorites only")}
        </Button> : <h2>{filter ? tr("快速筛选", "Filters") : heading}</h2>}
        {selected?.fileId && <span>{isMacPlatform() ? tr("⌥ 空格预览 · ⌘ ↵ 定位", "⌥ Space preview · ⌘ ↵ reveal") : tr("Alt 空格预览 · Ctrl ↵ 定位", "Alt Space preview · Ctrl ↵ reveal")}</span>}
        {(home || filter) && recentFilters.map((name, i) => {
          const Icon = filterIcons[name];
          const glyph = filterGlyphs[name];
          const classic = <Icon size={14} aria-hidden />;
          return <Button variant="plain" key={name} aria-pressed={filter === name} aria-keyshortcuts={`Alt+${i + 1}`}
            onClick={() => changeQuery(filter === name ? "" : filterLabel(name) + " ")}>
            {glyph ? <ThemedIcon kind={glyph} size={14} classic={classic} /> : classic}
            {filterLabel(name)}<kbd aria-hidden>{isMacPlatform() ? "⌥" : "Alt "}{i + 1}</kbd>
          </Button>;
        })}
        {home && !showTools &&
          <Button variant="plain" type="button" onClick={() => setToolsOpen(true)}>
            <ThemedIcon kind="builtin" size={14} classic={<LayoutGrid size={14} />} />{tr("内置工具", "Built-in tools")}
          </Button>}
        {(!home || (showTools && hasHome)) &&
          <Button variant="plain" type="button" onClick={() => changeQuery("")}><ArrowLeft size={14} />{tr("返回", "Back")}</Button>}
      </div>
      <div ref={resultsRef} className="motion-scroll-area launcher-results" aria-label={heading} aria-busy={loading}>
        {loading ? <p role="status">{tr("正在载入…", "Loading…")}</p> : showTools ? BUILTIN_GROUPS.map(group => (
          <section key={group.name}>
            <h3>{group.name}</h3>
            <div className="launcher-tool-row">{group.features.map(feature =>
              toolButton(records.find(item => item.builtinFeature === feature)!))}</div>
          </section>
        )) : results.length === 0 ? <p role="status">
          {filter ? emptyMessages[filter] : !fileResults && onFileAction ? tr("正在搜索文件…", "Searching files…") : tr("没有匹配项，试试项目名、文件名或工具名", "No results. Try a project, file or tool name.")}
        </p> : results.map((record, index) => (
          <ResultRow key={record.id} record={record} selected={selected === record} selectRow={() => setSelectedIndex(index)}
            menu={selected === record && record.id === actionId} openMenu={() => { setSelectedIndex(index); setActionId(record.id); }}
            primary={record.action ? ACTION_TYPE_META[record.action.type].label : record.builtinFeature ? tr("打开工具", "Open tool") : actionLabel(record)}
            busy={executing} error={error} dismiss={dismissActions} fileAction={onFileAction}
            refresh={message => { if (message) setNotice(message); onRefresh?.(); }} execute={() => onExecute(record)}>
            <ResultIcon record={record} />
            <span>
              <strong>{record.title}{record.favorite && <Star size={12} fill="currentColor" aria-label={tr("已收藏", "Favorite")} />}</strong>
              <small title={record.subtitle}>{record.subtitle}</small>
            </span>
            {!record.projectId && !record.fileId && <small title={actionLabel(record)}>{actionLabel(record)}</small>}
            {record === selected && !record.projectId && !record.fileId && <CornerDownLeft size={15} aria-hidden />}
          </ResultRow>
        ))}
      </div>
      {home && !showTools && <footer className="launcher-tool-row" aria-label={tr("常用工具", "Tools")}>
        {quickActions.map(toolButton)}
      </footer>}
    </div>
  );
}
