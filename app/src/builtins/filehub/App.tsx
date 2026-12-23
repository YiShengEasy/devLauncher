import { nativeMessage } from "@/nativeMessage";
import { kindLabel } from "./model";
import { t as trUi } from "../../i18n";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isMacPlatform } from "@/platform/shortcuts";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import {
  Archive, BookmarkPlus, CalendarDays, CircleAlert, Clock, Copy, Files, Folder, FolderOpen,
  GalleryHorizontalEnd, History, Inbox, Layers, LayoutGrid, List, ListFilter, Plus, RefreshCw, Search,
  MonitorSmartphone, PanelRight, Settings, Star, Upload, X, type LucideIcon,
} from "lucide-react";
import { MacWindowControls } from "@/components/MacWindowControls";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { Button, Input, Select, isSelectPopupTarget } from "@/components/ui/controls";
import { hub, type HubFile, type HubState, type Mode } from "./api";
import { archiveSelection, defaults, filterFiles, initialCriteria, kinds, loadCollection, periods, sections, sizes, sorts, unique,
  type Criteria, type Layout, type Section } from "./model";
import { Details, ImportSheet, Preferences, Sheet } from "./Dialogs";
import { Empty, FileList } from "./FileList";
import { FileActions, type MenuAnchor } from "./FileActions";
import { Preview } from "./Preview";
import "./filehub.css";

const sectionIcons: Record<Section, LucideIcon> = {
  recent: Clock, used: History, favorite: Star, temporary: Inbox, all: Files, project: Folder,
  archive: Archive, duplicates: Copy, versions: Layers, missing: CircleAlert,
};
const layouts = { list: [List, trUi("列表", "List")], grid: [LayoutGrid, trUi("缩略图", "Thumbnails")], timeline: [CalendarDays, trUi("时间线", "Timeline")] } as const;
type Dialog = "settings" | "collection" | { forget: number[] } | "remove" | { file: HubFile } | { paths: string[] };
type Action = Parameters<typeof hub.action>[1];

function Filters({ value, set, files, projects, save }: {
  value: Criteria; set: (criteria: Criteria) => void; files: HubFile[]; projects: string[]; save: () => void;
}) {
  const choices = {
    kind: [trUi("类型", "Type"), kinds], source: [trUi("来源", "Source"), unique(files.map(f => f.source))],
    tag: [trUi("标签", "Tags"), unique(files.flatMap(f => f.tags))], project: [trUi("项目", "Project"), projects],
  } as const;
  return <div className="fh-filters">
    {(Object.keys(choices) as (keyof typeof choices)[]).map(key => {
      const [name, options] = choices[key];
      return <Select key={key} density="compact" aria-label={name} value={value[key]} onValueChange={v => set({ ...value, [key]: v })}>
        <option value="">{trUi("全部", "All")}{name}</option>
        {[...new Set([...options, value[key]])].filter(Boolean).map(v => <option key={v} value={v}>{key === "kind" ? kindLabel(v) : v}</option>)}
      </Select>;
    })}
    <Select density="compact" aria-label={trUi("文件大小", "Size")} value={value.size} onValueChange={size => set({ ...value, size: size as Criteria["size"] })}>
      {Object.entries(sizes).map(([v, text]) => <option key={v} value={v}>{text}</option>)}
    </Select>
    <Select density="compact" aria-label={trUi("时间", "Date")} value={value.period} onValueChange={period => set({ ...value, period: period as Criteria["period"] })}>
      {Object.entries(periods).map(([v, text]) => <option key={v} value={v}>{text}</option>)}
    </Select>
    {value.period === "custom" && <>
      <Input density="compact" aria-label={trUi("起始日期", "From")} type="date" max={value.end} value={value.start} onChange={e => set({ ...value, start: e.target.value })}/>
      <Input density="compact" aria-label={trUi("截止日期", "To")} type="date" min={value.start} value={value.end} onChange={e => set({ ...value, end: e.target.value })}/>
    </>}
    <Button density="compact" variant="ghost" onClick={() => set({ ...defaults, section: value.section })}>{trUi("重置", "Reset")}</Button>
    <Button density="compact" onClick={save}><BookmarkPlus size={14}/>{trUi("保存为集合", "Save collection")}</Button>
  </div>;
}

