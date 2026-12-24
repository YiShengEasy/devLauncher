import { useEffect, useState, useEffectEvent, useRef, type CSSProperties } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Braces, Calculator, ChevronLeft, ChevronRight, Clipboard, FileSearch, Folder, History, KeyRound,
  ListChecks, MonitorSmartphone, PanelsTopLeft, Pencil, ScanLine, Search, Settings, ShieldCheck,
  SquareTerminal, Star, Terminal, Trash2, Video, X, type LucideIcon,
} from "lucide-react";
import { t } from "../i18n";
import { Button } from "@/components/ui/controls";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { useIconSkin } from "@/icons/iconSkin";
import { isBuiltinFeature, type BuiltinFeature } from "@/builtins/catalog";
import { ActionIcon } from "@/components/ActionIcon";
import { loadActionImages } from "@/icons/actionImages";
import { shortcutLabel, type IslandPreferences, type IslandShortcut } from "./islandPreferences";
import { previewFor, previews, type IslandView } from "./island/previewRegistry";
import "./island.css";

type TileKind = BuiltinFeature | "calculator" | "search" | "recent" | "saved";
const tiles = {
  calculator: [Calculator, "#6b90ae", "#303d57"],
  search: [Search, "#78caff", "#235bea"],
  clipboard: [Clipboard, "#59ebef", "#0082bd"],
  filehub: [Folder, "#ffd66e", "#e59521"],
  screenshot: [ScanLine, "#ffcf5a", "#ed631f"],
  screenrecord: [Video, "#ff8a9d", "#d72b54"],
  totp: [ShieldCheck, "#5eecba", "#00936b"],
  quickmemory: [Terminal, "#ae97ff", "#5930c9"],
  operations: [PanelsTopLeft, "#84bcff", "#425de4"],
  projecttasks: [ListChecks, "#69e4b1", "#09807f"],
  terminal: [SquareTerminal, "#647e96", "#19263a"],
  screenshotai: [FileSearch, "#ffab76", "#df435f"],
  json: [Braces, "#79d9ff", "#3261da"],
  remotedesk: [MonitorSmartphone, "#78b8ff", "#5143ce"],
  webaccounts: [KeyRound, "#ffca67", "#dc7725"],
  recent: [History, "#aca1ff", "#6551ce"],
  saved: [Star, "#ffdb6a", "#f39a12"],
} as const satisfies Record<TileKind, readonly [LucideIcon, string, string]>;

