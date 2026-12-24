import { JsonComparison } from "@/launcher/JsonComparison";
import { jsonEntries, type JsonEntry } from "@/launcher/clipboardJson";
import { classifyText } from "@/launcher/contentRegistry";
import { SmartTextActions } from "@/launcher/SmartTextActions";
import { nativeMessage } from "@/nativeMessage";
import { t } from "../i18n";
import { Button, Input, Modal, TextArea } from "@/components/ui/controls";
import { invoke } from "@tauri-apps/api/core";
import { Archive, Files, PencilLine, Search, StickyNote } from "lucide-react";
import { hub, type ImportResult } from "@/builtins/filehub/api";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { ClipboardEntry, ClipboardFavorite } from "@/types/actions";
import { useFavoriteImagePreview } from "./useFavoriteImagePreview";
import { BuiltinIcon } from "@/components/BuiltinIcon";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { MarkdownPreview } from "@/components/MarkdownPreview";
import { WindowPinButton } from "@/components/WindowPinButton";
import { animatePanelEnter } from "@/motion/presets";
import { useGsapContext } from "@/motion/useGsapContext";
import { useKeyboardStore } from "@/store/useKeyboardStore";
import { useReducedMotion } from "@/motion/useReducedMotion";
import { getWindowPinState, WINDOW_PIN_CHANGED_EVENT, type WindowPinState } from "@/windowPinning";
import {
  clipboardEntryMeta,
  clipboardEntryPreview,
  clipboardEntryTitle,
  filterClipboardEntries,
  isClipboardFile,
  isFavoriteEntry,
  markdownFilename,
  resolveSelectedEntryId,
} from "./clipboardPanelModel";

interface ClipboardPanelProps {
  items: ClipboardEntry[];
  favorites: ClipboardFavorite[];
  onCopyText: (text: string, options?: { keepOpen?: boolean }) => void;
  onCopyImage: (id: string, options?: { keepOpen?: boolean }) => void;
  onClear: () => void;
  onClose: () => void;
  onToggleFavorite: (entry: ClipboardEntry) => void;
  onRemoveFavorite: (id: string) => void;
  onClearFavorites: () => void;
  onSaveFavoriteNote: (id: string, note: string) => Promise<void>;
  onSaveMarkdown: (content: string, defaultFilename: string) => Promise<"saved" | "cancelled">;
}

type FilterType = "all" | "text" | "image" | "files" | "favorites";
type ArchiveState = { busy?: boolean; result?: ImportResult; error?: string; undone?: boolean };
type TextView = "source" | "markdown";
type TextClipboardEntry = Extract<ClipboardEntry, { kind: "text" }>;

const shellStyle: CSSProperties = {
  width: "100vw",
  height: "100%",
  borderRadius: "24px 24px 0 0",
  display: "grid",
  gridTemplateRows: "auto minmax(0, 1fr) auto",
  padding: "14px 18px 12px",
  position: "relative",
  overflow: "hidden",
  boxSizing: "border-box",
  color: "var(--dl-text)",
};

const glassShellStyle: CSSProperties = {
  ...shellStyle,
  background:
    "radial-gradient(circle at 34% 82%, rgba(35,126,112,0.22), transparent 28%), radial-gradient(circle at 76% 74%, rgba(37,72,132,0.18), transparent 30%), var(--theme-bg, rgba(22,24,30,0.76))",
  border: "1px solid var(--theme-border, rgba(180,195,225,0.36))",
  boxShadow: "var(--theme-window-shadow, 0 -2px 8px rgba(0,0,0,0.10)), inset 0 1px 0 rgba(255,255,255,0.18)",
  backdropFilter: "blur(var(--theme-blur, 34px)) saturate(165%)",
  WebkitBackdropFilter: "blur(var(--theme-blur, 34px)) saturate(165%)",
};

const scrollButtonStyle: CSSProperties = {
  width: 32,
  height: 22,
  padding: 0,
  borderRadius: 8,
  border: "1px solid var(--dl-border)",
  background: "var(--dl-control-bg)",
  color: "var(--dl-text)",
  cursor: "pointer",
  display: "grid",
  placeItems: "center",
  boxSizing: "border-box",
};

