import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import {
  Archive, BookmarkPlus, CalendarDays, CircleAlert, Clock, Copy, Files, Folder, FolderOpen,
  GalleryHorizontalEnd, History, Inbox, Layers, LayoutGrid, List, ListFilter, Plus, RefreshCw, Search,
  PanelRight, Settings, Star, Upload, X, type LucideIcon,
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
const layouts = { list: [List, "列表"], grid: [LayoutGrid, "缩略图"], timeline: [CalendarDays, "时间线"] } as const;
type Dialog = "settings" | "collection" | { forget: number[] } | "remove" | { file: HubFile } | { paths: string[] };
type Action = Parameters<typeof hub.action>[1];

function Filters({ value, set, files, projects, save }: {
  value: Criteria; set: (criteria: Criteria) => void; files: HubFile[]; projects: string[]; save: () => void;
}) {
  const choices = {
    kind: ["类型", kinds], source: ["来源", unique(files.map(f => f.source))],
    tag: ["标签", unique(files.flatMap(f => f.tags))], project: ["项目", projects],
  } as const;
  return <div className="fh-filters">
    {(Object.keys(choices) as (keyof typeof choices)[]).map(key => {
      const [name, options] = choices[key];
      return <Select key={key} density="compact" aria-label={name} value={value[key]} onValueChange={v => set({ ...value, [key]: v })}>
        <option value="">全部{name}</option>
        {[...new Set([...options, value[key]])].filter(Boolean).map(v => <option key={v}>{v}</option>)}
      </Select>;
    })}
    <Select density="compact" aria-label="文件大小" value={value.size} onValueChange={size => set({ ...value, size: size as Criteria["size"] })}>
      {Object.entries(sizes).map(([v, text]) => <option key={v} value={v}>{text}</option>)}
    </Select>
    <Select density="compact" aria-label="时间" value={value.period} onValueChange={period => set({ ...value, period: period as Criteria["period"] })}>
      {Object.entries(periods).map(([v, text]) => <option key={v} value={v}>{text}</option>)}
    </Select>
    {value.period === "custom" && <>
      <Input density="compact" aria-label="起始日期" type="date" max={value.end} value={value.start} onChange={e => set({ ...value, start: e.target.value })}/>
      <Input density="compact" aria-label="截止日期" type="date" min={value.start} value={value.end} onChange={e => set({ ...value, end: e.target.value })}/>
    </>}
    <Button density="compact" variant="ghost" onClick={() => set({ ...defaults, section: value.section })}>重置</Button>
    <Button density="compact" onClick={save}><BookmarkPlus size={14}/>保存为集合</Button>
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
  const error = useCallback((e: unknown) => inform({ text: String(e), error: true }), []);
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
      const paths = await open({ title: "选择要收录的文件", multiple: true });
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
      if (action === "copy" || action === "path") inform({ text: action === "copy" ? "已复制文件" : "已复制路径" });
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
    if (dialog || menu || e.nativeEvent.isComposing || e.defaultPrevented || isSelectPopupTarget(e.target)) return;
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
        <strong data-tauri-drag-region>文件库</strong>
      </header>
      <nav>
        {nav("recent")}{nav("used")}{nav("favorite")}{nav("temporary")}{nav("all")}
        {!!settings?.collections.length && <h3>智能集合</h3>}
        {settings?.collections.map(item => <div key={item.name} className="fh-line">
          <Button variant="ghost" title={item.name} aria-pressed={currentCollection === item} onClick={() => {
            try { change(loadCollection(item.filter)); setFilters(true); } catch (e) { error(e); }
          }}><GalleryHorizontalEnd size={16}/><span>{item.name}</span></Button>
          <Button variant="ghost" density="compact" aria-label={"删除集合 " + item.name} onClick={() => { setCollection(item.name); setDialog("remove"); }}><X size={13}/></Button>
        </div>)}
        <h3>整理</h3>
        {nav("archive")}{nav("duplicates")}{nav("versions")}{nav("missing")}
        <h3>项目</h3>
        {nav("project")}
        {projects.map(name => <Button key={name} title={name} variant="ghost"
          aria-pressed={section === "project" && criteria.project === name && !currentCollection}
          onClick={() => view("project", name)}>
          <ThemedIcon kind="folder" size={16} classic={<FolderOpen size={16}/>} /><span>{name}</span>
        </Button>)}
      </nav>
      <footer>
        <Button variant="ghost" disabled={!settings} onClick={() => setDialog("settings")}>
          <ThemedIcon kind="system" size={16} classic={<Settings size={16}/>} />文件库设置
        </Button>
        <Button variant="ghost" aria-label="重新扫描目录" title="重新扫描目录" disabled={state?.busy}
          onClick={() => { void hub.scan().then(refresh).catch(error); }}><RefreshCw size={15}/></Button>
      </footer>
    </aside>
    <section className="fh-body">
      <header data-tauri-drag-region>
        <div className="fh-search">
          <ThemedIcon kind="search" size={16} classic={<Search size={16}/>} />
          <Input ref={search} autoFocus type="text" aria-label="搜索文件" placeholder="文件名、内容、标签，或「昨天的 PDF」"
            value={query} onChange={e => change({ ...criteria, query: e.target.value })}/>
          {query ? <Button density="compact" variant="ghost" aria-label="清空搜索" onClick={() => change({ ...criteria, query: "" })}><X size={14}/></Button> : <kbd>⌘ F</kbd>}
        </div>
        <Button variant="primary" onClick={pick}><Plus size={16}/>导入</Button>
      </header>
      <div className="fh-toolbar">
        <h2>{currentCollection?.name || (section === "project" && criteria.project) || sections[section]}</h2>
        <small>{results.length} 项</small>
        <span className="fh-spacer"/>
        <Button density="compact" variant="ghost" aria-pressed={filters} onClick={() => setFilters(!filters)}>
          <ListFilter size={15}/>筛选{filterCount ? " " + filterCount : ""}
        </Button>
        <Select density="compact" aria-label="排序" value={criteria.sort} onValueChange={sort => change({ ...criteria, sort: sort as Criteria["sort"] })}>
          {Object.entries(sorts).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </Select>
        <div className="fh-switcher">
          {(Object.keys(layouts) as Layout[]).map(mode => {
            const [Icon, name] = layouts[mode];
            return <Button variant="ghost" density="compact" key={mode} aria-label={name} title={name}
              aria-pressed={layout === mode} onClick={() => setLayout(mode)}><Icon size={15}/></Button>;
          })}
        </div>
        <Button density="compact" variant="ghost" aria-label="预览栏" title={showPreview ? "隐藏预览栏" : "显示预览栏"}
          aria-pressed={showPreview} onClick={() => setPreview(!showPreview)}><PanelRight size={16}/></Button>
      </div>
      {filters && <Filters value={criteria} files={files} set={change} projects={projects}
        save={() => { setCollection(""); setDialog("collection"); }}/>}
      {loading ? <div className="fh-empty">正在读取文件库…</div> : results.length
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
            <PanelRight size={32} strokeWidth={1.4}/>选择单个文件以预览
          </div>}
        </div>
        : <Empty filtered={!!query || !!filterCount || !["all", "recent"].includes(section)}
            reset={() => view("all")} settings={() => setDialog("settings")} add={pick}/>}
      {ids.length > 0 && <FileActions selected={selected} menu={menu} setMenu={setMenu} act={act} toggle={toggle}
        archive={() => void add(selected.filter(f => !f.archived).map(f => f.path), "archive", "").catch(error)}
        canAnalyze={!!(settings?.content || settings?.ocr || settings?.ai)}
        details={file => setDialog({ file })} forget={() => setDialog({ forget: ids })}/>}
      {notice ? <footer className="fh-notice" role={notice.error ? "alert" : "status"}>
        <span>{notice.text}</span>
        {notice.undo && <Button density="compact" onClick={() => {
          void hub.undo(notice.undo!).then(() => { refresh(); inform({ text: "已撤销收录" }); }).catch(error);
        }}>撤销</Button>}
        <Button density="compact" variant="ghost" aria-label="关闭提示" onClick={() => inform(undefined)}><X size={14}/></Button>
      </footer> : <footer role="status">
        <span title={state?.message}>{state?.busy ? "正在建立索引…" : state?.message || "本地文件库"}</span>
        <span>⌘ 多选　⇧ 连选　空格预览</span>
      </footer>}
    </section>
    {drop && <div className="fh-drop"><Upload size={38}/>松开以选择收录方式</div>}
    {dialog && typeof dialog === "object" && !("forget" in dialog) && ("file" in dialog
      ? <Details file={dialog.file} projects={projects} cancel={dismiss} changed={refresh}/>
      : <ImportSheet paths={dialog.paths} projects={projects} mode={section === "temporary" || section === "favorite" || section === "project" ? section : "archive"}
        project={criteria.project} submit={(mode, project) => add(dialog.paths, mode, project)} cancel={dismiss}/>)}
    {dialog === "settings" && settings && <Preferences initial={settings} projects={projects} cancel={dismiss}
      save={async next => { await hub.save(next); refresh(); inform({ text: "设置已保存" }); }}/>}
    {dialog === "collection" && settings && <Sheet title="保存为智能集合" action="保存" cancel={dismiss} disabled={!collection.trim()} submit={async () => {
      if (settings.collections.some(item => item.name === collection.trim())) throw new Error("已存在同名集合");
      await hub.save({ ...settings, collections: [...settings.collections, { name: collection.trim(), filter: JSON.stringify(criteria) }] });
      refresh();
    }}>
      <Input aria-label="集合名称" placeholder="集合名称" autoFocus value={collection} onChange={e => setCollection(e.target.value)}/>
      <p>保存当前视图、搜索词和筛选条件，匹配的文件会自动更新。</p>
    </Sheet>}
    {dialog === "remove" && settings && <Sheet title="删除智能集合" action="删除" cancel={dismiss} danger submit={async () => {
      await hub.save({ ...settings, collections: settings.collections.filter(c => c.name !== collection) }); refresh();
    }}><p>删除「{collection}」后，文件仍保留在文件库中。</p></Sheet>}
    {typeof dialog === "object" && "forget" in dialog && <Sheet title="移出文件库" action="移出" cancel={dismiss} danger submit={async () => {
      await hub.action(dialog.forget, "forget"); select([]); refresh();
    }}><p>移除所选 {dialog.forget.length} 项的索引与标签，保留磁盘上的文件。</p></Sheet>}
  </main>;
}