function useDockWave(hover: (kind?: string) => void, wave: number, preview: boolean, layout: string) {
  const dock = useRef<HTMLDivElement>(null);
  const scrolling = useRef(false);
  const enter = useEffectEvent(hover);
  useEffect(() => {
    const row = dock.current!;
    const strip = row.querySelector<HTMLElement>(".island-dock-strip");
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    // A passive macOS webview may throttle animation frames. Apply pointer
    // positions immediately, with easing only when the pointer leaves.
    let tiles: { tile: HTMLElement; center: number; width: number }[] = [];
    const measure = () => {
      tiles = Array.from(row.querySelectorAll<HTMLElement>(".island-tile"), tile => {
        const rect = tile.parentElement!.getBoundingClientRect();
        return { tile, center: rect.left + rect.width / 2, width: Math.max(1, rect.width) };
      });
    };
    const reset = () => {
      row.removeAttribute("data-tracking");
      for (const { tile } of tiles) tile.style.removeProperty("--dock-wave");
      tiles = [];
    };
    const paint = (x: number) => {
      if (reduced.matches || scrolling.current) return;
      if (!tiles.length) {
        measure();
        row.setAttribute("data-tracking", "");
      }
      for (const { tile, center, width } of tiles) {
        const distance = (center - x) / width;
        if (Math.abs(distance) > 3) {
          tile.style.removeProperty("--dock-wave");
          continue;
        }
        const weight = Math.exp(-0.82 * distance * distance);
        const zoom = weight * Math.min(wave / 100 - 1, Math.max(0, (width - 34) / 32));
        tile.style.setProperty("--dock-wave",
          `translate(${distance * zoom * 19}px, ${-20 * zoom}px) scale(${1 + zoom})`);
      }
    };
    const track = (event: PointerEvent) => {
      if (event.pointerType !== "touch") paint(event.clientX);
    };
    let hot: Element | null = null;
    let settle: ReturnType<typeof setTimeout>;
    const onScroll = () => {
      if (!scrolling.current) {
        scrolling.current = true;
        enter(undefined);
        reset();
        hot?.removeAttribute("data-pointed");
        hot = null;
      }
      clearTimeout(settle);
      settle = setTimeout(() => { scrolling.current = false; }, 120);
    };
    strip?.addEventListener("scroll", onScroll, { passive: true });
    let disposed = false;
    const unlisten = !preview && listen<[number, number] | null>("island-pointer", ({ payload }) => {
      if (disposed || scrolling.current) return;
      const hit = payload && document.elementFromPoint(...payload);
      const button = hit?.closest("button") ?? null;
      if (hit && row.contains(hit) && payload) paint(payload[0]);
      else if (tiles.length) reset();
      if (hot === button) return;
      hot?.removeAttribute("data-pointed");
      hot = button;
      hot?.setAttribute("data-pointed", "");
      enter(button && row.contains(button) ? button.dataset.kind : undefined);
    }, { target: "island" }).catch(() => undefined);
    const onMotionChange = () => { if (reduced.matches) reset(); };
    const onResize = () => { if (tiles.length) measure(); };
    window.addEventListener("resize", onResize);
    row.addEventListener("pointerenter", track);
    row.addEventListener("pointermove", track);
    row.addEventListener("pointerleave", reset);
    row.addEventListener("pointercancel", reset);
    reduced.addEventListener("change", onMotionChange);
    return () => {
      disposed = true;
      clearTimeout(settle);
      scrolling.current = false;
      strip?.removeEventListener("scroll", onScroll);
      if (unlisten) void unlisten.then(stop => stop?.());
      hot?.removeAttribute("data-pointed");
      reset();
      window.removeEventListener("resize", onResize);
      row.removeEventListener("pointerenter", track);
      row.removeEventListener("pointermove", track);
      row.removeEventListener("pointerleave", reset);
      row.removeEventListener("pointercancel", reset);
      reduced.removeEventListener("change", onMotionChange);
    };
  }, [wave, preview, layout]);
  return { dock, scrolling };
}

const fixed = [
  { id: "recent", kind: "recent", label: t("最近", "Recent") },
  { id: "saved", kind: "saved", label: t("收藏", "Favorites") },
];

type DockProps = { preferences: IslandPreferences } & (
  { preview: true } | {
    preview?: false;
    view: IslandView | null;
    pinned: boolean;
    change: (view: IslandView | null) => void;
    activate: (item: IslandShortcut) => void;
    edit: (id: string) => void;
    remove: (id: string) => void;
  }
);

