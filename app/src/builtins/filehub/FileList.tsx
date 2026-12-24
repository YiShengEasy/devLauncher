import { kindLabel } from "./model";
import { t as trUi } from "../../i18n";
import { Fragment, useEffect, useRef, useState, type PointerEvent } from "react";
import { Archive, ArchiveRestore, CalendarDays, CircleAlert, CodeXml, File, FileImage, FileMusic, FileSpreadsheet, FileText, FileVideo, FolderSearch, Star, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/controls";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { hub, type HubFile } from "./api";
import { fileSize, fileTime, groupDate, selectFile, type Criteria, type Layout } from "./model";

const icons: Record<string, LucideIcon> = {
  文档: FileText, 表格: FileSpreadsheet, 图片: FileImage, 视频: FileVideo,
  音频: FileMusic, 代码: CodeXml, 压缩包: Archive,
};

export function FileIcon({ file, grid, busy }: { file: HubFile; grid: boolean; busy?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [image, setImage] = useState("");
  const Icon = file.missing ? CircleAlert : icons[file.kind] ?? File;
  useEffect(() => {
    if (!ref.current || !grid || image || file.missing || file.sensitive || file.kind !== "图片") return;
    let live = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      void hub.thumbnail(file.id).then(result => {
        if (live && result.startsWith("data:image/")) setImage(result);
      }).catch(() => {}); // The file-type icon remains available for unsupported formats.
    });
    observer.observe(ref.current);
    return () => { live = false; observer.disconnect(); };
  }, [file.id, file.missing, file.sensitive, file.kind, file.modified, file.indexed, busy, grid, image]);
  const size = grid ? 40 : 23;
  return <span ref={ref} className="fh-icon" data-kind={file.kind}>
    {image ? <img draggable={false} alt="" src={image}/>
      : Icon === File ? <ThemedIcon kind="file" size={size} classic={<File size={size} />} />
      : <Icon size={size}/>}
  </span>;
}

interface FileListProps {
  busy: boolean;
  ocr: boolean;
  files: HubFile[];
  criteria: Criteria;
  layout: Layout;
  ids: number[];
  select: (ids: number[]) => void;
  drag: (files: HubFile[]) => void;
  open: (id: number) => void;
  context: (x: number, y: number) => void;
  star: (file: HubFile) => void;
}