export function ClipboardPanel({
  items,
  favorites,
  onCopyText,
  onCopyImage,
  onClear,
  onClose,
  onToggleFavorite,
  onRemoveFavorite,
  onClearFavorites,
  onSaveFavoriteNote,
  onSaveMarkdown,
}: ClipboardPanelProps) {
  const glass = useKeyboardStore(state => state.theme.keyboardSkin === "original");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [archives, setArchives] = useState<Record<string, ArchiveState>>({});
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<FilterType>("all");
  const imagePreview = useFavoriteImagePreview(filter === "favorites");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pinned, setPinned] = useState(false);
  const progress = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ prev: false, next: false });
  const [textView, setTextView] = useState<TextView>("source");
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [expandedMarkdown, setExpandedMarkdown] = useState<TextClipboardEntry | null>(null);
  const [editingNote, setEditingNote] = useState<ClipboardFavorite | null>(null);
  const [markdownCopyState, setMarkdownCopyState] = useState<"idle" | "all">("idle");
  const windowLabel = getCurrentWindow().label;
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();
  const { confirm: confirmAction, dialog: confirmDialog } = useConfirmDialog();

  const textCount = items.filter((entry) => entry.kind === "text").length;
  const imageCount = items.filter((entry) => entry.kind === "image").length;
  const fileItems = useMemo(() => items.filter(isClipboardFile), [items]);
  const displayItems = filter === "favorites" ? favorites : items;
  const favoritesById = useMemo(() => new Map(favorites.map(entry => [entry.id, entry])), [favorites]);

  const typedItems = useMemo(() => {
    if (filter === "files") return fileItems;
    if (filter === "text") return displayItems.filter((entry) => entry.kind === "text");
    if (filter === "image") return displayItems.filter((entry) => entry.kind === "image");
    return displayItems;
  }, [displayItems, filter, fileItems]);

  useEffect(() => {
    const ids = new Set([...items, ...favorites].map(item => item.id));
    setArchives(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => ids.has(id))));
  }, [items, favorites]);

  const filtered = useMemo(() => filterClipboardEntries(typedItems, search, favoritesById), [typedItems, search, favoritesById]);
  const selectedEntry = filtered.find((entry) => entry.id === selectedId) ?? filtered[0] ?? null;

  const [comparison, compare] = useState<{ entries: JsonEntry[]; current: string }>();

  const updateScrollProgress = useCallback(() => {
    const scroller = listRef.current;
    if (!scroller) return;
    const max = scroller.scrollWidth - scroller.clientWidth;
    const left = Math.max(0, Math.min(max, scroller.scrollLeft));
    const prev = left > 1;
    const next = max - left > 1;
    setEdges(old => old.prev === prev && old.next === next ? old : { prev, next });
    if (progress.current) progress.current.style.transform = `scaleX(${max > 0 ? .12 + .88 * left / max : 1})`;
  }, []);

  const scrollCards = (direction: "prev" | "next") => {
    const scroller = listRef.current;
    if (!scroller) return;
    const firstCard = scroller.querySelector<HTMLElement>("[data-clipboard-card]");
    const step = firstCard ? firstCard.getBoundingClientRect().width + 16 : 376;
    scroller.scrollBy({ left: direction === "next" ? step : -step, behavior: reducedMotion ? "auto" : "smooth" });
  };

  useEffect(() => {
    setSelectedId((current) => resolveSelectedEntryId(filtered, current));
  }, [filtered]);

  useEffect(() => {
    imagePreview?.dismiss();
  }, [filtered, imagePreview]);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    list.scrollLeft = 0;
    updateScrollProgress();
  }, [filter, search, updateScrollProgress]);

  useEffect(() => {
    updateScrollProgress();
    const list = listRef.current;
    if (!list) return;
    const observer = new ResizeObserver(updateScrollProgress);
    observer.observe(list);
    return () => observer.disconnect();
  }, [filtered.length, edges.prev || edges.next, updateScrollProgress]);

  useEffect(() => {
    if (!expandedMarkdown) return;
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setExpandedMarkdown(null);
    };
    window.addEventListener("keydown", handleEscape, true);
    return () => {
      window.removeEventListener("keydown", handleEscape, true);
    };
  }, [expandedMarkdown]);

  useGsapContext(rootRef, () => {
    if (!rootRef.current) return;
    animatePanelEnter(rootRef.current, reducedMotion);
  }, [reducedMotion]);

  useEffect(() => {
    const handleBlur = () => {
      if (!pinned) onClose();
    };
    window.addEventListener("blur", handleBlur);
    return () => window.removeEventListener("blur", handleBlur);
  }, [onClose, pinned]);

  useEffect(() => {
    let cancelled = false;
    getWindowPinState(windowLabel)
      .then((state) => {
        if (!cancelled) setPinned(state.pinned);
      })
      .catch(() => {});

    let unlisten: (() => void) | null = null;
    listen<WindowPinState>(WINDOW_PIN_CHANGED_EVENT, (event) => {
      if (event.payload.label === windowLabel) {
        setPinned(event.payload.pinned);
      }
    })
      .then((nextUnlisten) => {
        unlisten = nextUnlisten;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [windowLabel]);

  const runArchive = async (id: string, action: "add" | "undo" | "show") => {
    const prior = archives[id];
    if (prior?.busy) return;
    const update = (next: ArchiveState) => setArchives(prev => ({ ...prev, [id]: next }));
    imagePreview?.dismiss();
    update({ ...prior, busy: true });
    try {
      if (action === "add") {
        const result = await hub.fromClipboard(id);
        update({ result, error: result.errors.join(" · ") });
      } else if (action === "undo" && prior?.result) {
        await hub.undo(prior.result.undo);
        update({ undone: true });
      } else if (prior?.result) {
        await hub.show("archive:" + prior.result.ids.join(","));
        update(prior);
      }
    } catch (err) {
      update({ ...prior, error: nativeMessage(err) });
    }
  };

  const copyEntry = async (entry: ClipboardEntry) => {
    imagePreview?.dismiss();
    if (entry.kind === "files") {
      try {
        await invoke("copy_clipboard_files", { id: entry.id });
        if (!pinned) onClose();
      } catch (err) {
        setArchives(prev => ({ ...prev, [entry.id]: { ...prev[entry.id], error: nativeMessage(err) } }));
        return;
      }
    }
    setCopiedId(entry.id);
    window.setTimeout(() => setCopiedId(null), 950);
    if (entry.kind === "text") {
      onCopyText(entry.content, { keepOpen: pinned });
    } else if (entry.kind === "image") {
      onCopyImage(entry.id, { keepOpen: pinned });
    }
  };

  const toggleFavorite = (entry: ClipboardEntry) => {
    if (isFavoriteEntry(entry, favorites)) {
      onRemoveFavorite(entry.id);
    } else {
      onToggleFavorite(entry);
    }
  };

  const saveSelectedMarkdown = async () => {
    if (!selectedEntry || selectedEntry.kind !== "text" || saveState === "saving") return;
    setSaveState("saving");
    try {
      const result = await onSaveMarkdown(selectedEntry.content, markdownFilename(selectedEntry));
      setSaveState(result === "saved" ? "saved" : "idle");
      if (result === "saved") {
        window.setTimeout(() => setSaveState("idle"), 1600);
      }
    } catch (error) {
      console.error("save clipboard markdown failed", error);
      setSaveState("error");
      window.setTimeout(() => setSaveState("idle"), 1800);
    }
  };

  const copyExpandedMarkdown = () => {
    if (!expandedMarkdown) return;
    onCopyText(expandedMarkdown.content, { keepOpen: true });
    setMarkdownCopyState("all");
    window.setTimeout(() => setMarkdownCopyState("idle"), 1200);
  };

  return (
    <div ref={rootRef} className="motion-panel theme-window-surface" style={glass ? glassShellStyle : shellStyle} data-tauri-drag-region>
      <header
        style={{
          display: "flex", flexWrap: "wrap", minHeight: 36,
          gap: 10,
          alignItems: "center",
          minWidth: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", minWidth: 0 }}>
          <BuiltinIcon feature="clipboard" size={27} title={t("剪贴板历史", "Clipboard history")} />
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: "1 1 520px", flexWrap: "wrap" }} data-tauri-drag-region="false">
          <label className="dl-search-field"
            style={{
              height: 32,
              minWidth: 140,
              maxWidth: 300,
              flex: "1 1 140px",
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "0 12px",
              borderRadius: 9,
              borderWidth: 1,
              borderStyle: "solid",
              background: "var(--dl-control-bg)",
              color: "var(--dl-muted)",
              boxSizing: "border-box",
            }}
          >
            <Search size={15} aria-hidden />
            <Input density="plain" aria-label={t("搜索剪贴板", "Search clipboard")}
              type="search" placeholder={t("搜索内容或备注", "Search contents or notes")}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Escape" && search) {
                  event.stopPropagation();
                  event.preventDefault();
                  setSearch("");
                }
                if (event.key === "Enter" && search.trim() && filtered.length === 1 && !event.repeat) {
                  event.preventDefault();
                  void copyEntry(filtered[0]);
                }
              }}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              autoFocus
              style={{ minWidth: 0, flex: 1, background: "transparent", color: "var(--dl-text)", fontSize: "var(--dl-font-size)" }}
            />
          </label>

          <nav style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0, flexWrap: "wrap" }}>
            <FilterButton active={filter === "all"} label={t("全部", "All")} count={items.length} onClick={() => setFilter("all")} />
            <FilterButton active={filter === "text"} label={t("文本", "Text")} count={textCount} onClick={() => setFilter("text")} />
            <FilterButton active={filter === "image"} label={t("图片", "Images")} count={imageCount} onClick={() => setFilter("image")} />
            <FilterButton active={filter === "files"} label={t("文件", "File")} count={fileItems.length} onClick={() => setFilter("files")} />
            <FilterButton active={filter === "favorites"} label={t("收藏", "Favorites")} count={favorites.length} onClick={() => setFilter("favorites")} />
          </nav>
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 7, minWidth: 0, paddingRight: 4, marginLeft: "auto", flexWrap: "wrap" }} data-tauri-drag-region="false">
          {selectedEntry?.kind === "text" && <>
          <div
            style={{
              height: 28,
              display: "flex",
              alignItems: "center",
              padding: 2,
              borderRadius: 9,
              border: "1px solid var(--dl-border)",
              background: "var(--dl-control-bg)",
            }}
          >
            <TextViewButton active={textView === "source"} label={t("原文", "Source")} onClick={() => setTextView("source")} />
            <TextViewButton active={textView === "markdown"} label="Markdown" onClick={() => setTextView("markdown")} />
          </div>
          <Button density="compact"
            type="button"
            title={t("将当前文本保存为 Markdown 文件", "Save this text as a Markdown file")}
            disabled={saveState === "saving"}
            onClick={saveSelectedMarkdown}
            style={{ minWidth: 76 }}
          >
            {saveState === "saving" ? t("保存中…", "Saving…") : t("保存 .md", "Save .md")}
          </Button>
          </>}
          {displayItems.length > 0 && !search.trim() && (filter === "all" || filter === "favorites") && <Button variant="ghost" density="compact"
            type="button"
            title={filter === "favorites" ? t("清空收藏", "Clear favorites") : t("清空历史", "Clear history")}
            onClick={async () => {
              if (filter === "favorites") {
                if (favorites.length === 0) return;
                const confirmed = await confirmAction({
                  title: t("清空全部收藏", "Clear all favorites"),
                  message: t("将移除全部收藏项目。剪贴板历史中的原始内容不会被删除。", "Remove all favorites? Original clipboard entries will remain."),
                  confirmLabel: t("清空收藏", "Clear favorites"),
                });
                if (confirmed) onClearFavorites();
                return;
              }
              if (items.length === 0) return;
              const confirmed = await confirmAction({
                title: t("清空剪贴板历史", "Clear clipboard history"),
                message: t("将删除全部剪贴板历史记录，已收藏的项目仍会保留。", "Delete all clipboard history? Favorites will remain."),
                confirmLabel: t("清空历史", "Clear history"),
              });
              if (confirmed) onClear();
            }}
          >
            {t("清空", "Clear")}
          </Button>}
          <WindowPinButton />
        </div>
      </header>

      <section
        ref={listRef}
        className="motion-list motion-scroll-area"
        style={{
          display: "flex",
          gap: 16,
          minWidth: 0,
          minHeight: 0,
          height: "100%",
          overflowX: "auto",
          overflowY: "hidden",
          padding: "14px 0 0",
          alignItems: "stretch",
          boxSizing: "border-box",
        }}
        onScroll={() => {
          imagePreview?.dismiss();
          updateScrollProgress();
        }}
        data-tauri-drag-region="false"
      >
        {filtered.length === 0 ? (
          <div style={{ width: "100%", height: "100%", display: "grid", placeItems: "center", color: "var(--dl-muted)", fontSize: "var(--dl-title)" }}>
            {search.trim() ? t("没有匹配的内容或备注", "No matching content or notes") : filter === "favorites" ? t("暂无收藏", "No favorites yet") : t("暂无剪贴板历史", "No clipboard history")}
          </div>
        ) : (
          filtered.map((entry, index) => (
            <ClipboardCard
              key={entry.id}
              entry={entry}
              index={index + 1}
              selected={selectedEntry?.id === entry.id}
              favorite={favoritesById.get(entry.id)}
              onEditNote={saved => {
                imagePreview?.dismiss();
                setEditingNote(saved);
              }}
              copied={copiedId === entry.id}
              glass={glass}
              reducedMotion={reducedMotion}
              renderMarkdown={textView === "markdown"}
              onExpandMarkdown={
                entry.kind === "text"
                  ? () => {
                      setExpandedMarkdown(entry);
                      setMarkdownCopyState("idle");
                    }
                  : undefined
              }
              imagePreview={imagePreview}
              onSelect={() => setSelectedId(entry.id)}
              onCompare={() => compare({ entries: jsonEntries(items, favorites), current: entry.id })}
              onCopy={() => copyEntry(entry)}
              archive={archives[entry.id]}
              onArchive={action => void runArchive(entry.id, action)}
              onToggleFavorite={() => toggleFavorite(entry)}
            />
          ))
        )}
      </section>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 12, position: "relative" }} data-tauri-drag-region="false">
        {search.trim() && filtered.length === 1 && <Button density="compact" variant="ghost" onClick={() => copyEntry(filtered[0])}>
          {t("复制唯一结果 ↵", "Copy only result ↵")}
        </Button>}
        {(edges.prev || edges.next) && <>
        <Button variant="plain" type="button" disabled={!edges.prev} style={scrollButtonStyle} onClick={() => scrollCards("prev")} aria-label={t("上一组", "Previous group")}>
          <ChevronIcon direction="left" />
        </Button>
        <div
          style={{
            width: 150,
            height: 3,
            borderRadius: 999,
            background: "var(--dl-control-bg)",
            overflow: "hidden",
          }}
        >
          <div ref={progress}
            style={{
              transformOrigin: "left",
              transform: "scaleX(.12)",
              height: "100%",
              borderRadius: 999,
              background: "var(--dl-focus)",
            }}
          />
        </div>
        <Button variant="plain" type="button" disabled={!edges.next} style={scrollButtonStyle} onClick={() => scrollCards("next")} aria-label={t("下一组", "Next group")}>
          <ChevronIcon direction="right" />
        </Button>
        </>}
        {saveState !== "idle" && saveState !== "saving" && (
          <span
            role="status"
            style={{
              position: "absolute",
              right: 6,
              fontSize: "var(--dl-caption)",
              fontWeight: 700,
              color: saveState === "saved" ? "var(--dl-success)" : "var(--dl-danger)",
            }}
          >
            {saveState === "saved" ? t("Markdown 已保存", "Markdown saved") : t("保存失败", "Save failed")}
          </span>
        )}
      </div>
      {comparison && <JsonComparison {...comparison} close={() => compare(undefined)} />}
      {expandedMarkdown && (
        <MarkdownExpandedDialog
          entry={expandedMarkdown}
          copyState={markdownCopyState}
          onCopyAll={copyExpandedMarkdown}
          onClose={() => setExpandedMarkdown(null)}
        />
      )}
      {editingNote && <FavoriteNoteDialog entry={editingNote} onClose={() => setEditingNote(null)}
        onSave={onSaveFavoriteNote} />}
      {confirmDialog}
    </div>
  );
}

