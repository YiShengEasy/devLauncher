import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ChevronLeft, ChevronRight, Clipboard, Files, Image, Link, Star, Terminal, Type, X } from "lucide-react";
import { Button } from "@/components/ui/controls";
import { FileIcon } from "@/builtins/filehub/FileList";
import { hub, type HubFile } from "@/builtins/filehub/api";
import { clipboardEntryTitle } from "@/components/clipboardPanelModel";
import type { ClipboardEntry, ClipboardFavorite } from "@/types/actions";
import { t } from "@/i18n";
import { nativeMessage } from "@/nativeMessage";
import { isWindowsPlatform } from "@/platform/shortcuts";
import { useCardStrip } from "./island/useCardStrip";
import "./IslandShelf.css";

const titles = {
  recent: t("最近使用", "Recents"), saved: t("我的收藏", "Favorites"),
  clips: t("剪贴板", "Clipboard"), files: t("文件库", "File library"),
};
export type ShelfView = keyof typeof titles;
const filters = {
  all: t("全部文件", "All files"), created: t("最近生成", "Recently created"),
  used: t("最近使用", "Recently used"), temporary: t("暂存区", "Staging"), project: t("项目资料", "Projects"),
};
type Filter = keyof typeof filters;
type Card = { key: string; time: number; saved: boolean; note?: string } &
  ({ file: HubFile; clip?: never } | { clip: ClipboardEntry; file?: never });
type Props = { view: ShelfView; onClose: () => void; openHub: () => void; openClipboard: () => void };

// generate_id() in types.rs prefixes the hex counter with milliseconds in hex.
function clipTime(id: string) {
  return /^[a-f0-9]{12,}$/i.test(id) ? parseInt(id.slice(0, 11), 16) : 0;
}

export function shelfCards(view: ShelfView, files: HubFile[], history: ClipboardEntry[], favorites: ClipboardFavorite[]) {
  const saved = new Map(favorites.map(entry => [entry.id, entry]));
  const cards: Card[] = (view === "saved" ? favorites : history).map(clip => ({
    key: "clip-" + clip.id, clip, time: clipTime(clip.id), saved: saved.has(clip.id), note: saved.get(clip.id)?.note,
  }));
  for (const file of files) {
    if (file.missing || file.sensitive) continue;
    cards.push({ key: "file-" + file.id, file, time: Math.max(file.created, file.used, file.added), saved: file.favorite });
  }
  // Keep the native filter order for file-only and clipboard-only results.
  return view === "recent" || view === "saved" ? cards.sort((a, b) => b.time - a.time) : cards;
}

async function loadCards(view: ShelfView, filter: Filter, project: string) {
  const [files, history, favorites] = await Promise.all([
    view === "clips" ? [] : invoke<HubFile[]>("island_files", { project: filter === "project" ? project : "", filter: view === "files" ? filter : view === "saved" ? "saved" : "all" }),
    view === "files" || view === "saved" ? [] : invoke<ClipboardEntry[]>("get_clipboard_history", { previews: true }),
    view === "files" ? [] : invoke<ClipboardFavorite[]>("get_clipboard_favorites", { previews: true }),
  ]);
  return shelfCards(view, files, history, favorites);
}

function age(time: number) {
  if (!time) return "";
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return t("刚刚", "Just now");
  if (minutes < 60) return t(minutes + " 分钟前", minutes + "m ago");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t(hours + " 小时前", hours + "h ago");
  return t(Math.floor(hours / 24) + " 天前", Math.floor(hours / 24) + "d ago");
}

export function projectLabel(file: HubFile) {
  return [file.project, ...(file.relatedProjects ?? [])].filter(Boolean).join(" · ");
}

function fileTime(file: HubFile, filter: Filter) {
  if (filter === "used" || (filter !== "created" && file.used >= Math.max(file.created, file.added))) {
    return t("已使用", "Used") + " · " + age(file.used);
  }
  if (filter !== "created" && file.added > file.created + 60000) {
    return t("已收录", "Added") + " · " + age(file.added);
  }
  return t("新生成", "Created") + " · " + age(file.created);
}

