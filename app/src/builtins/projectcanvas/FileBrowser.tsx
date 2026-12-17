import { Button, Input, Select } from "@/components/ui/controls";
import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { pickLocalPaths } from "./pickLocalPaths";
import { FinderSidebar } from "./FinderSidebar";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { ArrowLeft, ArrowRight, ArrowUp, File, Folder, Home, RefreshCw, Star } from "lucide-react";
import { fileName, type FileNode } from "./canvasModel";
import { selectBrowserRow, type BrowserSelection } from "./browserSelection";
import { palette, type Marks, type MarkColor } from "./colorMarks";
import { MarkPicker } from "./MarkPicker";
import { FilePreview } from "./FilePreview";
import "./filebrowser.css";

interface Entry extends FileNode { size: number | null; modified: number | null }
interface Listing { path: string; parent: string | null; entries: Entry[]; skipped: number }
interface Preferences { last: string; favorites: string[]; hidden: boolean }
const key = "devlauncher.fileBrowser.v1";
function preferences(): Preferences {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "{}");
    return { last: typeof value.last === "string" ? value.last : "", hidden: value.hidden === true,
      favorites: Array.isArray(value.favorites) ? value.favorites.filter((v: unknown) => typeof v === "string" && v) : [] };
  } catch { return { last: "", favorites: [], hidden: false }; }
}
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });
function bytes(n: number | null) {
  if (n === null) return "—";
  const unit = n >= 1e9 ? 3 : n >= 1e6 ? 2 : n >= 1e3 ? 1 : 0;
  return Number((n / 1000 ** unit).toFixed(1)) + " " + ["B","KB","MB","GB"][unit];
}

const emptySelection: BrowserSelection = { paths: [], anchor: "" };

