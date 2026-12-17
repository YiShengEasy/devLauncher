import { Button, Input, TextArea, Select } from "@/components/ui/controls";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { invoke } from "@tauri-apps/api/core";
import { pickLocalPaths } from "./pickLocalPaths";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { File, Folder, FolderOpen, Link2, MessageSquare, TerminalSquare, RefreshCw } from "lucide-react";
import { ancestors, readSession, sessionKey, type LibraryPage } from "./workspaceSession";
import { captureNodes, type WorkView } from "./workViews";
import { WorkViewDialog, type ViewEdit } from "./WorkViewDialog";
import { CanvasSidebar, type CanvasPage } from "./CanvasSidebar";
import { FileBrowser } from "./FileBrowser";
import { FileCollection } from "./FileCollection";
import { DeliveryDialog, DeliveryHistory } from "./DeliveryDialog";
import { CanvasFilters, type FileView } from "./CanvasFilters";
import { filteredCanvas, type FilteredNode } from "./filteredCanvas";
import { useFileInventory } from "./useFileInventory";
import { MarkPicker } from "./MarkPicker";
import { applyMark, inScope, palette, type MarkColor } from "./colorMarks";
import { CreateHandle } from "./CreateHandle";
import { FilePreview } from "./FilePreview";
import { ProjectTerminal } from "../projecttasks/ProjectTerminal";
import {
  workspaceKey,
  readWorkspace,
  fileName,
  layoutCanvas,
  NODE_HEIGHT,
  NODE_WIDTH,
  PAGE_SIZE,
} from "./canvasModel";
import { useCanvasCamera } from "./useCanvasCamera";
import type { Workspace, FileNode, PlacedNode, Point } from "./canvasModel";
import "./projectcanvas.css";

interface Location {
  path: string;
  cwd: string;
  directory: boolean;
}
const homeCamera = { x: 0, y: 0, zoom: 1 };
type Listings = Record<string, FileNode[]>;
export function ProjectCanvas() {
  const [saved] = useState(() => {
    try { return { state: readWorkspace(localStorage) }; }
    catch (error) { return { error: String(error) }; }
  });
  if (!saved.state) return <p role="alert">画布记录读取失败，原记录已保留。{saved.error}</p>;
  return <CanvasWorkspace initial={saved.state} />;
}