export default function App() {
  const [criteria, setCriteria] = useState<Criteria>(() => initialCriteria(new URLSearchParams(location.search).get("section")));
  const [state, setState] = useState<HubState>();
  const [files, setFiles] = useState<HubFile[]>([]);
  const [layout, setLayout] = useState<Layout>("list");
  const [menu, setMenu] = useState<MenuAnchor>(null);
  const [preview, setPreview] = useState<boolean>();
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 940px)").matches);
  useEffect(() => {
    const media = window.matchMedia("(min-width: 940px)");
    const resize = () => setWide(media.matches);
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);
  const [selection, select] = useState<number[]>(() => archiveSelection(new URLSearchParams(location.search).get("section")));
  const [lastQuery, setLastQuery] = useState<string>();
  const [filters, setFilters] = useState(false);
  const [dialog, setDialog] = useState<Dialog>();
  const [collection, setCollection] = useState("");
  const [drop, setDrop] = useState(false);
  const [notice, inform] = useState<{ text: string; error?: boolean; undo?: string }>();
  const [revision, bump] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const outgoing = useRef<Set<string>>(new Set());
  // Bulk edits emit a change per file. Coalesce bursts before re-reading the library.
  const timer = useRef<number | undefined>(undefined);
  const refresh = useCallback(() => {
    if (timer.current !== undefined) return;
    timer.current = window.setTimeout(() => { timer.current = undefined; bump(n => n + 1); }, 80);
  }, []);
  const error = useCallback((e: unknown) => inform({ text: nativeMessage(e), error: true }), []);
  const settings = state?.settings;
  const { query, section } = criteria;
  const loading = lastQuery !== query;
  const results = useMemo(() => filterFiles(files, criteria, layout), [files, criteria, layout]);
  const projects = useMemo(() => unique([...(state?.projects ?? []), ...files.flatMap(f => [f.project, ...(f.relatedProjects ?? [])])]), [state, files]);
  const byId = useMemo(() => new Map(results.map(f => [f.id, f])), [results]);
  // Keep the range anchor and the active item in selection order, including Shift+Up.
  const selected = useMemo(() => selection.map(id => byId.get(id)).filter((file): file is HubFile => !!file), [selection, byId]);
  const ids = selected.map(f => f.id);
  const single = selected.length === 1 ? selected[0] : undefined;
  const showPreview = preview ?? (wide && layout !== "grid");
  const missing = selected.some(f => f.missing);
  const filterCount = [criteria.kind, criteria.source, criteria.project, criteria.tag, criteria.size, criteria.period].filter(Boolean).length;
  const currentCollection = settings?.collections.find(item => item.filter === JSON.stringify(criteria));

  const change = useCallback((next: Criteria) => { setMenu(null); setCriteria(next); select([]); }, []);
  const view = useCallback((section: Section, project = "") => {
    change({ ...defaults, section, project });
    setFilters(false);
  }, [change]);
  const dismiss = () => setDialog(undefined);

  useEffect(() => {
    let live = true;
    const listeners = [
      listen("hub-changed", refresh),
      listen<string>("hub-view", ({ payload }) => {
        if (payload) {
          change(initialCriteria(payload));
          setFilters(false);
          select(archiveSelection(payload));
        }
        refresh();
      }),
      getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (!live || document.querySelector(".fh-sheet[open]")) return;
        const active = payload.type === "enter" || payload.type === "over";
        if (payload.type === "enter" && !payload.paths.some(path => outgoing.current.has(path))) outgoing.current.clear();
        setDrop(active && !outgoing.current.size);
        if (payload.type === "drop") {
          const paths = payload.paths.filter(path => !outgoing.current.has(path));
          outgoing.current.clear();
          if (paths.length) setDialog({ paths });
        }
      }),
    ];
    listeners.forEach(p => void p.catch(error));
    const resetDrag = () => outgoing.current.clear();
    window.addEventListener("pointerdown", resetDrag, true);
    window.addEventListener("focus", refresh);
    return () => {
      live = false;
      clearTimeout(timer.current);
      timer.current = undefined;
      window.removeEventListener("pointerdown", resetDrag, true);
      window.removeEventListener("focus", refresh);
      listeners.forEach(p => void p.then(stop => stop()).catch(() => {}));
    };
  }, [refresh, change, error]);

  useEffect(() => {
    let live = true;
    void hub.state().then(data => { if (live) setState(data); }).catch(error);
    return () => { live = false; };
  }, [revision, error]);

  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(async () => {
      try {
        const data = await hub.search(query.trim());
        if (live) setFiles(data);
      } catch (e) {
        if (live) { setFiles([]); error(e); }
      } finally {
        if (live) setLastQuery(query);
      }
    }, query ? 130 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [query, revision, error]);
  useEffect(() => {
    if (!state?.busy) return;
    const timer = window.setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [state?.busy, refresh]);
  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = setTimeout(() => inform(undefined), notice.undo ? 10000 : 3000);
    return () => clearTimeout(timer);
  }, [notice]);

  async function pick() {
    try {
      const paths = await open({ title: trUi("选择要收录的文件", "Choose files to add"), multiple: true });
      if (paths?.length) setDialog({ paths });
    } catch (e) { error(e); }
  }
  async function add(paths: string[], mode: Mode, project: string) {
    const result = await hub.add(paths, mode, project);
    if (result.ids.length) {
      view(mode, project);
      select(result.ids);
      refresh();
    }
    inform({ text: [result.message, ...result.errors].filter(Boolean).join(" · "), error: !!result.errors.length, undo: result.undo });
  }
  async function act(action: Action, targets = ids) {
    try {
      await hub.action(targets, action);
      if (action === "copy" || action === "path") inform({ text: action === "copy" ? trUi("已复制文件", "Files copied") : trUi("已复制路径", "Path copied") });
      else if (action !== "drag") refresh();
    } catch (e) { outgoing.current.clear(); error(e); }
  }
  async function toggle(field: "favorite" | "temporary", items = selected) {
    const value = !items.every(f => f[field]);
    try {
      for (const item of items) {
        if (item[field] !== value) await hub.update(item.id, { [field]: value });
      }
    } catch (e) { error(e); }
    finally { refresh(); }
  }
  function shortcuts(e: KeyboardEvent) {
    if (dialog || menu || document.querySelector("dialog[open]") || e.nativeEvent.isComposing || e.defaultPrevented || isSelectPopupTarget(e.target)) return;
    const cmd = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    const target = e.target as HTMLElement;
    if (cmd && (key === "c" || key === "a")) {
      const range = window.getSelection();
      if (target.closest(".fh-selectable") || (key === "c" && !range?.isCollapsed && range?.anchorNode?.parentElement?.closest(".fh-selectable"))) return;
    }
    if (cmd && key === "f") { e.preventDefault(); search.current?.select(); return; }
    if (e.key === "Escape") {
      if (ids.length) select([]);
      else if (query) change({ ...criteria, query: "" });
      else if (filters) setFilters(false);
      else void getCurrentWindow().hide();
      return;
    }
    if (loading) return;
    if (target.tagName === "INPUT") {
      if (target === search.current && (e.key === "ArrowDown" || e.key === "Enter") && results.length) {
        e.preventDefault();
        document.querySelector<HTMLElement>(".fh-results")?.focus();
        select([results[0].id]);
      }
      return;
    }
    if (cmd && key === "a") { e.preventDefault(); select(results.map(f => f.id)); return; }
    if (!ids.length || missing) return;
    if (cmd && key === "c") { e.preventDefault(); void act(e.shiftKey ? "path" : "copy"); return; }
    if (target.closest("button") || !single) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      void act(e.key === " " ? "preview" : cmd ? "reveal" : "open");
    }
  }

  function nav(key: Section) {
    const Icon = sectionIcons[key];
    return <Button variant="ghost" key={key} aria-pressed={section === key && !currentCollection && (key !== "project" || !criteria.project)}
      onClick={() => view(key)}>
      {key === "project" ? <ThemedIcon kind="folder" size={16} classic={<Icon size={16}/>} /> : <Icon size={16}/>}
      {sections[key]}
    </Button>;
  }
  return <main className="fh theme-window-surface" onKeyDown={shortcuts}>
    <aside>
      <header data-tauri-drag-region>
        <MacWindowControls showPin={false} onClose={() => getCurrentWindow().hide()} onMinimize={() => getCurrentWindow().minimize()}/>
        <strong data-tauri-drag-region>{trUi("文件库", "File Library")}</strong>
      </header>
      <nav>
        {nav("recent")}{nav("used")}{nav("favorite")}{nav("temporary")}{nav("all")}
        {isMacPlatform() && <Button variant="ghost" onClick={() => void invoke("show_codexremote_window").catch(error)}
          title={trUi("管理文件、远程桌面和 Codex 权限", "Manage files, desktop and Codex access")}>
          <MonitorSmartphone size={16} aria-hidden/><span>{trUi("设备与权限", "Device access")}</span>
        </Button>}
        {!!settings?.collections.length && <h3>{trUi("智能集合", "Smart collections")}</h3>}
        {settings?.collections.map(item => <div key={item.name} className="fh-line">
          <Button variant="ghost" title={item.name} aria-pressed={currentCollection === item} onClick={() => {
            try { change(loadCollection(item.filter)); setFilters(true); } catch (e) { error(e); }
          }}><GalleryHorizontalEnd size={16}/><span>{item.name}</span></Button>
          <Button variant="ghost" density="compact" aria-label={trUi("删除集合 ", "Delete collection ") + item.name} onClick={() => { setCollection(item.name); setDialog("remove"); }}><X size={13}/></Button>
        </div>)}
        <h3>{trUi("整理", "Organize")}</h3>
        {nav("archive")}{nav("duplicates")}{nav("versions")}{nav("missing")}
        <h3>{trUi("项目", "Project")}</h3>
        {nav("project")}
        {projects.map(name => <Button key={name} title={name} variant="ghost"
          aria-pressed={section === "project" && criteria.project === name && !currentCollection}
          onClick={() => view("project", name)}>
          <ThemedIcon kind="folder" size={16} classic={<FolderOpen size={16}/>} /><span>{name}</span>
        </Button>)}
      </nav>
      <footer>
        <Button variant="ghost" disabled={!settings} onClick={() => setDialog("settings")}>
          <ThemedIcon kind="system" size={16} classic={<Settings size={16}/>} />{trUi("文件库设置", "Library settings")}
        </Button>
        <Button variant="ghost" aria-label={trUi("重新扫描目录", "Rescan folders")} title={trUi("重新扫描目录", "Rescan folders")} disabled={state?.busy}
          onClick={() => { void hub.scan().then(refresh).catch(error); }}><RefreshCw size={15}/></Button>
      </footer>
    </aside>
    <section className="fh-body">
      <header data-tauri-drag-region>
        <div className="fh-search">
          <ThemedIcon kind="search" size={16} classic={<Search size={16}/>} />
          <Input ref={search} autoFocus type="text" aria-label={trUi("搜索文件", "Search files")} placeholder={trUi("文件名、内容、标签，或「昨天的 PDF」", "Name, contents, tags or yesterday’s PDFs")}
            value={query} onChange={e => change({ ...criteria, query: e.target.value })}/>
          {query ? <Button density="compact" variant="ghost" aria-label={trUi("清空搜索", "Clear search")} onClick={() => change({ ...criteria, query: "" })}><X size={14}/></Button> : <kbd>⌘ F</kbd>}
        </div>
        <Button variant="primary" onClick={pick}><Plus size={16}/>{trUi("导入", "Import")}</Button>
      </header>
      <div className="fh-toolbar">
        <h2>{currentCollection?.name || (section === "project" && criteria.project) || sections[section]}</h2>
        <small>{results.length} {trUi("项", " items")}</small>
        <span className="fh-spacer"/>
        <Button density="compact" variant="ghost" aria-pressed={filters} onClick={() => setFilters(!filters)}>
          <ListFilter size={15}/>{trUi("筛选", "Filter")}{filterCount ? " " + filterCount : ""}
        </Button>
        <Select density="compact" aria-label={trUi("排序", "Sort")} value={criteria.sort} onValueChange={sort => change({ ...criteria, sort: sort as Criteria["sort"] })}>
          {Object.entries(sorts).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </Select>
        <div className="fh-switcher">
          {(Object.keys(layouts) as Layout[]).map(mode => {
            const [Icon, name] = layouts[mode];
            return <Button variant="ghost" density="compact" key={mode} aria-label={name} title={name}
              aria-pressed={layout === mode} onClick={() => setLayout(mode)}><Icon size={15}/></Button>;
          })}
        </div>
        <Button density="compact" variant="ghost" aria-label={trUi("预览栏", "Preview pane")} title={showPreview ? trUi("隐藏预览栏", "Hide preview pane") : trUi("显示预览栏", "Show preview pane")}
          aria-pressed={showPreview} onClick={() => setPreview(!showPreview)}><PanelRight size={16}/></Button>
      </div>
      {filters && <Filters value={criteria} files={files} set={change} projects={projects}
        save={() => { setCollection(""); setDialog("collection"); }}/>}
      {loading ? <div className="fh-empty">{trUi("正在读取文件库…", "Loading library…")}</div> : results.length
        ? <div className="fh-content">
          <FileList busy={!!state?.busy} ocr={!!settings?.ocr} files={results} criteria={criteria} layout={layout} ids={ids} select={select}
            context={(x, y) => setMenu({ getBoundingClientRect: () => new DOMRect(x, y, 0, 0) })}
            open={id => act("open", [id])} star={f => toggle("favorite", [f])}
            drag={items => {
              outgoing.current = new Set(items.map(f => f.path));
              void act("drag", items.map(f => f.id));
            }}/>
          {showPreview && single && state && <Preview key={single.id} file={single} state={state}
            details={() => setDialog({ file: single })} close={() => setPreview(false)}/>}
          {preview && !single && <div className="fh-preview fh-placeholder">
            <PanelRight size={32} strokeWidth={1.4}/>{trUi("选择单个文件以预览", "Choose one file for preview")}
          </div>}
        </div>
        : <Empty filtered={!!query || !!filterCount || !["all", "recent"].includes(section)}
            reset={() => view("all")} settings={() => setDialog("settings")} add={pick}/>}
      {ids.length > 0 && <FileActions selected={selected} runOption={option => {
        inform({ text: trUi("处理中…", "Working…") });
        void option.run().then(result => inform({ text: result || trUi("已完成", "Done") })).catch(error);
      }} menu={menu} setMenu={setMenu} act={act} toggle={toggle}
        archive={() => void add(selected.filter(f => !f.archived).map(f => f.path), "archive", "").catch(error)}
        canAnalyze={!!(settings?.content || settings?.ocr || settings?.ai)}
        details={file => setDialog({ file })} forget={() => setDialog({ forget: ids })}/>}
      {notice ? <footer className="fh-notice" role={notice.error ? "alert" : "status"}>
        <span>{notice.text}</span>
        {notice.undo && <Button density="compact" onClick={() => {
          void hub.undo(notice.undo!).then(() => { refresh(); inform({ text: trUi("已撤销收录", "Import undone") }); }).catch(error);
        }}>{trUi("撤销", "Undo")}</Button>}
        <Button density="compact" variant="ghost" aria-label={trUi("关闭提示", "Dismiss")} onClick={() => inform(undefined)}><X size={14}/></Button>
      </footer> : <footer role="status">
        <span title={state?.message}>{state?.busy ? trUi("正在建立索引…", "Indexing…") : state?.message || trUi("本地文件库", "Local library")}</span>
        <span>{trUi("⌘ 多选　⇧ 连选　空格预览", "⌘ Multi-select　⇧ Range　Space Preview")}</span>
      </footer>}
    </section>
    {drop && <div className="fh-drop"><Upload size={38}/>{trUi("松开以选择收录方式", "Drop to choose how to add files")}</div>}
    {dialog && typeof dialog === "object" && !("forget" in dialog) && ("file" in dialog
      ? <Details file={dialog.file} projects={projects} cancel={dismiss} changed={refresh}/>
      : <ImportSheet paths={dialog.paths} projects={projects} mode={section === "temporary" || section === "favorite" || section === "project" ? section : "archive"}
        project={criteria.project} submit={(mode, project) => add(dialog.paths, mode, project)} cancel={dismiss}/>)}
    {dialog === "settings" && settings && <Preferences initial={settings} projects={projects} cancel={dismiss}
      save={async next => { await hub.save(next); refresh(); inform({ text: trUi("设置已保存", "Settings saved") }); }}/>}
    {dialog === "collection" && settings && <Sheet title={trUi("保存为智能集合", "Save smart collection")} action={trUi("保存", "Save")} cancel={dismiss} disabled={!collection.trim()} submit={async () => {
      if (settings.collections.some(item => item.name === collection.trim())) throw new Error(trUi("已存在同名集合", "Collection name already exists"));
      await hub.save({ ...settings, collections: [...settings.collections, { name: collection.trim(), filter: JSON.stringify(criteria) }] });
      refresh();
    }}>
      <Input aria-label={trUi("集合名称", "Collection name")} placeholder={trUi("集合名称", "Collection name")} autoFocus value={collection} onChange={e => setCollection(e.target.value)}/>
      <p>{trUi("保存当前视图、搜索词和筛选条件，匹配的文件会自动更新。", "Save the current view, search and filters. Matches update automatically.")}</p>
    </Sheet>}
    {dialog === "remove" && settings && <Sheet title={trUi("删除智能集合", "Delete smart collection")} action={trUi("删除", "Delete")} cancel={dismiss} danger submit={async () => {
      await hub.save({ ...settings, collections: settings.collections.filter(c => c.name !== collection) }); refresh();
    }}><p>{trUi("删除「", "Delete “")}{collection}{trUi("」后，文件仍保留在文件库中。", "”? Files will remain in your library.")}</p></Sheet>}
    {typeof dialog === "object" && "forget" in dialog && <Sheet title={trUi("移出文件库", "Remove from library")} action={trUi("移出", "Remove")} cancel={dismiss} danger submit={async () => {
      await hub.action(dialog.forget, "forget"); select([]); refresh();
    }}><p>{trUi("移除所选", "Clear the index and tags for ")} {dialog.forget.length} {trUi("项的索引与标签，保留磁盘上的文件。", " items. Files on disk will be kept.")}</p></Sheet>}
  </main>;
}