function FavoriteNoteDialog({ entry, onClose, onSave }: {
  entry: ClipboardFavorite;
  onClose: () => void;
  onSave: ClipboardPanelProps["onSaveFavoriteNote"];
}) {
  const [draft, setDraft] = useState(entry.note ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const count = Array.from(draft).length;
  const changed = draft.trim() !== (entry.note ?? "");
  const title = entry.note ? t("编辑备注", "Edit note") : t("添加备注", "Add note");
  async function save() {
    if (!changed || saving || count > 200) return;
    setSaving(true);
    setError("");
    try {
      await onSave(entry.id, draft.trim());
      onClose();
    } catch (reason) {
      setSaving(false);
      setError(t("备注保存失败，请重试。", "Could not save note. Try again.") + String(reason));
    }
  }
  return <Modal aria-label={title} dismiss={() => { if (!saving) onClose(); }}
    style={{ width: 408, maxWidth: "92vw" }}>
    <form onSubmit={event => { event.preventDefault(); void save(); }}
      style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        <StickyNote size={17} aria-hidden />
        <strong style={{ flexShrink: 0 }}>{title}</strong>
        <span style={{ color: "var(--dl-muted)", fontSize: "var(--dl-font-size-sm)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {clipboardEntryTitle(entry)}
        </span>
      </div>
      <TextArea autoFocus aria-label={t("收藏备注", "Favorite note")} value={draft} rows={3} disabled={saving}
        style={{ width: "100%", resize: "none" }} placeholder={t("写下这条收藏的用途或来源", "Describe its purpose or source")}
        aria-invalid={count > 200} onChange={event => setDraft(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void save();
          }
        }} />
      {error && <span role="alert" style={{ color: "var(--dl-danger)", overflowWrap: "anywhere" }}>{error}</span>}
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <small style={{ marginRight: "auto", color: count > 200 ? "var(--dl-danger)" : "var(--dl-muted)" }}>{count}/200</small>
        {entry.note && <Button variant="ghost" disabled={saving || !draft} onClick={() => setDraft("")}>{t("清空备注", "Clear note")}</Button>}
        <Button disabled={saving} onClick={onClose}>{t("取消", "Cancel")}</Button>
        <Button type="submit" variant="primary" disabled={saving || !changed || count > 200}>
          {saving ? t("保存中…", "Saving…") : t("保存", "Save")}
        </Button>
      </div>
    </form>
  </Modal>;
}

function MarkdownExpandedDialog({
  entry,
  copyState,
  onCopyAll,
  onClose,
}: {
  entry: TextClipboardEntry;
  copyState: "idle" | "all";
  onCopyAll: () => void;
  onClose: () => void;
}) {

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("Markdown 放大预览", "Expand Markdown preview")}
      data-tauri-drag-region="false"
      style={{
        position: "absolute",
        inset: 10,
        zIndex: 100,
        display: "grid",
        gridTemplateRows: "48px minmax(0, 1fr) 32px",
        padding: "0 18px 14px",
        borderRadius: 18,
        overflow: "hidden",
        boxSizing: "border-box",
        background: "var(--dl-surface)",
        border: "1px solid var(--dl-border)",
        boxShadow: "0 12px 30px rgba(0,0,0,0.22)",
      }}
    >
      <header style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
        <strong
          style={{
            minWidth: 0,
            flex: 1,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            color: "var(--dl-text)",
            fontSize: "var(--dl-font-size-lg)",
          }}
        >
          {clipboardEntryTitle(entry)}
        </strong>
        <Button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onCopyAll}
          style={{ color: copyState === "all" ? "var(--dl-success)" : undefined }}
        >
          {copyState === "all" ? t("已复制全文", "Full text copied") : t("复制全文", "Copy all text")}
        </Button>
        <Button variant="ghost"
          type="button"
          aria-label={t("关闭 Markdown 预览", "Close Markdown preview")}
          title={t("关闭（Esc）", "Close (Esc)")}
          onClick={onClose}
          style={{ width: 32, padding: 0, fontSize: 18 }}
        >
          ×
        </Button>
      </header>

      <div
        style={{
          minHeight: 0,
          overflow: "hidden",
          padding: "22px 26px",
          borderRadius: 12,
          background: "var(--dl-panel)",
          border: "1px solid var(--dl-border)",
          userSelect: "text",
          WebkitUserSelect: "text",
          cursor: "text",
        }}
      >
        <MarkdownPreview content={entry.content} expanded />
      </div>

      <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", color: "var(--dl-muted)", fontSize: "var(--dl-caption)" }}>
        <span>{t("像普通文本一样拖动选择，按 Cmd/Ctrl+C 复制", "Drag to select text and press Cmd/Ctrl+C to copy")}</span>
        <span>{entry.content.length} chars</span>
      </div>
    </div>
  );
}