export function FileList({ busy, ocr, files, criteria, layout, ids, select, drag, open, star, context }: FileListProps) {
  const ref = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ id: number; x: number; y: number; dragIds: number[]; clickIds: number[] } | null>(null);
  const [limit, setLimit] = useState(120);
  const selected = new Set(ids);
  const grid = layout === "grid";
  const timeline = layout === "timeline";
  const active = ids.at(-1);
  useEffect(() => {
    setLimit(120);
    ref.current?.scrollTo(0, 0);
  }, [criteria, layout]);

  function start(e: PointerEvent, id: number) {
    if (e.button !== 0 || !e.isPrimary || (e.ctrlKey && navigator.platform.startsWith("Mac"))) return;
    ref.current?.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    const modified = e.metaKey || e.ctrlKey;
    const clickIds = selectFile(files, ids, id, e.shiftKey, modified);
    const dragIds = selected.has(id) && !modified && !e.shiftKey ? ids : clickIds;
    pointer.current = { id, x: e.clientX, y: e.clientY, clickIds, dragIds };
    select(dragIds);
  }

  function move(e: PointerEvent) {
    const from = pointer.current;
    if (!from || !e.isPrimary || !(e.buttons & 1) || Math.hypot(e.clientX - from.x, e.clientY - from.y) < 8) return;
    pointer.current = null;
    if (!from.dragIds.includes(from.id)) return;
    const wanted = new Set(from.dragIds);
    drag(files.filter(f => wanted.has(f.id)));
  }

  function navigate(index: number, range: boolean) {
    const next = files[index];
    if (!next) return;
    setLimit(n => Math.max(n, index + 1));
    select(selectFile(files, ids, next.id, range, false));
    requestAnimationFrame(() => document.getElementById("fh-" + next.id)?.scrollIntoView({ block: "nearest" }));
  }
  let lastGroup = "";
  return <div ref={ref} role="listbox" aria-label={trUi("文件", "File")} tabIndex={0} aria-multiselectable
    aria-activedescendant={active ? "fh-" + active : undefined} className={"fh-results fh-" + layout}
    onKeyDown={e => {
      if (active && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
        e.preventDefault();
        const rect = document.getElementById("fh-" + active)?.getBoundingClientRect() ?? e.currentTarget.getBoundingClientRect();
        context(rect.left + 40, rect.top + 16);
        return;
      }
      const index = files.findIndex(f => f.id === active);
      const stride = grid ? getComputedStyle(e.currentTarget).gridTemplateColumns.split(" ").length : 1;
      const next = ({ ArrowUp: index - stride, ArrowDown: index + stride, ArrowLeft: index - 1,
        ArrowRight: index + 1, Home: 0, End: files.length - 1 } as Record<string, number>)[e.key];
      if (next === undefined) return;
      e.preventDefault();
      navigate(index < 0 && e.key !== "End" ? 0 : Math.max(0, Math.min(next, files.length - 1)), e.shiftKey);
    }}
    onScroll={e => {
      const el = e.currentTarget;
      if (limit < files.length && el.scrollHeight - el.scrollTop - el.clientHeight < 240) setLimit(limit + 120);
    }}>
    {files.slice(0, limit).map(file => {
      const time = fileTime(file, criteria);
      const group = timeline ? groupDate(time) : criteria.section === "versions" && criteria.sort === "auto" && !criteria.query ? file.version : "";
      const heading = group !== lastGroup;
      lastGroup = group;
      const meta = [file.missing && trUi("位置失效", "Missing"), file.project, file.source, file.version && criteria.section === "versions" && file.version,
        ...file.tags.map(tag => "#" + tag)].filter(Boolean).join(" · ") || kindLabel(file.kind);
      return <Fragment key={file.id}>
        {heading && <h3 className="fh-group">{timeline && <CalendarDays size={14}/>}{group}</h3>}
        <div role="option" id={"fh-" + file.id} aria-selected={selected.has(file.id)} className="fh-file" data-missing={file.missing}
          aria-label={file.name} title={file.path}
          onContextMenu={e => {
            e.preventDefault();
            pointer.current = null;
            ref.current?.focus({ preventScroll: true });
            if (!selected.has(file.id)) select([file.id]);
            context(e.clientX, e.clientY);
          }}
          onPointerDown={e => start(e, file.id)} onPointerMove={move}
          onPointerUp={() => {
            if (pointer.current) select(pointer.current.clickIds);
            pointer.current = null;
          }}
          onLostPointerCapture={() => { pointer.current = null; }}
          onDoubleClick={() => { if (!file.missing) open(file.id); }}>
          <FileIcon key={[grid, file.modified, file.size, file.missing, file.sensitive, ocr].join("-")}
            file={file} grid={grid} busy={busy}/>
          <div className="fh-name"><strong>{file.name}</strong><small>{grid ? fileSize(file.size) : meta}</small></div>
          {!grid && <>
            <span className="fh-size">{fileSize(file.size)}</span>
            <time>{time ? timeline ? new Date(time).toLocaleTimeString(trUi("zh-CN", "en-US"), { hour: "2-digit", minute: "2-digit" }) : groupDate(time) : "—"}</time>
          </>}
          <Button variant="ghost" density="compact" tabIndex={-1} className="fh-star" title={file.favorite ? trUi("取消收藏", "Unfavorite") : trUi("收藏", "Favorite")}
            aria-label={file.favorite ? trUi("取消收藏", "Unfavorite") : trUi("收藏", "Favorite")} aria-pressed={file.favorite}
            onPointerDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} onClick={() => star(file)}>
            <Star size={15} fill={file.favorite ? "currentColor" : "none"}/>
          </Button>
        </div>
      </Fragment>;
    })}
  </div>;
}

export function Empty({ filtered, reset, settings, add }: {
  filtered: boolean; reset: () => void; settings: () => void; add: () => void;
}) {
  const Icon = filtered ? FolderSearch : ArchiveRestore;
  return <div className="fh-empty">
    <Icon size={44} strokeWidth={1.4}/>
    <h2>{filtered ? trUi("没有符合条件的文件", "No matches") : trUi("拖放文件到这里", "Drop files here")}</h2>
    <p>{filtered ? trUi("试试其他关键词，或返回全部文件。", "Try another search or return to all files.") : trUi("归档副本、收藏原件，或选一个目录自动发现新文件。", "Archive copies, bookmark originals or watch a folder.")}</p>
    <div className="fh-tools">
      {filtered ? <Button onClick={reset}>{trUi("全部文件", "All files")}</Button> : <Button onClick={settings}>{trUi("设置自动发现", "Set up discovery")}</Button>}
      <Button variant="primary" onClick={add}>{trUi("选择文件", "Choose files")}</Button>
    </div>
  </div>;
}