function CanvasWorkspace({ initial }: { initial: Workspace }) {
  const native = "__TAURI_INTERNALS__" in window;
  const [state, setState] = useState(initial);
  const root = state.roots[0] ?? "";
  const [session] = useState(() => readSession(root));
  const [view, setView] = useState<FileView>(session.view);
  const [library, setLibrary] = useState<LibraryPage | null>(session.library);
  const [browserLocation, setBrowserLocation] = useState<{folder: string; file?: string}>();
  const [workViewId, setWorkViewId] = useState(session.workViewId);
  const workView = state.workViews.find(v => v.id === workViewId);
  const [viewEdit, setViewEdit] = useState<ViewEdit | null>(null);
  const fitWorkView = useRef(false);
  const [scope, setScope] = useState(session.scope);
  const [query, setQuery] = useState("");
  const [colorFilter, setColor] = useState<MarkColor | "">("");
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [filteredPositions, setFilteredPositions] = useState<Record<string, Point>>({});
  const mapCamera = useRef(session.mapCamera);
  const locations = useMemo(() => [...new Set([...state.roots, ...state.references.map(n=>n.path)])], [state.roots, state.references]);
  function markFiles(files: FileNode[], color: MarkColor | null) {
    setState(prev=>({ ...prev, marks: applyMark(prev.marks,files,color) }));
    setMenu(null);
    if (view === "marked" && files.some(f => f.path === previewPath) && (!color || (colorFilter && color !== colorFilter))) setPreviewPath("");
  }
  function browse(next: FileView, folder?: string) {
    setLibrary(null);
    setWorkViewId(""); setViewEdit(null); fitWorkView.current = false;
    if (!workView && next === view && (folder === undefined || folder === scope)) { setMenu(null); return; }
    if (!workView && view === "map") mapCamera.current = camera;
    setCamera(next === "map" ? mapCamera.current : homeCamera);
    if (folder !== undefined) setScope(folder);
    setQuery(""); setColor(""); setCollapsed(new Set()); setFilteredPositions({});
    navigationId.current++; setDestination("");
    setView(next); setMenu(null); setDraft(null); setLinkFrom("");
    setPreviewPath(""); setDetails(false);
  }
  function openPage(page: CanvasPage) {
    setBrowserLocation(undefined);
    if (page === "map" || page === "all" || page === "marked") {
      browse(page);
      return;
    }
    navigationId.current++; setDestination(""); setMenu(null); setLinkFrom(""); setTrace(null);
    setDraft(null); setLibrary(page);
  }
  const [sidebar, setSidebar] = useState(session.sidebar);
  const [recent, setRecent] = useState(session.recent);
  const [searchFocus, setSearchFocus] = useState(0);
  const [destination, setDestination] = useState("");
  const navigationId = useRef(0);
  const { camera, setCamera, viewport, scale } = useCanvasCamera(session.camera);
  const zoom = camera.zoom;
  const pan = useRef<Point | null>(null);
  const [draft, setDraft] = useState<{ folder: string; kind: string; name: string; position?: Point; anchor?: Point } | null>(null);
  const [creating, setCreating] = useState(false);
  const createLock = useRef(false);
  const [listings, setListings] = useState<Listings>({});
  const revealCreated = useRef(new Map<string, string>());
  const [limits, setLimits] = useState<Record<string, number>>(session.limits);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const [selection, setSelection] = useState<string[]>(session.selection);
  const select = useCallback((path: string) => setSelection([path]), []);
  const [trace, setTrace] = useState<{ node: PlacedNode; point: Point } | null>(null);
  const [menu, setMenu] = useState<Point | null>(null);
  const [details, setDetails] = useState(session.details);
  const [previewPath, setPreviewPath] = useState(session.previewPath);
  const [linkFrom, setLinkFrom] = useState("");
  const [term, setTerm] = useState<{ cwd: string; id: number; launch?: { spec: [string, string[]]; title: string } } | null>(null);
  const [showTerm, setShowTerm] = useState(false);
  const [tick, refresh] = useState(0);
  const cache = useRef(new Map<string, FileNode[]>());
  const panel = useRef<HTMLDivElement>(null);
  const drag = useRef<{ path: string; start: Point; origin: Point; moved: boolean } | null>(null);
  const [moving, setMoving] = useState<{ path: string; pos: Point } | null>(null);
  const suppressClick = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault(); setSidebar(true); setSearchFocus(n => n + 1);
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  useEffect(() => {
    const save = () => {
      try { localStorage.setItem(sessionKey, JSON.stringify({ camera, workViewId, mapCamera: !workView && view === "map" ? camera : mapCamera.current, selection, recent, sidebar, limits, previewPath, details, view, scope, library })); }
      catch { setMessage("工作区视图未能保存到本机"); }
    };
    const timer = setTimeout(save, 120);
    window.addEventListener("pagehide", save);
    return () => { clearTimeout(timer); window.removeEventListener("pagehide", save); };
  }, [camera, selection, recent, sidebar, limits, previewPath, details, view, scope, library, workViewId, workView]);
  const report = (e: unknown) => setMessage(String(e));
  useEffect(() => {
    if (!native) return;
    let live = true;
    for (const folder of state.expanded) {
      if (cache.current.has(folder)) continue;
      invoke<FileNode[]>("project_canvas_list", { folder })
        .then((entries) => {
          if (!live) return;
          const created = revealCreated.current.get(folder);
          if (created) {
            const index = entries.findIndex((entry) => entry.path === created);
            if (index >= PAGE_SIZE) setLimits((prev) => ({ ...prev, [folder]: Math.max(prev[folder] ?? 0, index + 1) }));
            revealCreated.current.delete(folder);
          }
          cache.current.set(folder, entries);
          setListings((prev) => ({ ...prev, [folder]: entries }));
        })
        .catch((e) => {
          if (live) setErrors((prev) => ({ ...prev, [folder]: String(e) }));
        });
    }
    return () => {
      live = false;
    };
  }, [root, native, state.expanded, tick]);
  useEffect(() => {
    try {
      localStorage.setItem(workspaceKey, JSON.stringify(state));
    } catch (e) {
      setMessage("画布未保存：" + String(e));
    }
  }, [root, state]);
  useEffect(() => {
    if (!menu) return;
    const outside = (e: PointerEvent) => {
      if (!(e.target as Element).closest(".pc-menu")) setMenu(null);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [menu]);

  const validScope = scope && locations.some(p => inScope(scope, p)) ? scope : "";
  const scanLocations = useMemo(() => validScope ? [validScope] : locations, [validScope, locations]);
  const anchors = useMemo(() => validScope ? [validScope] : locations.filter(path =>
    state.roots.includes(path) || !locations.some(p => p !== path && inScope(path, p))), [validScope, locations, state.roots]);
  const inventory = useFileInventory(native && !library && view === "all", scanLocations, tick);
  const filtered = useMemo(() => view === "map" ? undefined :
    filteredCanvas(view, inventory.entries, anchors, state.marks, query, colorFilter, collapsed),
    [view, inventory.entries, anchors, state.marks, query, colorFilter, collapsed]);
  const layout = useMemo<FilteredNode[]>(() => {
    if (workView) return workView.nodes;
    if (filtered) return Object.keys(filteredPositions).length
      ? filtered.nodes.map(n => filteredPositions[n.path] ? { ...n, ...filteredPositions[n.path] } : n)
      : filtered.nodes;
    return layoutCanvas(state.roots, state, listings, limits);
  }, [filtered, filteredPositions, state, listings, limits, workView]);
  const nodes = useMemo(() => moving ? layout.map(n => n.path === moving.path ? { ...n, ...moving.pos } : n) : layout, [layout, moving]);
  const byPath = useMemo(() => new Map(nodes.map(n => [n.path, n])), [nodes]);
  const selectedNodes = selection.flatMap(path => {
    const node = byPath.get(path);
    return node && !node.contextOnly ? [node] : [];
  });
  const [size, setSize] = useState({ width: 1000, height: 720 });
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setSize({ width: el.clientWidth, height: el.clientHeight }));
    observer.observe(el);
    return () => observer.disconnect();
  }, [viewport]);
  const rows = useMemo(() => filtered ? [...nodes].sort((a,b) => a.y - b.y) : [], [filtered, nodes]);
  const visible = useMemo(() => {
    if (!filtered) return nodes;
    const left = -camera.x / zoom - 64, top = -camera.y / zoom - 64;
    const right = (size.width - camera.x) / zoom + 64, bottom = (size.height - camera.y) / zoom + 64;
    let low = 0, high = rows.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (rows[mid].y + NODE_HEIGHT < top) low = mid + 1; else high = mid;
    }
    const result = [];
    for (let i = low; i < rows.length && rows[i].y <= bottom; i++) {
      const n = rows[i];
      if (n.x + NODE_WIDTH >= left && n.x <= right) result.push(n);
    }
    const dragged = moving && byPath.get(moving.path);
    if (dragged && !result.includes(dragged)) result.push(dragged);
    return result;
  }, [filtered, nodes, rows, byPath, camera, zoom, size, moving]);
  const active = selectedNodes.length === 1 ? selectedNodes[0] : undefined;
  const multiple = selectedNodes.length > 1;
  const [delivery, setDelivery] = useState<string[] | null>(null);
  const canDeliver = native && selectedNodes.length > 0 && selectedNodes.every(node => !node.directory);
  function openWorkView(id: string) {
    if (!workView && view === "map") mapCamera.current = camera;
    setWorkViewId(id); setView("map"); setLibrary(null); setMenu(null); setDraft(null);
    setTrace(null); setMoving(null); setLinkFrom(""); setPreviewPath(""); setDetails(false);
    setSelection([]); navigationId.current++; setDestination(""); setFitRequested(false);
    fitWorkView.current = true;
    if (id === workViewId && !library) { frame(nodes, 1); fitWorkView.current = false; }
  }
  useEffect(() => {
    if (workView && !library && fitWorkView.current) {
      frame(workView.nodes, 1); fitWorkView.current = false;
    }
  }, [workView, library]);
  function editView(action: ViewEdit) {
    setMenu(null); setViewEdit(action);
  }
  function saveView(name: string) {
    if (viewEdit === "save" && selectedNodes.length) {
      const saved: WorkView = { id: crypto.randomUUID(), name, nodes: captureNodes(selectedNodes) };
      setState(s => ({ ...s, workViews: [...s.workViews, saved] }));
      openWorkView(saved.id);
    } else if (workView && viewEdit === "rename") {
      setState(s => ({ ...s, workViews: s.workViews.map(v => v.id === workView.id ? { ...v, name } : v) }));
    } else if (workView && viewEdit === "delete") {
      setState(s => ({ ...s, workViews: s.workViews.filter(v => v.id !== workView.id) }));
      browse("map");
    }
    setViewEdit(null);
  }
  function startDelivery() {
    setMenu(null);
    setDelivery(selectedNodes.map(node => node.path));
  }

  function canvasPoint(screen: Point) {
    const plane = viewport.current!.querySelector(".pc-plane")!.getBoundingClientRect();
    return { x: (screen.x - plane.left) / zoom, y: (screen.y - plane.top) / zoom };
  }
  function dropCreate(node: PlacedNode, screen: Point, dragged: boolean) {
    const rect = viewport.current!.getBoundingClientRect();
    if (screen.x < rect.left || screen.x > rect.right || screen.y < rect.top || screen.y > rect.bottom) return;
    const position = canvasPoint(screen);
    if (!dragged) {
      position.x = node.x + NODE_WIDTH + 48;
      position.y = node.y;
    }
    select(node.path);
    setMenu(null);
    setDraft({ folder: node.path, kind: "file", name: "", position, anchor: screen });
    setMessage("");
  }
  const [runnablePath, setRunnablePath] = useState("");
  const activeFile = active && !active.directory ? active.path : "";
  useEffect(() => {
    let live = true;
    setRunnablePath("");
    if (native && activeFile) {
      invoke<[string, string[]] | null>("project_canvas_runner", { path: activeFile })
        .then((spec) => { if (live && spec) setRunnablePath(activeFile); })
        .catch(() => {});
    }
    return () => { live = false; };
  }, [activeFile, native]);
  function previewFile(path: string) {
    setMenu(null);
    setDetails(false);
    setPreviewPath(path);
    setRecent(prev => [path, ...prev.filter(p => p !== path)].slice(0, 10));
  }
  async function executeFile(path: string) {
    setMenu(null);
    try {
      const [loc, spec] = await Promise.all([
        invoke<Location>("project_canvas_location", { path }),
        invoke<[string, string[]] | null>("project_canvas_runner", { path }),
      ]);
      if (!spec) throw new Error("当前文件无法执行");
      const launch = { spec, title: fileName(path) };
      setTerm((prev) => ({ cwd: loc.cwd, id: (prev?.id ?? 0) + 1, launch }));
      setShowTerm(true);
    } catch (error) { report(error); }
  }
  const { width, height } = useMemo(() => {
    let width = 420, height = 200;
    for (const n of nodes) {
      width = Math.max(width, n.x + NODE_WIDTH + 32);
      height = Math.max(height, n.y + NODE_HEIGHT + 32);
    }
    return { width, height };
  }, [nodes]);
  function toggle(path: string) {
    if (view !== "map") {
      setCollapsed(prev => {
        const next = new Set(prev);
        if (next.has(path)) next.delete(path); else next.add(path);
        return next;
      });
    } else setState(s => ({ ...s, expanded: s.expanded.includes(path) ?
      s.expanded.filter(p => p !== path) : [...s.expanded, path] }));
  }
  function reload() {
    cache.current.clear();
    setListings({});
    setErrors({});
    refresh((n) => n + 1);
  }
  async function addProjects() {
    try {
      const paths = await pickLocalPaths("folder", "添加顶层项目", true);
      if (!paths.length) return;
      setState((s) => ({ ...s, roots: [...new Set([...s.roots, ...paths])],
        expanded: [...new Set([...s.expanded, ...paths])] }));
      browse("map");
      select(paths[0]);
      setMessage("");
      setFitRequested(true);
    } catch (e) { report(e); }
  }
  const [fitRequested, setFitRequested] = useState(false);
  function frame(items: PlacedNode[], maxZoom: number) {
    const view = viewport.current;
    if (!view || !items.length) return;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const node of items) {
      left = Math.min(left, node.x); top = Math.min(top, node.y);
      right = Math.max(right, node.x + NODE_WIDTH); bottom = Math.max(bottom, node.y + NODE_HEIGHT);
    }
    const z = Math.max(0.01, Math.min(maxZoom, (view.clientWidth - 48) / (right - left), (view.clientHeight - 48) / (bottom - top)));
    setCamera({ zoom: z, x: (view.clientWidth - (right + left) * z) / 2, y: (view.clientHeight - (bottom + top) * z) / 2 });
  }
  async function navigate(path: string, showNote = false) {
    const id = ++navigationId.current;
    setDestination("");
    try {
      const location = await invoke<Location>("project_canvas_location", { path });
      if (id !== navigationId.current) return;
      const target = byPath.get(path);
      if (!target || target.contextOnly) {
        if (locations.includes(path)) {
          browse("map");
        } else {
          const folders = ancestors(path, [...state.roots, ...state.references.filter(n => n.directory).map(n => n.path)]);
          if (!folders.length) throw new Error("该文件已移出工作区，请重新添加项目或引用。");
          const branch = await Promise.all(folders.map(folder => invoke<FileNode[]>("project_canvas_list", { folder })));
          if (id !== navigationId.current) return;
          const indices = branch.map((entries, i) => entries.findIndex(node => node.path === (folders[i + 1] ?? path)));
          if (indices.some(at => at < 0)) {
            // Hidden and generated entries are available in the full file canvas.
            browse("all", folders[folders.length - 1]);
            setQuery(""); setCollapsed(new Set());
          } else {
            browse("map");
            folders.forEach((folder, i) => cache.current.set(folder, branch[i]));
            setListings(prev => ({ ...prev, ...Object.fromEntries(folders.map((p,i) => [p, branch[i]])) }));
            setLimits(prev => {
              const next = { ...prev };
              folders.forEach((p,i) => { next[p] = Math.max(next[p] || PAGE_SIZE, indices[i] + 1); });
              return next;
            });
            setState(s => ({ ...s, expanded: [...new Set([...s.expanded, ...folders])] }));
          }
        }
      }
      setLibrary(null);
      select(path); setMenu(null); setMessage("");
      if (location.directory || showNote) setPreviewPath(""); else previewFile(path);
      setDetails(showNote);
      setDestination(path);
    } catch (error) { if (id === navigationId.current) report(error); }
  }
  useEffect(() => {
    const target = destination && byPath.get(destination);
    if (!library && target) { frame(selection.includes(target.path) ? selectedNodes : [target], 1); setDestination(""); }
  }, [destination, nodes, library]);
  async function browseNode(node: FileNode) {
    setMenu(null);
    const id = ++navigationId.current;
    try {
      const location = await invoke<Location>("project_canvas_location", { path: node.path });
      if (id !== navigationId.current || !mounted.current) return;
      openPage("browser");
      setBrowserLocation({folder: location.cwd, file: location.directory ? undefined : location.path});
    } catch (error) { if (id === navigationId.current) report(error); }
  }
  function focusSelection() {
    frame(selectedNodes, 2);
    setMenu(null);
  }
  useEffect(() => {
    if (fitRequested && state.roots.every((p) => listings[p] || errors[p] || !state.expanded.includes(p))) {
      frame(nodes, 1); setFitRequested(false);
    }
  }, [fitRequested, listings, errors, state]);
  async function startCreate(kind: string) {
    if (!active) return;
    setMenu(null);
    try {
      const loc = await invoke<Location>("project_canvas_location", { path: active.path });
      setDraft({ folder: loc.cwd, kind, name: "" });
      setMessage("");
    } catch (e) { report(e); }
  }
  async function create() {
    if (!draft || createLock.current) return;
    createLock.current = true;
    setCreating(true);
    try {
      const ext = draft.kind === "word" ? ".docx" : draft.kind === "excel" ? ".xlsx" : "";
      const name = draft.name.toLowerCase().endsWith(ext) ? draft.name : draft.name + ext;
      const entry = await invoke<FileNode>("project_canvas_create", {
        folder: draft.folder, name, kind: draft.kind === "folder" ? "folder" : "file",
      });
      setDraft(null);
      setMessage("已创建 " + entry.path);
      setState((s) => ({ ...s,
        workViews: workView ? s.workViews.map(v => {
          if (v.id !== workView.id) return v;
          const parent = v.nodes.find(n => n.path === draft.folder);
          const pos = draft.position ?? { x: (parent?.x ?? 0) + 246, y: Math.max(...v.nodes.map(n => n.y)) + 39 };
          return { ...v, nodes: [...v.nodes, { ...entry, ...pos, parent: parent?.path }] };
        }) : s.workViews,
        positions: { ...s.positions,
          ...(!workView && view === "map" && draft.position ? { [entry.path]: draft.position } : {}) },
        expanded: [...new Set([...s.expanded, draft.folder])],
        references: view!=="map" || nodes.some((n) => n.path === draft.folder) ? s.references :
          [...s.references, { name: fileName(draft.folder), path: draft.folder, directory: true }] }));
      cache.current.delete(draft.folder);
      revealCreated.current.set(draft.folder, entry.path);
      refresh((n) => n + 1);
      select(entry.path);
      if (view !== "map") {
        browse("all", draft.folder);
        setCollapsed(new Set()); setQuery("");
        if (draft.position && view === "all" && validScope === draft.folder)
          setFilteredPositions(prev => ({ ...prev, [entry.path]: draft.position! }));
        setDestination(entry.path);
      }
    } catch (e) { report(e); }
    finally { createLock.current = false; setCreating(false); }
  }
  function pick(node: PlacedNode, extend: boolean) {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if (extend && !linkFrom) {
      setSelection((paths) => paths.includes(node.path) ? paths.filter((p) => p !== node.path) : [...paths, node.path]);
      setMenu(null);
      return;
    }
    select(node.path);
    setMenu(null);
    if (linkFrom && linkFrom !== node.path) {
      setState((s) =>
        s.links.some((l) => l.from === linkFrom && l.to === node.path)
          ? s
          : { ...s, links: [...s.links, { from: linkFrom, to: node.path, label: "关联" }] },
      );
      setLinkFrom("");
      setDetails(true);
    }
  }
  async function useLocation(node: FileNode, action: "finder" | "terminal") {
    setMenu(null);
    setMessage("");
    try {
      const loc = await invoke<Location>("project_canvas_location", { path: node.path });
      if (!mounted.current) return;
      if (action === "finder") await revealItemInDir(loc.path);
      else {
        setTerm((prev) => ({ cwd: loc.cwd, id: (prev?.id ?? 0) + 1 }));
        setShowTerm(true);
      }
    } catch (e) {
      report(e);
    }
  }
  const attachPaths = useCallback(
    async (paths: string[]) => {
      const items: Location[] = [];
      for (let i = 0; i < paths.length; i += 32) {
        items.push(...await Promise.all(paths.slice(i, i + 32).map(path =>
          invoke<Location>("project_canvas_location", { path }))));
      }
      if (!mounted.current || items.length === 0) return;
      setState((previous) => {
        const refs = new Map(previous.references.map((node) => [node.path, node]));
        for (const item of items) {
          if (!previous.roots.includes(item.path)) {
            refs.set(item.path, { path: item.path, name: fileName(item.path), directory: item.directory });
          }
        }
        const workViews = previous.workViews.map(v => {
          if (v.id !== workViewId) return v;
          const existing = new Set(v.nodes.map(n => n.path));
          let y = v.nodes.reduce((bottom, n) => Math.max(bottom, n.y), 0);
          const additions = items.flatMap(item => {
            if (existing.has(item.path)) return [];
            existing.add(item.path); y += 39;
            return [{ path: item.path, name: fileName(item.path), directory: item.directory, x: 20, y }];
          });
          return { ...v, nodes: [...v.nodes, ...additions] };
        });
        return { ...previous, references: [...refs.values()], workViews };
      });
      setSelection(items.map(item => item.path));
      if (workViewId) setDestination(items[0].path);
      setMessage("");
    },
    [workViewId],
  );

  async function addRefs(directory: boolean) {
    try {
      const paths = await pickLocalPaths(directory ? "folder" : "file", directory ? "引用本地文件夹" : "引用本地文件", true);
      if (paths.length) await attachPaths(paths);
    } catch (error) {
      report(error);
    }
  }

  useEffect(() => {
    if (!native) return;
    let live = true;
    const listener = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (!live || payload.type !== "drop") return;
      const area = panel.current?.querySelector(".pc-scroll")?.getBoundingClientRect();
      const x = payload.position.x / window.devicePixelRatio;
      const y = payload.position.y / window.devicePixelRatio;
      if (area && x >= area.left && x <= area.right && y >= area.top && y <= area.bottom) {
        void attachPaths(payload.paths).catch(report);
      }
    });
    listener.catch((error) => {
      if (live) report(error);
    });
    return () => {
      live = false;
      void listener.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [native, attachPaths]);
  function context(node: PlacedNode, x: number, y: number) {
    if (!selection.includes(node.path)) select(node.path);
    setLinkFrom("");
    setMenu({
      x: Math.max(5, Math.min(x, window.innerWidth - 216)),
      y: Math.max(5, Math.min(y, window.innerHeight - 330)),
    });
  }
  function edge(from: PlacedNode, to: PlacedNode, label?: string) {
    const x = from.x + NODE_WIDTH,
      y = from.y + NODE_HEIGHT / 2,
      end = to.x,
      ey = to.y + NODE_HEIGHT / 2;
    const bend = (x + end) / 2;
    return (
      <g key={JSON.stringify([from.path, to.path, label])} className={label ? "pc-relation" : ""}>
        <path d={`M${x} ${y} C${bend} ${y} ${bend} ${ey} ${end} ${ey}`} />
        {label && (
          <text x={bend} y={(y + ey) / 2 - 4} textAnchor="middle">
            {label}
          </text>
        )}
      </g>
    );
  }
  const linked = state.links.filter((l) => l.from === active?.path || l.to === active?.path);
  const finderLabel = navigator.platform.startsWith("Mac") ? "在 Finder 中显示" : "在文件管理器中显示";
  return (
    <section
      className="pc"
      ref={panel}
      aria-label="项目文件画布"
      onKeyDown={(e) => {
        if (e.key === "Escape" && (menu || linkFrom || details || draft || multiple || trace)) {
          e.stopPropagation();
          setMenu(null);
          setLinkFrom("");
          setDetails(false);
          if (!creating) setDraft(null);
          setTrace(null);
          if (multiple && !menu) setSelection([]);
        }
      }}
    >
      <CanvasSidebar page={library ?? (workView ? undefined : view)} views={state.workViews} currentView={library ? "" : workViewId} openView={openWorkView} onPage={openPage} expanded={sidebar} toggle={() => setSidebar(s => !s)}
        roots={state.roots} active={active?.path} searchFocus={searchFocus} navigate={p => void navigate(p)}
        addProjects={() => void addProjects()} native={native}/>
      <div className="pc-page-stack">
      {library === "browser" && <FileBrowser terminal={node => void useLocation(node, "terminal")}
        initialLocation={browserLocation} marks={state.marks}
        isInWorkspace={node => locations.some(path => inScope(node.path, path))}
        mark={(files, color) => setState(prev => {
          const covered = [...prev.roots, ...prev.references.map(n => n.path)];
          const additions = color ? files.filter(n => !covered.some(path => inScope(n.path, path))) : [];
          return { ...prev, references: [...prev.references, ...additions.map(({path,name,directory}) => ({path,name,directory}))],
            marks: applyMark(prev.marks, files, color) };
        })}
        reference={async files => {
          await attachPaths(files.map(n => n.path));
          if (workView) setLibrary(null); else browse("map");
          setDestination(files[0].path);
        }}/>}
      {library === "history" && <DeliveryHistory/>}
      {(library === "recent" || library === "notes") && <FileCollection key={library} page={library} notes={state.notes}
        recent={recent} open={p => void navigate(p, library === "notes")}/>}
      <div className="pc-canvas-content" hidden={!!library}>
      <header className="pc-bar">
        <h1 className="pc-workspace-title">{workView?.name ?? { map: "项目导图", all: "全部文件", marked: "标色文件" }[view]}</h1>
        <Button disabled={!selectedNodes.length} title="选中一个或多个节点，保存为命名视图" onClick={() => editView("save")}>保存工作视图</Button>
        {workView && <>
          <Button onClick={() => editView("rename")}>重命名视图</Button>
          <Button onClick={() => editView("delete")}>删除视图</Button>
        </>}
        <Button disabled={!native || !active} onClick={() => void startCreate("file")}>新建…</Button>
        <Button disabled={!native} onClick={() => void addRefs(false)}>
          引用文件
        </Button>
        <Button disabled={!native} onClick={() => void addRefs(true)}>
          引用文件夹
        </Button>
        <Button disabled={!root || !native} title="刷新目录" aria-label="刷新目录" onClick={reload}>
          <RefreshCw size={14} />
        </Button>
        <Button disabled={!active} aria-pressed={details} onClick={() => { setPreviewPath(""); setDetails(v => !v); }}>
          详情
        </Button>
      </header>
      {viewEdit && <WorkViewDialog mode={viewEdit} initialName={viewEdit === "save" ? "" : workView?.name ?? ""}
        names={state.workViews.filter(v => viewEdit !== "rename" || v.id !== workViewId).map(v => v.name)}
        count={selectedNodes.length} submit={saveView} close={() => setViewEdit(null)}/>}
      {!native && <p className="pc-status">请在桌面版项目画布中打开本地项目。</p>}
      {!root && !state.references.length && <p className="pc-status">添加一个或多个本地项目目录以展开画布。</p>}
      {draft && <form className={draft.anchor ? "pc-create pc-create-popup" : "pc-create"} style={draft.anchor ? {
          left: Math.max(4, Math.min(draft.anchor.x, window.innerWidth - 292)),
          top: Math.max(4, Math.min(draft.anchor.y, window.innerHeight - 150)),
        } : undefined} onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <code title={draft.folder}>{draft.folder}</code>
        <Select disabled={creating} aria-label="新建类型" value={draft.kind} onValueChange={value => setDraft({ ...draft, kind: value })}>
          <option value="file">文件</option><option value="folder">文件夹</option>
          <option value="word">Word 文档</option><option value="excel">Excel 工作簿</option>
        </Select>
        <Input autoFocus disabled={creating} aria-label="名称" placeholder="输入名称" required value={draft.name}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        <Button type="submit" disabled={creating || !draft.name.trim()}>创建</Button>
        <Button type="button" disabled={creating} onClick={() => setDraft(null)}>取消</Button>
      </form>}
      {linkFrom && (
        <div className="pc-status">
          选择与「{fileName(linkFrom)}」关联的节点 <Button onClick={() => setLinkFrom("")}>取消</Button>
        </div>
      )}
      <div className="pc-main">
        <div className="pc-stage">
        {view !== "map" && filtered && <CanvasFilters view={view} locations={locations} scope={validScope}
          setScope={p => browse(view, p)} query={query} color={colorFilter} count={filtered.count} scanning={inventory.scanning}
          setQuery={q => { setQuery(q); setCollapsed(new Set()); setCamera(homeCamera); }}
          setColor={c => { setColor(c); setCollapsed(new Set()); setCamera(homeCamera); }}/>}
        {inventory.notice && <p className="pc-status" role="alert">{inventory.notice} <Button onClick={reload}>重试</Button></p>}
        {filtered && !filtered.count && !inventory.scanning && <p className="pc-empty" role="status">
          {query ? "没有匹配的文件" : view === "marked" ? "当前范围没有匹配的标色节点" : "当前范围没有可显示的文件"}
        </p>}
        <div className="pc-view-tools" aria-label="画布视图">        <Button aria-label="缩小" onClick={() => scale(1 / 1.25)}>−</Button>
        <Button title="点击恢复 100% · 滚轮或双指捏合缩放，拖动空白处平移" onClick={() => scale(1 / zoom)}>{Number((zoom * 100).toFixed(1))}%</Button>
        <Button aria-label="放大" onClick={() => scale(1.25)}>＋</Button>
        <Button onClick={() => frame(nodes, 1)} disabled={!nodes.length}>适应画布</Button>
        <Button disabled={!selectedNodes.length} onClick={focusSelection} title="⌘、Ctrl 或 Shift 点击可多选">放大到选中</Button>
        </div>
        <div className="pc-scroll" ref={viewport} aria-label="拖入文件以添加引用"
          onPointerDown={(e) => {
            if (e.button !== 0 || (e.target as Element).closest(".pc-node")) return;
            pan.current = { x: e.clientX, y: e.clientY };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (!pan.current) return;
            const dx = e.clientX - pan.current.x, dy = e.clientY - pan.current.y;
            pan.current = { x: e.clientX, y: e.clientY };
            setCamera((c) => ({ ...c, x: c.x + dx, y: c.y + dy }));
          }}
          onLostPointerCapture={() => { pan.current = null; }}>
            <div className="pc-plane" style={{ width, height, transform: `translate(${camera.x}px, ${camera.y}px) scale(${zoom})` }}>
              <svg width={width} height={height} className="pc-edges" aria-hidden="true">
                {visible.map((n) => {
                  const parent = n.parent && byPath.get(n.parent);
                  return parent && edge(parent, n);
                })}
                {state.links.map((l) => {
                  const a = byPath.get(l.from),
                    b = byPath.get(l.to);
                  return a && b && !a.contextOnly && !b.contextOnly && edge(a, b, l.label);
                })}
                {trace && <line className="pc-trace" x1={trace.node.x + NODE_WIDTH} y1={trace.node.y + NODE_HEIGHT / 2}
                  x2={trace.point.x} y2={trace.point.y} />}
              </svg>
              {visible.map((n) => {
                if (n.contextOnly) return <div key={n.path} className="pc-context" title={n.path}
                  style={{ left: n.x, top: n.y, width: NODE_WIDTH, height: NODE_HEIGHT }}><Folder size={14}/>{n.name}</div>;
                const hasChildren = !workView && (!filtered || filtered.children.has(n.path));
                const expanded = workView ? false : filtered ? hasChildren && !collapsed.has(n.path) : state.expanded.includes(n.path);
                return (
                  <div
                    className="pc-node"
                    key={n.path}
                    data-active={selection.includes(n.path)}
                    style={{ left: n.x, top: n.y, width: NODE_WIDTH, height: NODE_HEIGHT, borderLeft: state.marks[n.path] ? "4px solid "+palette[state.marks[n.path].color].hex : undefined }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      context(n, e.clientX, e.clientY);
                    }}
                  >
                    {n.directory ? (
                      <Button
                        className="pc-folder"
                        aria-label={(expanded ? "折叠 " : "展开 ") + n.name}
                        disabled={!hasChildren}
                        aria-expanded={expanded}
                        onClick={() => {
                          select(n.path);
                          toggle(n.path);
                        }}
                      >
                        {expanded ? <FolderOpen size={14} /> : <Folder size={14} />}
                      </Button>
                    ) : (
                      <File size={14} />
                    )}
                    <Button
                      className="pc-name"
                      title={n.path}
                      aria-pressed={selection.includes(n.path)}
                      onClick={(e) => pick(n, e.metaKey || e.ctrlKey || e.shiftKey)}
                      onDoubleClick={() => {
                        if (n.directory) { if (workView) browse("all", n.path); else if (hasChildren) toggle(n.path); }
                        else previewFile(n.path);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                          e.preventDefault();
                          const r = e.currentTarget.getBoundingClientRect();
                          context(n, r.left, r.bottom);
                        }
                      }}
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        suppressClick.current = false;
                        drag.current = {
                          path: n.path,
                          start: { x: e.clientX, y: e.clientY },
                          origin: { x: n.x, y: n.y },
                          moved: false,
                        };
                        e.currentTarget.setPointerCapture(e.pointerId);
                      }}
                      onPointerMove={(e) => {
                        const v = drag.current;
                        if (!v || v.path !== n.path) return;
                        const dx = (e.clientX - v.start.x) / zoom,
                          dy = (e.clientY - v.start.y) / zoom;
                        if (!v.moved && Math.hypot(dx, dy) < 4) return;
                        v.moved = true;
                        setMoving({
                          path: n.path,
                          pos: { x: Math.max(0, v.origin.x + dx), y: Math.max(0, v.origin.y + dy) },
                        });
                      }}
                      onPointerCancel={() => {
                        drag.current = null;
                        setMoving(null);
                      }}
                      onPointerUp={(e) => {
                        const v = drag.current;
                        drag.current = null;
                        setMoving(null);
                        if (!v?.moved) return;
                        suppressClick.current = true;
                        const pos = {
                          x: Math.max(0, v.origin.x + (e.clientX - v.start.x) / zoom),
                          y: Math.max(0, v.origin.y + (e.clientY - v.start.y) / zoom),
                        };
                        if (workView) setState(s => ({ ...s, workViews: s.workViews.map(v => v.id === workView.id ?
                          { ...v, nodes: v.nodes.map(item => item.path === n.path ? { ...item, ...pos } : item) } : v) }));
                        else if (view === "map") setState((s) => ({ ...s, positions: { ...s.positions, [n.path]: pos } }));
                        else setFilteredPositions(prev => ({ ...prev, [n.path]: pos }));
                      }}
                    >
                      {n.name}
                    </Button>
                    {n.directory && <CreateHandle node={n} disabled={!native || creating}
                      onTrace={(node, point) => setTrace(point ? { node, point: canvasPoint(point) } : null)}
                      onDrop={dropCreate} />}
                    {state.references.some((r) => r.path === n.path) && <Link2 size={12} />}
                    {state.notes[n.path] && <MessageSquare size={12} />}
                  </div>
                );
              })}
            </div>
        </div>
        </div>
        {previewPath && <FilePreview key={previewPath} path={previewPath} close={() => setPreviewPath("")} />}
        {active && details && (
          <aside className="pc-detail">
            <strong>{active.name}</strong>
            <code>{active.path}</code>
            <MarkPicker value={state.marks[active.path]?.color} change={c=>markFiles([active],c)}/>
            <Button disabled={!native} onClick={() => void useLocation(active, "finder")}>
              {finderLabel}
            </Button>
            <Button disabled={!native} onClick={() => void useLocation(active, "terminal")}>
              在此处打开终端
            </Button>
            <label>
              备注
              <TextArea
                key={active.path}
                value={state.notes[active.path] || ""}
                onChange={(e) => {
                  const value = e.currentTarget.value;
                  setState((s) => ({ ...s, notes: { ...s.notes, [active.path]: value } }));
                }}
              />
            </label>
            <Button onClick={() => setLinkFrom(active.path)}>关联到其他节点…</Button>
            {linked.map((l) => (
              <label key={JSON.stringify([l.from, l.to])}>
                {fileName(l.from === active.path ? l.to : l.from)}
                <Input
                  aria-label="关系说明"
                  value={l.label}
                  onChange={(e) => {
                    const label = e.currentTarget.value;
                    setState((s) => ({
                      ...s,
                      links: s.links.map((item) => (item === l ? { ...item, label } : item)),
                    }));
                  }}
                />
                <Button
                  onClick={() => setState((s) => ({ ...s, links: s.links.filter((item) => item !== l) }))}
                >
                  移除连线
                </Button>
              </label>
            ))}
            {state.references.some((r) => r.path === active.path) && (
              <Button
                onClick={() => {
                  setState((s) => ({ ...s, references: s.references.filter((r) => r.path !== active.path) }));
                  select(root);
                }}
              >
                移除引用
              </Button>
            )}
          </aside>
        )}
      </div>
      {Object.entries(errors)
        .filter(([p]) => state.expanded.includes(p))
        .map(([p, err]) => (
          <div key={p} className="pc-status" role="alert">
            {p} · {err} <Button onClick={reload}>重试</Button>
          </div>
        ))}
      {delivery && <DeliveryDialog paths={delivery} close={()=>setDelivery(null)} />}
      {multiple && <footer className="pc-foot"><span>已选 {selectedNodes.length} 项</span>
        {canDeliver && <Button onClick={startDelivery}>打包交付</Button>}
        <Button onClick={() => setSelection([])}>取消选择</Button></footer>}
      {active && (
        <footer className="pc-foot">
          <code title={active.path}>{active.path}</code>
          {active.directory && <Button onClick={()=>browse("all",active.path)}>查看全部内容</Button>}
          {!workView && view==="map" && active.directory && (listings[active.path]?.length ?? 0) > (limits[active.path] || PAGE_SIZE) && (
            <Button
              onClick={() =>
                setLimits((s) => ({ ...s, [active.path]: (s[active.path] || PAGE_SIZE) + PAGE_SIZE }))
              }
            >
              显示更多文件
            </Button>
          )}
          {canDeliver && <Button onClick={startDelivery}>打包交付</Button>}
          {activeFile && <Button onClick={() => previewFile(activeFile)}>预览</Button>}
          {activeFile && activeFile === runnablePath && <Button onClick={() => void executeFile(activeFile)}>执行</Button>}
          <Button disabled={!native} onClick={() => void useLocation(active, "terminal")}>
            <TerminalSquare size={14} /> 打开终端
          </Button>
        </footer>
      )}
      {menu && multiple && <div className="pc-menu" role="menu" style={{ left: menu.x, top: menu.y }}>
        <small>已选 {selectedNodes.length} 项</small>
        <MarkPicker change={c=>markFiles(selectedNodes,c)}/>
        <Button role="menuitem" onClick={() => editView("save")}>将选中节点保存为工作视图</Button>
        {canDeliver && <Button role="menuitem" onClick={startDelivery}>打包交付</Button>}
        <Button autoFocus role="menuitem" onClick={focusSelection}>放大到选中</Button>
        <Button role="menuitem" onClick={() => { setSelection([]); setMenu(null); }}>取消选择</Button>
      </div>}
      {menu && active && (
        <div className="pc-menu" role="menu" style={{ left: menu.x, top: menu.y }}>
          <small>{active.name}</small>
          <MarkPicker value={state.marks[active.path]?.color} change={c=>markFiles([active],c)}/>
          {active.directory && <Button role="menuitem" onClick={()=>browse("all",active.path)}>查看目录下全部内容</Button>}
          {canDeliver && <Button role="menuitem" onClick={startDelivery}>打包交付</Button>}
          <Button role="menuitem" onClick={focusSelection}>放大到选中</Button>
          {activeFile && <Button role="menuitem" onClick={() => previewFile(activeFile)}>预览文件</Button>}
          {activeFile && activeFile === runnablePath && <Button role="menuitem" onClick={() => void executeFile(activeFile)}>执行文件</Button>}
          <Button role="menuitem" onClick={() => void startCreate("folder")}>新建文件夹</Button>
          <Button role="menuitem" onClick={() => void startCreate("file")}>新建文件…</Button>
          {state.roots.includes(active.path) && <Button role="menuitem" onClick={() => {
            setState((s) => ({ ...s, roots: s.roots.filter((p) => p !== active.path) }));
            setMenu(null);
          }}>从画布移除项目</Button>}
          <Button
            role="menuitem"
            autoFocus
            disabled={!native}
            onClick={() => void useLocation(active, "terminal")}
          >
            {active.directory ? "在此文件夹打开终端" : "在文件所在目录打开终端"}
          </Button>
          <Button role="menuitem" disabled={!native} onClick={() => void browseNode(active)}>在文件浏览中打开</Button>
          <Button role="menuitem" disabled={!native} onClick={() => void useLocation(active, "finder")}>
            {finderLabel}
          </Button>
          <Button
            role="menuitem"
            onClick={() => {
              setPreviewPath("");
              setDetails(true);
              setMenu(null);
            }}
          >
            查看详情与备注
          </Button>
          <Button
            role="menuitem"
            onClick={() => {
              setLinkFrom(active.path);
              setMenu(null);
            }}
          >
            关联到其他节点…
          </Button>
        </div>
      )}
      </div>
      {term && (
        <div className="pc-dock" hidden={!showTerm || (!!library && library !== "browser")}>
          <Button className="pc-collapse" onClick={() => setShowTerm(false)}>
            收起终端
          </Button>
          <ProjectTerminal cwd={term.cwd} newSessionRequest={term.id} launch={term.launch} />
        </div>
      )}
      </div>
      {message && (
        <div className="pc-status pc-toast" role="status">
          {message}
          <Button onClick={() => setMessage("")}>关闭</Button>
        </div>
      )}
    </section>
  );
}