function ChevronIcon({ direction }: { direction: "left" | "right" }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      style={{ display: "block" }}
    >
      <path
        d={direction === "left" ? "M10 4.5 6 8l4 3.5" : "M6 4.5 10 8l-4 3.5"}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function TextViewButton({ active, label, onClick }: { active: boolean; label: string; onClick: () => void }) {
  return (
    <Button variant="plain"
      type="button"
      aria-pressed={active}
      onClick={onClick}
      style={{
        height: 24,
        padding: "0 9px",
        border: 0,
        borderRadius: 7,
        background: active ? "var(--dl-highlight)" : "transparent",
        color: active ? "var(--dl-text)" : "var(--dl-muted)",
        fontSize: "var(--dl-caption)",
        fontWeight: 750,
        cursor: "pointer",
      }}
    >
      {label}
    </Button>
  );
}

function FilterButton({
  active,
  label,
  count,
  onClick,
  disabled,
}: {
  active: boolean;
  label: string;
  count: number;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button variant="ghost" density="compact" aria-pressed={active}
      type="button"
      onClick={onClick}
      disabled={disabled}
    >
      {label} {count}
    </Button>
  );
}

function ImageTextAction({ id }: { id: string }) {
  const [reading, lock] = useState(false);
  const [message, show] = useState("");
  const copy = async () => {
    lock(true);
    show("");
    try {
      await invoke("copy_clipboard_image_text", { id });
      show(t("已复制", "Copied"));
    } catch (e) {
      const reason = String(e);
      show(reason.includes("No text recognized") ? t("未识别到文字", "No text found")
        : reason.includes("Image too large") ? t("图片太大", "Image too large")
        : reason.includes("OCR busy") ? t("请稍后再试", "OCR busy")
        : t("无法识别图片", "OCR unavailable"));
    } finally { lock(false); }
  };
  return <div className="smart-actions clipboard-tools" onClick={e => e.stopPropagation()}>
    <Button density="compact" disabled={reading} onClick={copy}>
      {reading ? t("识别中…", "Reading…") : t("复制图片文字", "Copy image text")}
    </Button>
    {message && <span role="status">{message}</span>}
  </div>;
}

function ClipboardCard({
  entry,
  index,
  selected,
  favorite,
  onEditNote,
  copied,
  glass,
  reducedMotion,
  renderMarkdown,
  onExpandMarkdown,
  imagePreview,
  onSelect,
  onCompare,
  onCopy,
  archive,
  onArchive,
  onToggleFavorite,
}: {
  entry: ClipboardEntry;
  index: number;
  selected: boolean;
  favorite?: ClipboardFavorite;
  onEditNote: (saved: ClipboardFavorite) => void;
  copied: boolean;
  glass: boolean;
  reducedMotion: boolean;
  renderMarkdown: boolean;
  onExpandMarkdown?: () => void;
  imagePreview?: ReturnType<typeof useFavoriteImagePreview>;
  onSelect: () => void;
  onCompare: () => void;
  onCopy: () => void;
  archive?: ArchiveState;
  onArchive: (action: "add" | "undo" | "show") => void;
  onToggleFavorite: () => void;
}) {
  const text = entry.kind === "text" ? entry.content : "";
  const candidate = useMemo(() => classifyText(text), [text]);
  const selectedBackground = glass
    ? "linear-gradient(135deg, rgba(112,139,189,0.82), rgba(139,133,174,0.82))"
    : "var(--dl-surface)";
  const copiedBackground = glass
    ? "linear-gradient(135deg, rgba(74,126,192,0.42), rgba(126,125,178,0.48))"
    : "var(--dl-highlight)";
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onCopy();
    }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      onFocus={onSelect}
      onClick={onCopy}
      onKeyDown={handleKeyDown}
      data-clipboard-card
      style={{
        width: 360,
        height: "100%",
        minHeight: 0,
        flex: "0 0 360px",
        borderRadius: 12,
        border: `1px solid ${selected ? "var(--dl-focus)" : favorite ? "var(--dl-warning)" : "var(--dl-border)"}`,
        background: copied ? copiedBackground : selected ? selectedBackground : "var(--dl-control-bg)",
        boxShadow: !glass ? "var(--dl-button-shadow)" : selected
          ? "0 18px 38px rgba(0,0,0,0.36), inset 0 1px 0 rgba(255,255,255,0.17)"
          : "0 10px 26px rgba(0,0,0,0.20), inset 0 1px 0 rgba(255,255,255,0.08)",
        color: "var(--dl-text)",
        cursor: "pointer",
        padding: 18,
        textAlign: "left",
        display: "grid",
        gridTemplateRows: `26px ${favorite ? "auto " : ""}minmax(0, 1fr) ${candidate || entry.kind === "image" ? "30px" : "22px"}`,
        gridTemplateColumns: "minmax(0, 1fr)",
        gap: favorite ? 10 : 14,
        transform: "none",
        filter: "none",
        transition: reducedMotion || !glass
          ? "background-color 120ms ease, border-color 120ms ease"
          : "background 180ms ease, border-color 160ms ease, box-shadow 180ms ease",
        boxSizing: "border-box",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
          <span style={{ color: "var(--dl-muted)", fontSize: "var(--dl-font-size)", fontWeight: 700 }}>{index}</span>
          {copied && <span style={{ fontSize: "var(--dl-caption)", color: "var(--dl-focus)", fontWeight: 700 }}>{t("已复制", "Copied")}</span>}
        </div>
        <div style={{ display: "flex", gap: 6 }} onClick={event => event.stopPropagation()}>
        {(entry.kind === "image" || isClipboardFile(entry)) && (
          <Button density="compact" disabled={archive?.busy}
            title={t("复制到文件库的归档目录，保留原件", "Copy to the library archive and keep the original")}
            onClick={() => onArchive("add")}>
            <ThemedIcon kind="filehub" size={14} classic={<Archive size={14} aria-hidden />} />{archive?.busy ? t("处理中…", "Working…") : t("存入文件库", "Save to library")}
          </Button>
        )}
        <Button density="compact" aria-pressed={!!favorite}
          type="button"
          title={favorite ? t("取消收藏", "Unfavorite") : t("加入收藏", "Add to favorites")}
          onClick={(event) => {
            event.stopPropagation();
            onToggleFavorite();
          }}
          style={{ minWidth: 58 }}
        >
          {favorite ? t("已收藏", "Favorited") : t("收藏", "Favorites")}
        </Button>
        </div>
      </div>

      {favorite && <Button variant="ghost" density="compact"
        aria-label={favorite.note ? t("编辑备注", "Edit note") : t("添加备注", "Add note")}
        title={favorite.note || t("添加备注", "Add note")}
        onClick={event => { event.stopPropagation(); onEditNote(favorite); }}
        style={{
          width: "100%", justifyContent: "flex-start", gap: 7, minHeight: 30,
          background: favorite.note ? "rgba(255, 219, 125, .12)" : undefined,
          color: favorite.note ? "var(--dl-warning)" : "var(--dl-text)",
        }}>
        {favorite.note && <StickyNote size={14} aria-hidden />}
        {favorite.note && <span style={{ overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis", marginRight: "auto" }}>
          {favorite.note}
        </span>}
        <PencilLine size={14} aria-hidden />
        {!favorite.note && t("添加备注", "Add note")}
      </Button>}

      {entry.kind === "image" ? (
        <div style={{ display: "grid", gridTemplateRows: "minmax(0, 1fr) auto", gap: 12, minHeight: 0 }}>
          <img
            src={`data:image/jpeg;base64,${entry.data}`}
            alt={imagePreview ? t("收藏图片，悬停放大，单击复制", "Favorite image. Hover to enlarge or click to copy.") : t("剪贴板图片", "Clipboard image")}
            onMouseEnter={imagePreview && (() => imagePreview.hover(entry.id))}
            onMouseLeave={imagePreview?.dismiss}
            draggable={false}
            style={{
              width: "100%",
              height: "100%",
              minHeight: 0,
              objectFit: "contain",
              cursor: imagePreview ? "zoom-in" : "pointer",
              borderRadius: 10,
              background: "var(--dl-control-bg)",
            }}
            onError={(event) => { event.currentTarget.style.display = "none"; }}
          />
          <strong style={{ fontSize: "var(--dl-title)", lineHeight: 1.3 }}>{clipboardEntryTitle(entry)}</strong>
        </div>
      ) : entry.kind === "files" ? (
        <div style={{ overflow: "auto", minHeight: 0, overflowWrap: "anywhere" }}>
          <strong style={{ display: "flex", gap: 8, alignItems: "center", fontSize: "var(--dl-title)" }}>
            <Files size={18} aria-hidden />{clipboardEntryTitle(entry)}
          </strong>
          {entry.paths.map((path, i) => <p key={i} style={{ lineHeight: 1.5 }}>{path}</p>)}
        </div>
      ) : renderMarkdown ? (
        <div style={{ minHeight: 0, overflow: "hidden", paddingTop: 2 }}>
          <MarkdownPreview content={entry.content} onOpen={onExpandMarkdown} />
        </div>
      ) : (
        <div style={{ minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column", justifyContent: "flex-start", paddingTop: 4 }}>
          <strong
            style={{
              fontSize: "var(--dl-font-size-lg)",
              lineHeight: 1.48,
              fontWeight: 620,
              color: "var(--dl-text)",
              display: "-webkit-box",
              WebkitLineClamp: 16,
              WebkitBoxOrient: "vertical",
              overflow: "hidden",
              whiteSpace: "pre-wrap",
            }}
          >
            {clipboardEntryPreview(entry, selected ? 260 : 220)}
          </strong>
        </div>
      )}

      {candidate ? (
        <SmartTextActions text={text} card={{ candidate, onCompare }} />
      ) : archive && !archive.busy ? (
        <div role="status" style={{ display: "flex", alignItems: "center", gap: 5, fontSize: "var(--dl-font-size-sm)" }}
          onClick={event => event.stopPropagation()}>
          <span title={archive.error} style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", color: archive.error ? "var(--dl-warning)" : "var(--dl-success)" }}>
            {archive.undone ? t("已撤销归档", "Archive undone") : archive.result?.message}
            {archive.error && (archive.result?.ids.length ? " · " : "") + archive.error}
          </span>
          {!!archive.result?.ids.length && <Button density="compact" variant="ghost" onClick={() => onArchive("show")}>{t("查看", "View")}</Button>}
          {archive.result?.undo && <Button density="compact" variant="ghost" onClick={() => onArchive("undo")}>{t("撤销", "Undo")}</Button>}
        </div>
      ) : entry.kind === "image" ? <ImageTextAction id={entry.id}/> : <div style={{ display: "flex", alignItems: "center", gap: 7, color: "var(--dl-muted)", fontSize: "var(--dl-font-size-sm)", fontWeight: 700 }}>
        <span>{entry.kind === "files" ? t("点击复制文件", "Click to copy file") : renderMarkdown ? t("点击放大", "Click to enlarge") : t("最近", "Recent")}</span>
        <span>·</span>
        <span>{clipboardEntryMeta(entry)}</span>
      </div>}
    </div>
  );
}