export function FileBrowser({ terminal, reference, marks, mark, isInWorkspace, initialLocation }: {
  initialLocation?: { folder: string; file?: string };
  marks: Marks;
  mark: (nodes: FileNode[], color: MarkColor | null) => void;
  isInWorkspace: (node: FileNode) => boolean;
  terminal: (node: FileNode) => void;
  reference: (nodes: FileNode[]) => Promise<void>;
}) {
  const [prefs, setPrefs] = useState(preferences);
  const [listing, setListing] = useState<Listing>();
  const [history, setHistory] = useState({ paths: [] as string[], index: -1 });
  const [address, setAddress] = useState(prefs.last);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("name");
  const [selection, setSelection] = useState(emptySelection);
  const [markedOnly, setMarkedOnly] = useState(false);
  const [preview, setPreview] = useState("");
  const [limit, setLimit] = useState(150);
  const [menu, setMenu] = useState<{ node: Entry; x: number; y: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const addressInput = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const [reveal, setReveal] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const mac = navigator.platform.startsWith("Mac");

  async function load(folder: string, index?: number, file = "") {
    const id = ++request.current;
    setMenu(null); setBusy(true); setError("");
    try {
      const next = await invoke<Listing>("file_browser_list", { folder });
      if (id !== request.current) return;
      const chosen = file && next.entries.find(n => n.name === fileName(file));
      setReveal(chosen ? chosen.path : "");
      setListing(next); setAddress(next.path); setSelection(chosen ? { paths: [chosen.path], anchor: chosen.path } : emptySelection);
      if (chosen) setMarkedOnly(false);
      setPreview(""); setLimit(150); setQuery("");
      setHistory(prev => {
        if (index !== undefined) return { ...prev, index };
        if (prev.paths[prev.index] === next.path) return prev;
        const paths = [...prev.paths.slice(0, prev.index + 1), next.path];
        return { paths, index: paths.length - 1 };
      });
      setPrefs(prev => ({ ...prev, last: next.path, hidden: prev.hidden || !!(chosen && chosen.name.startsWith(".")) }));
      if (file && !chosen) setError("所选文件已移出该目录");
    } catch (e) { if (id === request.current) setError(String(e)); }
    finally { if (id === request.current) setBusy(false); }
  }
  useEffect(() => {
    void load(initialLocation?.folder ?? prefs.last, undefined, initialLocation?.file);
    function shortcut(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "g") {
        e.preventDefault(); addressInput.current?.select();
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => { request.current++; window.removeEventListener("keydown", shortcut); };
  }, []);
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(prefs)); } catch { setError("浏览偏好未能保存到本机"); }
  }, [prefs]);
  useEffect(() => {
    if (!menu) return;
    const outside = (e: PointerEvent) => { if (!(e.target as Element).closest(".fb-menu")) setMenu(null); };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(null); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [menu]);
  const entries = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return (listing?.entries || []).filter(e => (!markedOnly || marks[e.path]) && (prefs.hidden || !e.name.startsWith(".")) && e.name.toLocaleLowerCase().includes(needle))
      .sort((a,b) => Number(!!marks[b.path]) - Number(!!marks[a.path]) || Number(b.directory) - Number(a.directory) ||
        (sort === "modified" ? (b.modified ?? 0) - (a.modified ?? 0) : sort === "size" ? (b.size ?? 0) - (a.size ?? 0) : 0) ||
        collator.compare(a.name,b.name));
  }, [listing,query,sort,prefs.hidden,marks,markedOnly]);
  useEffect(() => {
    if (!reveal) return;
    const index = entries.findIndex(n => n.path === reveal);
    if (index >= limit) { setLimit(index + 1); return; }
    Array.from(list.current?.querySelectorAll<HTMLButtonElement>(".fb-row") ?? []).find(row => row.title === reveal)?.focus();
    setReveal("");
  }, [entries, reveal, limit]);
  const selectedPaths = useMemo(() => new Set(selection.paths), [selection]);
  const selectedRows = useMemo(() => entries.filter(e => selectedPaths.has(e.path)), [entries, selectedPaths]);
  const current = listing && { path: listing.path, name: fileName(listing.path), directory: true };
  const actionRows = selectedRows.length ? selectedRows : current ? [current] : [];
  function selectRow(path: string, extend = false, toggle = false) {
    setSelection(prev => selectBrowserRow(prev, path, entries, extend, toggle));
    if (preview !== path) setPreview("");
  }
  function activate(n: Entry) {
    if (n.directory) void load(n.path); else setPreview(n.path);
  }
  function quickLook(n: FileNode) {
    if (mac && !n.directory) void invoke("file_browser_quicklook", { path: n.path }).catch(e => setError(String(e)));
    else if (!n.directory) setPreview(n.path);
  }
  async function choose(kind: "file" | "folder") {
    try {
      const [path] = await pickLocalPaths(kind, kind === "file" ? "选择文件" : "选择文件夹", false, listing?.path);
      if (!path) return;
      if (kind === "folder") await load(path);
      else {
        const { cwd } = await invoke<{ cwd: string }>("project_canvas_location", { path });
        await load(cwd, undefined, path);
      }
    } catch (e) { setError(String(e)); }
  }
  function fileActions(nodes: FileNode[], context = false) {
    const node = nodes.length === 1 ? nodes[0] : undefined;
    function button(label: string, action: (n: FileNode) => void | Promise<void>) {
      return <Button role={context ? "menuitem" : undefined} disabled={!node} onClick={() => {
        setMenu(null); if (node) void Promise.resolve(action(node)).catch(e => setError(String(e)));
      }}>{label}</Button>;
    }
    return <>
      {node && !node.directory && button("预览文件", n => setPreview(n.path))}
      {mac && node && !node.directory && button("快速查看", n => quickLook(n))}
      {node && button("在此处打开终端", terminal)}
      {node && button(mac ? "在 Finder 中显示" : "在文件管理器中显示", n => revealItemInDir(n.path))}
      {nodes.length > 0 && <Button role={context ? "menuitem" : undefined} onClick={() => {
        setMenu(null); void navigator.clipboard.writeText(nodes.map(n => n.path).join("\n")).catch(e => setError(String(e)));
      }}>复制路径</Button>}
      <Button role={context ? "menuitem" : undefined} disabled={!nodes.length || busy} onClick={() => {
        setMenu(null); void reference(nodes).catch(e => setError(String(e)));
      }}>{nodes.length > 1 ? `引用 ${nodes.length} 项到画布` : "引用到画布"}</Button>
    </>;
  }
  const starred = !!listing && prefs.favorites.includes(listing.path);
  return <section className="fb" aria-label="文件浏览">
    <header className="fb-heading"><h1>文件浏览</h1><div className="fb-pickers"><Button onClick={() => void choose("file")}>选择文件…</Button><Button onClick={() => void choose("folder")}>选择文件夹…</Button></div></header>
    <div className="fb-location">
      <Button aria-label="后退" disabled={history.index < 1 || busy} onClick={() => void load(history.paths[history.index-1],history.index-1)}><ArrowLeft size={15}/></Button>
      <Button aria-label="前进" disabled={history.index >= history.paths.length-1 || busy} onClick={() => void load(history.paths[history.index+1],history.index+1)}><ArrowRight size={15}/></Button>
      <Button aria-label="上一级" disabled={!listing?.parent} onClick={() => listing?.parent && void load(listing.parent)}><ArrowUp size={15}/></Button>
      <Button aria-label="个人目录" onClick={() => void load("~")}><Home size={15}/></Button>
      <form onSubmit={e => { e.preventDefault(); void load(address); }}><Input ref={addressInput} value={address} aria-label="目录路径" placeholder="输入目录路径 · ⌘⇧G" onChange={e => setAddress(e.target.value)}/></form>
      <Button aria-label="收藏当前目录" aria-pressed={starred} disabled={!listing} onClick={() => listing && setPrefs(p => ({ ...p, favorites:starred ? p.favorites.filter(s=>s!==listing.path) : [...p.favorites,listing.path] }))}><Star size={15} fill={starred?"currentColor":"none"}/></Button>
      <Button aria-label="刷新当前目录" onClick={() => void load(listing?.path ?? address)}><RefreshCw size={15}/></Button>
    </div>
    {!!prefs.favorites.length && <nav className="fb-favorites" aria-label="收藏目录">{prefs.favorites.map(path => <Button key={path} title={path} onClick={() => void load(path)}><Star size={12}/>{fileName(path)}</Button>)}</nav>}
    <div className="fb-tools"><Input aria-label="筛选当前目录" placeholder="筛选当前目录" type="search" value={query} onChange={e=>{setQuery(e.target.value);setSelection(emptySelection);setPreview("");setLimit(150);}}/>
      <Select aria-label="文件排序" value={sort} onValueChange={setSort}><option value="name">名称</option><option value="modified">最近修改</option><option value="size">大小</option></Select>
      <label><Input type="checkbox" checked={prefs.hidden} onChange={e=>{const hidden=e.target.checked;setPrefs(p=>({...p,hidden}));setSelection(emptySelection);setPreview("");}}/> 显示隐藏项</label>
      <Button aria-pressed={markedOnly} onClick={() => { setMarkedOnly(!markedOnly); setSelection(emptySelection); setPreview(""); setLimit(150); }}>仅看标色</Button>
      <small role="status">{busy ? "正在读取…" : entries.length+" 项"}{selectedRows.length > 0 && " · 已选 "+selectedRows.length+" 项"}{listing?.skipped ? " · "+listing.skipped+" 项无法读取" : ""}</small>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="fb-main">{mac && <FinderSidebar current={listing?.path} navigate={path=>void load(path)}/>}<div ref={list} className="fb-list" aria-label="目录内容">
      <div className="fb-columns"><span>名称</span><span>修改时间</span><span>大小</span></div>
      {entries.slice(0,limit).map(n=><Button className="fb-row" key={n.path} title={n.path} aria-pressed={selectedPaths.has(n.path)}
        onContextMenu={e=>{e.preventDefault();if(!selectedPaths.has(n.path))selectRow(n.path);setPreview("");setMenu({node:n,x:Math.max(4,Math.min(e.clientX,window.innerWidth-216)),y:Math.max(4,Math.min(e.clientY,window.innerHeight-238))});}}
        onClick={e=>selectRow(n.path,e.shiftKey,e.metaKey || e.ctrlKey)} onDoubleClick={()=>activate(n)}
        onKeyDown={e=>{
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
            e.preventDefault(); setSelection({paths:entries.map(row=>row.path),anchor:n.path}); setPreview("");
          } else if(e.key==="Enter" || e.key===" ") {
            e.preventDefault(); selectRow(n.path); if(e.key==="Enter") activate(n); else quickLook(n);
          } else if(e.key==="ArrowDown" || e.key==="ArrowUp") {
            e.preventDefault();
            const next = entries[entries.indexOf(n) + (e.key==="ArrowDown" ? 1 : -1)];
            if(next){ selectRow(next.path,e.shiftKey); setReveal(next.path); }
          }
        }}>
        <span>{n.directory?<Folder size={15}/>:<File size={15}/>}<span>{n.name}</span>
          {marks[n.path] && <i className="fb-mark" style={{background:palette[marks[n.path].color].hex}} aria-label={palette[marks[n.path].color].label} title={palette[marks[n.path].color].label}/>}</span>
        <small>{n.modified===null?"—":dates.format(n.modified*1000)}</small><small>{bytes(n.size)}</small>
      </Button>)}
      {entries.length>limit && <Button onClick={()=>setLimit(n=>n+150)}>显示更多</Button>}
      {listing && !busy && !entries.length && <p>{query?"没有匹配的条目":markedOnly?"当前目录没有可见的标色项":"当前没有可见条目"}</p>}
    </div>{preview && <FilePreview key={preview} path={preview} close={()=>setPreview("")}/>}</div>
    <footer className="fb-actions">{fileActions(actionRows)}</footer>
    {menu && <div className="pc-menu fb-menu" role="menu" aria-label="文件操作" style={{left:menu.x,top:menu.y}}>
      <small>{selectedRows.length > 1 ? `已选 ${selectedRows.length} 项` : menu.node.name}</small>
      {selectedRows.some(n => !isInWorkspace(n)) && <small>标色时将引用到画布</small>}
      <MarkPicker value={selectedRows.length===1 ? marks[menu.node.path]?.color : undefined} change={color=>{
        mark(selectedRows,color); setMenu(null);
      }}/>
      {fileActions(selectedRows,true)}
    </div>}
  </section>;
}