function clipKind(clip: ClipboardEntry) {
  if (clip.kind === "files") return [Files, t("文件", "Files"), "files"] as const;
  if (clip.kind === "image") return [Image, t("图片", "Image"), "image"] as const;
  if (/^https?:\/\//i.test(clip.content)) return [Link, t("链接", "Link"), "url"] as const;
  if (/^(git|npm|cargo|docker|pnpm|yarn|node|python3?)\s/.test(clip.content)) return [Terminal, t("命令", "Command"), "code"] as const;
  return [Type, t("文本", "Text"), "text"] as const;
}

async function toggle(card: Card) {
  if (card.file) return hub.update(card.file.id, { favorite: !card.saved });
  if (card.saved) return invoke<void>("remove_favorite", { id: card.clip.id });
  const entry = card.clip.kind === "image" ? { ...card.clip, data: "" } : card.clip;
  await invoke("add_favorite", { entry, fromHistory: true });
}

function ShelfCard({ card, filter, run, drag }: {
  card: Card; filter: Filter; run: (action: () => Promise<void>, success?: string, reload?: boolean) => void;
  drag: (action: () => Promise<void>) => void;
}) {
  const origin = useRef<{ id: number; x: number; y: number } | null>(null);
  const dragged = useRef(false);
  const { file, clip } = card;
  const [Icon, label, kind] = clip ? clipKind(clip) : [Files, "", file.kind];
  const title = file ? file.name : clipboardEntryTitle(clip);
  const windows = isWindowsPlatform();
  const canDrag = !windows && (!!file || clip?.kind === "files");
  const action = file && windows ? t("复制文件", "Copy file")
    : file ? t("预览，或拖出文件", "Preview or drag out")
    : canDrag ? t("复制，或拖出文件", "Copy or drag out") : t("复制", "Copy");
  const star = card.saved ? t("取消收藏", "Unfavorite") : t("加入收藏", "Favorite");
  return <div className="ishelf-card" data-kind={kind}>
    <Button variant="plain" className="ishelf-take" title={action + " · " + title} data-drag-file={canDrag}
      draggable={false}
      onPointerDown={e => {
        if (e.button !== 0 || !e.isPrimary) return;
        dragged.current = false;
        if (!canDrag) return;
        origin.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerUp={() => { origin.current = null; }}
      onPointerCancel={() => { origin.current = null; }}
      onLostPointerCapture={() => { origin.current = null; }}
      onPointerMove={e => {
        const p = origin.current;
        if (!p || p.id !== e.pointerId || !(e.buttons & 1) || Math.hypot(e.clientX - p.x, e.clientY - p.y) < 5) return;
        origin.current = null;
        dragged.current = true;
        if (file) drag(() => hub.action([file.id], "drag"));
        else if (clip.kind === "files") drag(() => invoke("island_drag_clipboard_files", { id: clip.id }));
      }}
      onClick={e => {
        if (dragged.current && e.detail) return;
        if (file && windows) run(() => hub.action([file.id], "copy"), t("已复制文件", "File copied"));
        else if (file) run(() => hub.action([file.id], "preview"));
        else run(() => invoke("copy_clipboard_entry", { id: clip.id }), t("已复制", "Copied"));
      }}>
      {file ? <>
        <FileIcon key={file.modified} file={file} grid />
        <strong>{title}</strong>
        <small title={projectLabel(file)}>{filter === "project" && projectLabel(file) || fileTime(file, filter)}</small>
      </> : <>
        <span><Icon size={14}/>{label}</span>
        {clip.kind === "image" && clip.data
          ? <img draggable={false} alt={title} src={"data:image/jpeg;base64," + clip.data}/>
          : <strong>{title}</strong>}
        <small>{card.note || age(card.time)}</small>
      </>}
      <span className="ishelf-action" aria-hidden="true">{action}</span>
    </Button>
    <Button variant="plain" className="ishelf-star" aria-pressed={card.saved} title={star}
      aria-label={star + " · " + title} onClick={() => run(() => toggle(card), undefined, true)}>
      <Star size={15} fill={card.saved ? "currentColor" : "none"}/>
    </Button>
  </div>;
}

export function IslandShelf(props: Props) {
  return <Shelf key={props.view} {...props}/>;
}

function ProjectFilters({ revision, value, select, back }: {
  revision: number; value: string; select: (name: string) => void; back: () => void;
}) {
  const [names, setNames] = useState<string[]>([]);
  const rail = useCardStrip(names.length);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void hub.state().then(state => {
      if (live) { setNames(state.projects); setFailed(false); }
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [revision]);
  return <div className="ishelf-filters">
    <Button variant="plain" onClick={back}><ChevronLeft size={14}/>{t("返回", "Back")}</Button>
    <Button variant="plain" aria-pressed={!value} onClick={() => select("")}>{t("全部项目", "All projects")}</Button>
    <Button variant="plain" aria-label={t("上一组项目", "Previous projects")} disabled={!rail.edges.prev} onClick={() => rail.scroll(-1)}><ChevronLeft size={14}/></Button>
    <div className="ishelf-projects" ref={rail.strip} onScroll={rail.update}>
      {failed && <small>{t("项目加载失败", "Projects unavailable")}</small>}
      {names.map(name => <Button variant="plain" key={name} title={name} aria-pressed={value === name}
        onClick={() => select(name)}><span>{name}</span></Button>)}
    </div>
    <Button variant="plain" aria-label={t("下一组项目", "Next projects")} disabled={!rail.edges.next} onClick={() => rail.scroll(1)}><ChevronRight size={14}/></Button>
  </div>;
}

function Shelf({ view, onClose, openHub, openClipboard }: Props) {
  const [filter, setFilter] = useState<Filter>("all");
  const [project, setProject] = useState("");
  const [cards, setCards] = useState<Card[]>();
  const [message, setMessage] = useState("");
  const [revision, refresh] = useState(0);
  const busy = useRef(false);
  const { strip, edges: paging, update: updatePaging, scroll } = useCardStrip(cards?.length ?? 0);

  useEffect(() => {
    let live = true;
    void loadCards(view, filter, project).then(list => { if (live) setCards(list); }).catch(() => {
      if (live) { setCards([]); setMessage(t("加载失败", "Load failed")); }
    });
    return () => { live = false; };
  }, [view, filter, project, revision]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function update() {
      clearTimeout(timer);
      timer = setTimeout(() => refresh(n => n + 1), 150);
    }
    const events = [];
    if (view !== "clips") events.push("hub-changed");
    if (view !== "files") events.push("clipboard-refresh");
    const listeners = events.map(event => listen(event, update).catch(() => undefined));
    return () => {
      clearTimeout(timer);
      for (const unlisten of listeners) void unlisten.then(stop => stop?.());
    };
  }, [view]);

  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(""), 2200);
    return () => clearTimeout(timer);
  }, [message]);

  async function run(action: () => Promise<void>, success?: string, reload?: boolean) {
    if (busy.current) return;
    busy.current = true;
    try {
      await action();
      if (success) setMessage(success);
      if (reload) refresh(n => n + 1);
    } catch {
      setMessage(t("操作失败", "Action failed"));
    } finally { busy.current = false; }
  }

  // File drags must start while the button is held, even if another action
  // (such as starring a card) is still waiting for a database update.
  function drag(action: () => Promise<void>) {
    void action().catch(reason => {
      const message = String(reason);
      if (message === "灵动岛不支持拖出敏感文件") {
        setMessage(t(message, "Sensitive file"));
      } else if (message === "已取消拖动" || message === "请按住文件拖动") {
        setMessage(nativeMessage(message));
      } else {
        setMessage(t("文件已移动或无法拖出", "File moved or unavailable"));
      }
    });
  }

  function choose(next: Filter, name = "") {
    if (next === filter && project === name) return;
    setFilter(next);
    setProject(name);
    setCards(undefined);
    strip.current!.scrollLeft = 0;
  }

  return <section className="ishelf" aria-label={titles[view]}>
    <div className="ishelf-bar">
      <strong>{titles[view]}</strong>
      <small role="status">{message || (cards && t(cards.length + " 项", String(cards.length)))}</small>
      {view !== "files" && <Button variant="plain" onClick={openClipboard}><Clipboard size={13}/>{t("剪贴板", "Clipboard")}</Button>}
      {view !== "clips" && <Button variant="plain" onClick={openHub}><Files size={13}/>{t("文件库", "Library")}</Button>}
      <Button variant="plain" aria-label={t("上一页", "Previous page")} disabled={!paging.prev} onClick={() => scroll(-1)}><ChevronLeft size={15}/></Button>
      <Button variant="plain" aria-label={t("下一页", "Next page")} disabled={!paging.next} onClick={() => scroll(1)}><ChevronRight size={15}/></Button>
      <Button variant="plain" aria-label={t("关闭卡片", "Close cards")} onClick={onClose}><X size={15}/></Button>
    </div>
    {view === "files" && filter === "project" && <ProjectFilters revision={revision} value={project}
      select={name => choose("project", name)} back={() => choose("all")}/>}
    {view === "files" && filter !== "project" && <div className="ishelf-filters">
      {(Object.keys(filters) as Filter[]).map(id => <Button variant="plain" key={id} aria-pressed={filter === id}
        onClick={() => choose(id)}>
        {filters[id]}
      </Button>)}
    </div>}
    <div className="ishelf-strip" ref={strip} onScroll={updatePaging}>
      {cards?.map(card => <ShelfCard key={card.key} card={card} filter={filter} run={run} drag={drag}/>)}
      {!cards?.length && <small>{!cards ? t("加载中…", "Loading…") : view === "saved" ? t("暂无收藏", "No favorites yet") : t("暂无内容", "No items yet")}</small>}
    </div>
  </section>;
}