export function IslandDock(props: DockProps) {
  const { preferences: { items, wave, delay, remote }, preview = false } = props;
  const skin = useIconSkin();
  const strip = useRef<HTMLDivElement>(null);
  const offset = useRef(0);
  const [edges, setEdges] = useState({ prev: false, next: true });
  const lastCount = useRef(items.length);
  const [menu, setMenu] = useState<string>();
  const selected = items.find(item => item.id === menu);
  const [sample, setSample] = useState<IslandView | null>(null);
  const view = props.preview ? sample : props.view;
  const pinned = !props.preview && props.pinned;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancel = () => clearTimeout(timer.current);
  const overflow = items.length > 8;
  function checkEdges() {
    const el = strip.current;
    if (!el) return;
    offset.current = el.scrollLeft;
    const prev = el.scrollLeft > 1;
    const next = el.scrollWidth - el.clientWidth - el.scrollLeft > 1;
    setEdges(old => old.prev === prev && old.next === next ? old : { prev, next });
  }
  useEffect(() => {
    const el = strip.current;
    const added = preview && items.length > lastCount.current;
    lastCount.current = items.length;
    if (!overflow) offset.current = 0;
    if (!el) return;
    el.scrollLeft = added ? el.scrollWidth : offset.current;
    checkEdges();
    const observer = new ResizeObserver(checkEdges);
    observer.observe(el);
    return () => observer.disconnect();
  }, [items.length, menu, overflow, preview]);
  useEffect(() => {
    loadActionImages(items.map(item => item.action));
  }, [items]);
  useEffect(() => cancel, [pinned, view, delay, items, menu, remote]);
  function change(target: IslandView | null) {
    if (props.preview) setSample(target);
    else props.change(target);
  }
  function hover(kind?: string) {
    cancel();
    if (!kind || pinned || selected || scrolling.current) return;
    const target = previewFor(kind, remote) ?? null;
    if (target !== view) timer.current = setTimeout(() => change(target), target ? delay : 240);
  }
  const { dock, scrolling } = useDockWave(hover, wave, preview, JSON.stringify([menu, items.map(item => item.id)]));
  function turnPage(step: number) {
    cancel();
    const el = strip.current;
    if (el) el.scrollBy({ left: step * el.clientWidth,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
  const nav = (step: number) => <Button variant="plain" type="button" className="island-page"
    aria-label={step < 0 ? t("上一页", "Previous page") : t("下一页", "Next page")}
    disabled={step < 0 ? !edges.prev : !edges.next}
    onClick={() => turnPage(step)}>
    {step < 0 ? <ChevronLeft size={16} /> : <ChevronRight size={16} />}
  </Button>;
  function tile(item: IslandShortcut, locked = false) {
    const { kind, action } = item;
    const label = shortcutLabel(item);
    const target = previewFor(kind, remote);
    const caption = item.label || (kind === "screenshot" ? t("截图", "Capture")
      : kind === "screenrecord" ? t("录屏", "Record")
      : preview && kind === "quickmemory" ? t("命令速查", "Cmds")
      : preview && kind === "operations" ? t("工作台", "Work") : label);
    const [Icon, light, dark] = tiles[kind as TileKind] ?? tiles.operations;
    return <Button key={(locked ? "fixed:" : "item:") + item.id} variant="plain" type="button" data-kind={kind}
      title={label} aria-label={label} aria-expanded={target ? view === target : undefined}
      style={{ "--tile-light": light, "--tile-dark": dark } as CSSProperties}
      onMouseEnter={() => hover(kind)} onMouseLeave={cancel}
      onContextMenu={event => {
        event.preventDefault();
        if (!locked && !preview) {
          cancel();
          if (!pinned) change(null);
          setMenu(item.id);
        }
      }}
      onClick={() => {
        cancel();
        if (target && (previews[target].click === "shelf" || props.preview)) change(target);
        else if (!props.preview) props.activate(item);
      }}>
      <span className="island-tile" data-artwork={!!action}>
        {action ? <ActionIcon action={action} size={25} imageSize={31} /> :
          skin === "classic" && (kind === "search" || isBuiltinFeature(kind))
            ? <ThemedIcon kind={kind} size={24} /> : <Icon size={21} />}
      </span>
      <span>{caption}</span>
    </Button>;
  }

  return <div ref={dock} className="launcher-island-actions" data-skin={skin} data-preview={preview}
    onMouseLeave={() => { cancel(); if (preview) setSample(null); }}>
    {selected && !props.preview ? <div className="island-edit" role="group" aria-label={shortcutLabel(selected)}>
      <strong>{shortcutLabel(selected)}</strong>
      <Button variant="secondary" onClick={() => { setMenu(undefined); props.edit(selected.id); }}>
        <Pencil size={14}/>{t("编辑", "Edit")}</Button>
      <Button variant="secondary" className="island-remove" onClick={() => { setMenu(undefined); props.remove(selected.id); }}>
        <Trash2 size={14}/>{t("移除", "Remove")}</Button>
      <Button variant="plain" aria-label={t("取消", "Cancel")} onClick={() => setMenu(undefined)}><X size={16}/></Button>
    </div> : <>
      {overflow && nav(-1)}
      {overflow ? <div ref={strip} className="island-dock-strip" onScroll={() => {
        checkEdges();
        if (!pinned && view) change(null);
      }}>{items.map(item => tile(item))}</div> : items.map(item => tile(item))}
      {!items.length && <Button variant="plain" onClick={() => !props.preview && props.edit("__settings__")}>
        <Settings size={18}/>{t("配置快捷栏", "Customize shortcuts")}</Button>}
      {overflow && nav(1)}
      {fixed.map(item => tile(item, true))}
    </>}
  </div>;
}
