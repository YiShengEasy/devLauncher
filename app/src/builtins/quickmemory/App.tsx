import { nativeMessage } from "@/nativeMessage";
import { t as trUi } from "../../i18n";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from "react";
import { Button, Input, Modal, Select, TextArea } from "@/components/ui/controls";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { CloseIcon } from "@/icons/controlIcons";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { WindowPinButton } from "@/components/WindowPinButton";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { animateListEnter, animatePanelEnter } from "@/motion/presets";
import { useGsapContext } from "@/motion/useGsapContext";
import { useReducedMotion } from "@/motion/useReducedMotion";
import {
  createQuickMemoryId,
  deleteCustomCategory,
  deleteCustomItem,
  filterMemoryItems,
  getOrderedCategoryItems,
  mergeQuickMemoryData,
  parseTags,
  validateCategoryDraft,
  validateItemDraft,
  type CategoryDraft,
  type ItemDraft,
} from "./data";
import {
  EMPTY_QUICKMEMORY_DATA,
  kindLabel,
  type CategoryId,
  type MemoryCategory,
  type MemoryItem,
  type PointerDragState,
  type QuickMemoryData,
} from "./model";
import { loadQuickMemoryData, saveQuickMemoryData } from "./storage";
import { manifest } from "./manifest";

// Category colors are user-defined. Blend their labels with the theme foreground for contrast.
function categoryInk(accent: string) {
  return `color-mix(in srgb, var(--dl-text) 70%, ${accent})`;
}

async function copyText(value: string) {
  await navigator.clipboard.writeText(value);
}

type ItemFormDraft = ItemDraft & {
  category: CategoryId;
  priority: boolean;
};

const memoryFormStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr)",
  gap: 10,
};

const dialogTitleStyle: CSSProperties = {
  fontSize: 15,
  fontWeight: 600,
};

const dialogErrorStyle: CSSProperties = {
  fontSize: 12,
  color: "var(--dl-danger)",
};

const dialogActionsStyle: CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
  gap: 8,
};

export function QuickMemoryApp() {
  const rootRef = useRef<HTMLDivElement>(null);
  const cardListRef = useRef<HTMLElement | null>(null);
  const [activeCategory, setActiveCategory] = useState<CategoryId>("linux");
  const [query, setQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [quickMemoryData, setQuickMemoryData] = useState<QuickMemoryData>(EMPTY_QUICKMEMORY_DATA);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [categoryDialog, setCategoryDialog] = useState<{ mode: "create" | "edit"; categoryId?: string } | null>(null);
  const [categoryDraft, setCategoryDraft] = useState<CategoryDraft>({ name: "", subtitle: "", accent: "#5eead4" });
  const [itemDialog, setItemDialog] = useState<{ mode: "create" | "edit"; itemId?: string } | null>(null);
  const [itemDraft, setItemDraft] = useState<ItemFormDraft>({
    title: "",
    value: "",
    detail: "",
    kind: "command",
    tagsText: "",
    priority: false,
    category: activeCategory,
  });
  const [formError, setFormError] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [dragPos, setDragPos] = useState<{ x: number; y: number } | null>(null);
  const suppressNextClickRef = useRef(false);
  const pointerDragRef = useRef<PointerDragState | null>(null);
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const reducedMotion = useReducedMotion();
  const { confirm: confirmAction, dialog: confirmDialog } = useConfirmDialog();
  const mergedData = useMemo(() => mergeQuickMemoryData(quickMemoryData), [quickMemoryData]);
  const categories = mergedData.categories;
  const memoryItems = mergedData.items;
  const orderState = mergedData.order;
  const copyCounts = mergedData.copyCounts;

  useEffect(() => {
    let cancelled = false;
    loadQuickMemoryData()
      .then((data) => {
        if (cancelled) return;
        setQuickMemoryData(data);
        setLoadError(null);
      })
      .catch((error) => {
        if (cancelled) return;
        setLoadError(error instanceof Error ? error.message : nativeMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeWindow();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const filteredItems = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return filterMemoryItems(getOrderedCategoryItems(activeCategory, memoryItems, orderState), normalized);
  }, [activeCategory, memoryItems, orderState, query]);

  const activeMeta = categories.find((category) => category.id === activeCategory) ?? categories[0];
  const categoryCount = memoryItems.filter((item) => item.category === activeCategory).length;

  useGsapContext(rootRef, () => {
    if (!rootRef.current) return;
    animatePanelEnter(rootRef.current, reducedMotion);
  }, [reducedMotion]);

  useGsapContext(cardListRef, () => {
    if (draggingId || !cardListRef.current) return;
    const cards = Array.from(cardListRef.current.querySelectorAll<HTMLElement>("[data-memory-card-id]"));
    animateListEnter(cards, reducedMotion);
  }, [activeCategory, reducedMotion]);

  const closeWindow = () => {
    getCurrentWindow().hide().catch((error) => {
      console.error("hide quick memory window failed", error);
    });
  };

  const handleClose = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    closeWindow();
  };

  const handleDragStart = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    getCurrentWindow().startDragging().catch((error) => {
      console.error("start quick memory drag failed", error);
    });
  };

  const persistQuickMemoryData = async (next: QuickMemoryData) => {
    setQuickMemoryData(next);
    try {
      await saveQuickMemoryData(next);
      setSaveError(null);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : nativeMessage(error));
    }
  };

  const openCreateCategory = () => {
    setCategoryDraft({ name: "", subtitle: "", accent: "#5eead4" });
    setFormError(null);
    setCategoryDialog({ mode: "create" });
  };

  const openEditCategory = (category: MemoryCategory) => {
    if (category.source !== "custom") return;
    setCategoryDraft({ name: category.name, subtitle: category.subtitle, accent: category.accent });
    setFormError(null);
    setCategoryDialog({ mode: "edit", categoryId: category.id });
  };

  const openCreateItem = () => {
    setItemDraft({
      title: "",
      value: "",
      detail: "",
      kind: "command",
      tagsText: "",
      priority: false,
      category: activeCategory,
    });
    setFormError(null);
    setItemDialog({ mode: "create" });
  };

  const openEditItem = (item: MemoryItem) => {
    if (item.source !== "custom") return;
    setItemDraft({
      title: item.title,
      value: item.value,
      detail: item.detail,
      kind: item.kind,
      tagsText: item.tags.join(", "),
      priority: Boolean(item.priority),
      category: item.category,
    });
    setFormError(null);
    setItemDialog({ mode: "edit", itemId: item.id });
  };

  const saveCategoryDraft = async () => {
    const error = validateCategoryDraft(categoryDraft);
    if (error) {
      setFormError(error);
      return;
    }
    const now = new Date().toISOString();
    const nextCategories = categoryDialog?.mode === "edit" && categoryDialog.categoryId
      ? quickMemoryData.customCategories.map((category) =>
          category.id === categoryDialog.categoryId
            ? {
                ...category,
                name: categoryDraft.name.trim(),
                subtitle: categoryDraft.subtitle.trim(),
                accent: categoryDraft.accent.trim(),
                updatedAt: now,
              }
            : category
        )
      : [
          ...quickMemoryData.customCategories,
          {
            id: createQuickMemoryId("category"),
            name: categoryDraft.name.trim(),
            subtitle: categoryDraft.subtitle.trim(),
            accent: categoryDraft.accent.trim(),
            createdAt: now,
            updatedAt: now,
          },
        ];
    await persistQuickMemoryData({ ...quickMemoryData, customCategories: nextCategories });
    setCategoryDialog(null);
  };

  const saveItemDraft = async () => {
    const error = validateItemDraft(itemDraft);
    if (error) {
      setFormError(error);
      return;
    }
    const now = new Date().toISOString();
    const normalized = {
      category: itemDraft.category,
      title: itemDraft.title.trim(),
      value: itemDraft.value.trim(),
      detail: itemDraft.detail.trim(),
      kind: itemDraft.kind,
      tags: parseTags(itemDraft.tagsText),
      priority: itemDraft.priority,
      updatedAt: now,
    };
    const nextItems = itemDialog?.mode === "edit" && itemDialog.itemId
      ? quickMemoryData.customItems.map((item) =>
          item.id === itemDialog.itemId ? { ...item, ...normalized } : item
        )
      : [
          ...quickMemoryData.customItems,
          {
            id: createQuickMemoryId("memory"),
            ...normalized,
            createdAt: now,
          },
        ];
    await persistQuickMemoryData({ ...quickMemoryData, customItems: nextItems });
    setItemDialog(null);
  };

  const removeCustomCategory = async (categoryId: string) => {
    const category = categories.find((entry) => entry.id === categoryId);
    if (!category || category.source !== "custom") return;
    const confirmed = await confirmAction({
      title: trUi("删除分类", "Delete category"),
      message: trUi(`将删除“${category.name}”以及其中的全部自定义记忆。此操作无法撤销。`, `Permanently delete “${category.name}” and all its custom entries?`),
      confirmLabel: trUi("删除分类", "Delete category"),
    });
    if (!confirmed) return;
    const next = deleteCustomCategory(quickMemoryData, categoryId);
    await persistQuickMemoryData(next);
    setActiveCategory("linux");
  };

  const removeCustomItem = async (itemId: string) => {
    const item = memoryItems.find((entry) => entry.id === itemId);
    if (!item || item.source !== "custom") return;
    const confirmed = await confirmAction({
      title: trUi("删除记忆", "Delete entry"),
      message: trUi(`将删除“${item.title}”。此操作无法撤销。`, `Permanently delete “${item.title}”?`),
      confirmLabel: trUi("删除记忆", "Delete entry"),
    });
    if (!confirmed) return;
    await persistQuickMemoryData(deleteCustomItem(quickMemoryData, itemId));
  };

  const handleCopy = async (item: MemoryItem) => {
    try {
      await copyText(item.value);
      setCopiedId(item.id);
      const next = {
        ...quickMemoryData,
        copyCounts: { ...copyCounts, [item.id]: (copyCounts[item.id] ?? 0) + 1 },
      };
      void persistQuickMemoryData(next);
      window.setTimeout(() => setCopiedId((current) => current === item.id ? null : current), 1200);
    } catch (error) {
      console.error("copy quick memory failed", error);
    }
  };

  const handleCardClick = (item: MemoryItem) => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    handleCopy(item);
  };

  const swapCards = (draggedItemId: string, targetItemId: string) => {
    if (draggedItemId === targetItemId) return;
    const draggedItem = memoryItems.find((item) => item.id === draggedItemId);
    const targetItem = memoryItems.find((item) => item.id === targetItemId);
    if (!draggedItem || !targetItem || draggedItem.category !== targetItem.category) return;

    const category = draggedItem.category;
    const currentIds = getOrderedCategoryItems(category, memoryItems, orderState).map((item) => item.id);
    const draggedIndex = currentIds.indexOf(draggedItemId);
    const targetIndex = currentIds.indexOf(targetItemId);
    if (draggedIndex < 0 || targetIndex < 0) return;
    const nextIds = [...currentIds];
    nextIds[draggedIndex] = targetItemId;
    nextIds[targetIndex] = draggedItemId;
    const nextOrder = { ...orderState, [category]: nextIds };
    void persistQuickMemoryData({ ...quickMemoryData, order: nextOrder });
  };

  const resetPointerDrag = () => {
    setDraggingId(null);
    setDropTarget(null);
    setDragPos(null);
    pointerDragRef.current = null;
    window.setTimeout(() => {
      suppressNextClickRef.current = false;
    }, 0);
  };

  const registerCard = (id: string, element: HTMLElement | null) => {
    if (element) {
      cardRefs.current.set(id, element);
    } else {
      cardRefs.current.delete(id);
    }
  };

  const getDropTargetAtPoint = (x: number, y: number, draggedItemId: string): string | null => {
    for (const [id, element] of cardRefs.current) {
      if (id === draggedItemId) continue;
      const rect = element.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        return id;
      }
    }
    return null;
  };

  const handleCardMouseDown = (item: MemoryItem, event: ReactMouseEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    pointerDragRef.current = {
      itemId: item.id,
      startX: event.clientX,
      startY: event.clientY,
      isDragging: false,
    };

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const state = pointerDragRef.current;
      if (!state) return;
      const dx = moveEvent.clientX - state.startX;
      const dy = moveEvent.clientY - state.startY;
      if (!state.isDragging && Math.hypot(dx, dy) < 4) return;
      if (!state.isDragging) {
        state.isDragging = true;
        suppressNextClickRef.current = true;
        setDraggingId(state.itemId);
      }
      setDragPos({ x: moveEvent.clientX, y: moveEvent.clientY });
      setDropTarget(getDropTargetAtPoint(moveEvent.clientX, moveEvent.clientY, state.itemId));
    };

    const handleMouseUp = (upEvent: MouseEvent) => {
      const state = pointerDragRef.current;
      if (state?.isDragging) {
        const target = getDropTargetAtPoint(upEvent.clientX, upEvent.clientY, state.itemId);
        if (target) swapCards(state.itemId, target);
      }
      resetPointerDrag();
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  };

  const renderDragGhost = () => {
    if (!draggingId || !dragPos) return null;
    const item = memoryItems.find((entry) => entry.id === draggingId);
    if (!item) return null;
    return (
      <div
        style={{
          position: "fixed",
          left: dragPos.x - 95,
          top: dragPos.y - 58,
          width: 190,
          minHeight: 154,
          borderRadius: 8,
          border: `1px solid ${activeMeta.accent}`,
          background: "var(--dl-surface)",
          padding: 9,
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr)",
          gridTemplateRows: "auto auto minmax(30px, 1fr) auto",
          gap: 6,
          pointerEvents: "none",
          zIndex: 9999,
          opacity: 0.9,
          transition: "none",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: "var(--dl-text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {item.title}
          </span>
          <span
            style={{
              fontSize: 10,
              color: item.kind === "command" ? "var(--dl-focus)" : "var(--dl-warning)",
              border: "1px solid var(--dl-border)",
              background: "var(--dl-control-bg)",
              borderRadius: 999,
              padding: "2px 6px",
              flexShrink: 0,
            }}
          >
            {kindLabel[item.kind]}
          </span>
        </div>
        <div
          style={{
            minHeight: 30,
            borderRadius: 8,
            border: "1px solid var(--dl-border)",
            background: "var(--dl-input-bg)",
            color: "var(--dl-text)",
            padding: "6px 8px",
            fontFamily: "var(--dl-mono)",
            fontSize: 11,
            lineHeight: 1.35,
            overflowWrap: "anywhere",
          }}
        >
          {item.value}
        </div>
        <p style={{ margin: 0, color: "var(--dl-muted)", fontSize: 11, lineHeight: 1.35, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
          {item.detail}
        </p>
        <span style={{ fontSize: 10, color: categoryInk(activeMeta.accent) }}>{trUi("拖拽排序", "Drag to sort")}</span>
      </div>
    );
  };

  return (
    <div
      style={{
        width: "100vw",
        height: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "transparent",
        color: "var(--dl-text)",
        overflow: "hidden",
      }}
    >
      <div
        ref={rootRef}
        className="glass"
        style={{
          width: "calc(100vw - 20px)",
          height: "calc(100vh - 20px)",
          minWidth: 720,
          minHeight: 520,
          borderRadius: 14,
          display: "grid",
          gridTemplateRows: "54px 1fr",
          overflow: "hidden",
          background: "var(--theme-bg, rgba(13,17,30,0.92))",
          border: "1px solid var(--theme-border, rgba(255,255,255,0.12))",
        }}
      >
        <div
          onMouseDown={handleDragStart}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "0 16px",
            borderBottom: "1px solid var(--dl-border)",
            cursor: "move",
          }}
        >
          <div
            title={trUi("拖动移动窗口", "Drag to move")}
            style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, alignSelf: "stretch", minWidth: 0 }}
          >
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: 8,
                display: "grid",
                placeItems: "center",
                background: "linear-gradient(135deg, rgba(94,234,212,0.22), rgba(249,115,22,0.20))",
                border: "1px solid var(--dl-border)",
                color: "var(--dl-text)",
                fontSize: 12,
                fontWeight: 800,
              }}
            >
              <ThemedIcon kind="quickmemory" size={24} classic={<>MEM</>} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 15, fontWeight: 700, letterSpacing: 0 }}>{manifest.name}</div>
              <div style={{ fontSize: 11, color: "var(--dl-muted)", marginTop: 2 }}>
                {trUi("开发常用命令与快捷键速查", "Developer commands and shortcuts")}
              </div>
              {(loadError || saveError) && (
                <div style={{ fontSize: 11, color: "var(--dl-danger)", marginTop: 2 }}>
                  {loadError ? trUi(`加载失败：${loadError}`, `Load failed: ${loadError}`) : trUi(`保存失败：${saveError}`, `Save failed: ${saveError}`)}
                </div>
              )}
            </div>
          </div>

          <div
            onMouseDown={(event) => event.stopPropagation()}
            style={{ display: "flex", alignItems: "center", gap: 8 }}
          >
            <Input
              onMouseDown={(event) => event.stopPropagation()}
              value={query}
              type="search"
              onKeyDown={e => {
                if (e.key === "Escape" && query && !e.nativeEvent.isComposing) {
                  e.stopPropagation();
                  e.preventDefault();
                  setQuery("");
                }
              }}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={trUi("搜索命令、快捷键、标签", "Search commands or tags")}
              placeholder={trUi("搜索命令、快捷键、标签", "Search commands or tags")}
              style={{ width: 240 }}
            />
            <WindowPinButton />
            <Button
              onMouseDown={(event) => event.stopPropagation()}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={handleClose}
              title={trUi("关闭 (Esc)", "Close (Esc)")}
              aria-label={trUi(`关闭${manifest.name}`, `Close ${manifest.name}`)}
              density="compact"
              style={{ width: 28, padding: 0 }}
            >
              <CloseIcon size={16} color="currentColor" decorative />
            </Button>
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "190px 1fr", minHeight: 0 }}>
          <aside
            style={{
              borderRight: "1px solid var(--dl-border)",
              overflowY: "auto",
              padding: 8,
              display: "flex",
              flexDirection: "column",
              gap: 6,
              minHeight: 0,
              background: "var(--dl-panel)",
            }}
          >
            <Button
              onClick={openCreateCategory}
              onMouseDown={(event) => event.stopPropagation()}
              style={{ width: "100%" }}
            >
              {trUi("新增类别", "New category")}
            </Button>
            {categories.map((category) => {
              const selected = category.id === activeCategory;
              const count = memoryItems.filter((item) => item.category === category.id).length;
              return (
                <div
                  key={category.id}
                  onClick={() => setActiveCategory(category.id)}
                  onKeyDown={(event) => {
                    if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                      event.preventDefault();
                      setActiveCategory(category.id);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  style={{
                    width: "100%",
                    minHeight: 50,
                    borderRadius: 8,
                    border: selected ? `1px solid ${category.accent}` : "1px solid var(--dl-border)",
                    background: selected ? "var(--dl-control-bg)" : "var(--dl-panel)",
                    color: "var(--dl-text)",
                    cursor: "pointer",
                    padding: "7px 9px",
                    textAlign: "left",
                    display: "grid",
                    gap: 3,
                    boxShadow: selected ? `inset 3px 0 0 ${category.accent}` : "none",
                  }}
                >
                  <span style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span style={{ fontSize: 12, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{category.name}</span>
                    <span style={{ fontSize: 11, color: selected ? categoryInk(category.accent) : "var(--dl-muted)" }}>
                      {count}
                    </span>
                  </span>
                  {category.source === "custom" && (
                    <span style={{ display: "flex", gap: 4 }}>
                      <Button
                        onClick={(event) => {
                          event.stopPropagation();
                          openEditCategory(category);
                        }}
                        onMouseDown={(event) => event.stopPropagation()}
                        density="compact"
                      >
                        {trUi("编辑", "Edit")}
                      </Button>
                      <Button
                        onClick={(event) => {
                          event.stopPropagation();
                          void removeCustomCategory(category.id);
                        }}
                        onMouseDown={(event) => event.stopPropagation()}
                        density="compact" variant="danger"
                      >
                        {trUi("删除", "Delete")}
                      </Button>
                    </span>
                  )}
                  <span style={{ fontSize: 10, color: "var(--dl-muted)", lineHeight: 1.3 }}>
                    {category.subtitle}
                  </span>
                </div>
              );
            })}
          </aside>

          <main style={{ minHeight: 0, display: "grid", gridTemplateRows: "auto 1fr" }}>
            <section
              ref={cardListRef}
              style={{
                padding: "10px 14px",
                borderBottom: "1px solid var(--dl-border)",
                display: "grid",
                gridTemplateColumns: "1fr auto",
                gap: 10,
                alignItems: "center",
              }}
            >
              <div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ width: 8, height: 8, borderRadius: 999, background: activeMeta.accent }} />
                  <h1 style={{ fontSize: 16, lineHeight: 1.2, fontWeight: 750, margin: 0 }}>{activeMeta.name}</h1>
                  <span
                    style={{
                      fontSize: 11,
                      color: categoryInk(activeMeta.accent),
                      border: `1px solid ${activeMeta.accent}55`,
                      borderRadius: 999,
                      padding: "2px 8px",
                      background: `${activeMeta.accent}12`,
                    }}
                  >
                    {categoryCount} {trUi("条", " entries")}
                  </span>
                </div>
                <p style={{ margin: "4px 0 0", fontSize: 11, color: "var(--dl-muted)", lineHeight: 1.35 }}>
                  {trUi("左侧用于切换分类；中间卡片是速查内容，点击命令或快捷键即可复制。", "Choose a category on the left. Click a command or shortcut to copy it.")}
                </p>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span style={{ fontSize: 11, color: "var(--dl-muted)" }}>
                  {query ? trUi(`匹配 ${filteredItems.length} 条`, `${filteredItems.length} matches`) : trUi("拖拽卡片交换排序", "Drag cards to reorder")}
                </span>
                <Button
                  onClick={openCreateItem}
                  onMouseDown={(event) => event.stopPropagation()}
                  variant="primary"
                >
                  {trUi("新增记忆", "New entry")}
                </Button>
              </div>
            </section>

            <section
              style={{
                minHeight: 0,
                overflow: "auto",
                padding: 10,
                display: "grid",
                gridTemplateColumns: trUi("repeat(auto-fill, minmax(190px, 1fr))", "repeat(auto-fill, minmax(min(100%, 250px), 1fr))"),
                alignContent: "start",
                gap: "12px 8px",
              }}
            >
              {filteredItems.map((item) => (
                <article
                  key={item.id}
                  data-memory-card-id={item.id}
                  ref={(element) => registerCard(item.id, element)}
                  onClick={() => handleCardClick(item)}
                  onMouseDown={(event) => handleCardMouseDown(item, event)}
                  role="button"
                  tabIndex={0}
                  title={trUi("点击复制，拖动排序", "Click to copy, drag to reorder")}
                  onKeyDown={(event) => {
                    if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                      event.preventDefault();
                      handleCopy(item);
                    }
                  }}
                  style={{
                    minHeight: 154,
                    borderRadius: 8,
                    border: dropTarget === item.id ? `1px solid ${activeMeta.accent}` : "1px solid var(--dl-border)",
                    background: dropTarget === item.id ? `${activeMeta.accent}16` : "var(--dl-panel)",
                    padding: 9,
                    display: "grid",
                    gridTemplateColumns: "minmax(0, 1fr)",
                    gridTemplateRows: "auto auto minmax(30px, 1fr) auto",
                    gap: 6,
                    cursor: "grab",
                    opacity: draggingId === item.id ? 0.28 : 1,
                    userSelect: "none",
                    boxShadow: dropTarget === item.id ? `0 0 18px ${activeMeta.accent}35` : "none",
                    transition: "opacity 0.12s ease, background 0.12s ease, border-color 0.12s ease, box-shadow 0.12s ease",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
                    <span style={{ fontSize: 12, fontWeight: 700, color: "var(--dl-text)", minWidth: 0, overflowWrap: "anywhere" }}>{item.title}</span>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      {item.priority && (
                        <span
                          style={{
                            fontSize: 10,
                            color: categoryInk(activeMeta.accent),
                            border: `1px solid ${activeMeta.accent}55`,
                            background: `${activeMeta.accent}12`,
                            borderRadius: 999,
                            padding: "2px 6px",
                          }}
                        >
                          {trUi("高频", "Frequent")}
                        </span>
                      )}
                      <span
                        style={{
                          fontSize: 10,
                          color: item.kind === "command" ? "var(--dl-focus)" : "var(--dl-warning)",
                          border: "1px solid var(--dl-border)",
                          background: "var(--dl-control-bg)",
                          borderRadius: 999,
                          padding: "2px 6px",
                        }}
                      >
                        {kindLabel[item.kind]}
                      </span>
                    </div>
                  </div>

                  <div
                    style={{
                      width: "100%",
                      minHeight: 30,
                      borderRadius: 8,
                      border: "1px solid var(--dl-border)",
                      background: "var(--dl-input-bg)",
                      color: "var(--dl-text)",
                      padding: "6px 8px",
                      textAlign: "left",
                      fontFamily: "var(--dl-mono)",
                      fontSize: 11,
                      lineHeight: 1.35,
                      overflowWrap: "anywhere",
                    }}
                  >
                    {item.value}
                  </div>

                  <p style={{ margin: 0, color: "var(--dl-muted)", fontSize: 11, lineHeight: 1.35, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
                    {item.detail}
                  </p>

                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                    <div style={{ display: "flex", gap: 4, flexWrap: "wrap", overflowWrap: "anywhere" }}>
                      {item.tags.map((tag) => (
                        <span
                          key={tag}
                          style={{
                            fontSize: 10,
                            color: "var(--dl-muted)",
                            border: "1px solid var(--dl-border)",
                            borderRadius: 999,
                            padding: "1px 5px",
                          }}
                        >
                          {tag}
                        </span>
                      ))}
                    </div>
                    {item.source === "custom" && (
                      <span style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                        <Button
                          onClick={(event) => {
                            event.stopPropagation();
                            openEditItem(item);
                          }}
                          onMouseDown={(event) => event.stopPropagation()}
                          density="compact"
                        >
                          {trUi("编辑", "Edit")}
                        </Button>
                        <Button
                          onClick={(event) => {
                            event.stopPropagation();
                            void removeCustomItem(item.id);
                          }}
                          onMouseDown={(event) => event.stopPropagation()}
                          density="compact" variant="danger"
                        >
                          {trUi("删除", "Delete")}
                        </Button>
                      </span>
                    )}
                    <span style={{ fontSize: 10, color: copiedId === item.id ? categoryInk(activeMeta.accent) : "var(--dl-muted)", flexShrink: 0 }}>
                      {copiedId === item.id ? trUi("已复制", "Copied") : trUi(`复制 ${copyCounts[item.id] ?? 0} 次`, `Copied ${copyCounts[item.id] ?? 0} times`)}
                    </span>
                  </div>
                </article>
              ))}

              {filteredItems.length === 0 && (
                <div
                  style={{
                    gridColumn: "1 / -1",
                    height: 220,
                    borderRadius: 8,
                    border: "1px dashed var(--dl-border)",
                    display: "grid",
                    placeItems: "center",
                    color: "var(--dl-muted)",
                    fontSize: 13,
                  }}
                >
                  {trUi("没有匹配的记忆项", "No matching entries")}
                </div>
              )}
              {renderDragGhost()}
              {categoryDialog && (
                <Modal aria-labelledby="memory-category-title" dismiss={() => setCategoryDialog(null)} style={{ width: "min(420px, 92vw)" }}>
                  <form style={memoryFormStyle} onSubmit={(event) => { event.preventDefault(); void saveCategoryDraft(); }}>
                    <h2 id="memory-category-title" style={dialogTitleStyle}>{categoryDialog.mode === "create" ? trUi("新增类别", "New category") : trUi("编辑类别", "Edit category")}</h2>
                    <Input
                      aria-label={trUi("类别名称", "Category name")}
                      value={categoryDraft.name}
                      onChange={(event) => setCategoryDraft((draft) => ({ ...draft, name: event.target.value }))}
                      placeholder={trUi("类别名称", "Category name")}
                    />
                    <Input
                      aria-label={trUi("类别说明", "Category description")}
                      value={categoryDraft.subtitle}
                      onChange={(event) => setCategoryDraft((draft) => ({ ...draft, subtitle: event.target.value }))}
                      placeholder={trUi("说明", "Description")}
                    />
                    <Input
                      aria-label={trUi("类别颜色", "Category color")}
                      value={categoryDraft.accent}
                      onChange={(event) => setCategoryDraft((draft) => ({ ...draft, accent: event.target.value }))}
                      placeholder="#5eead4"
                    />
                    {formError && <div role="alert" style={dialogErrorStyle}>{formError}</div>}
                    <div style={dialogActionsStyle}>
                      <Button onClick={() => setCategoryDialog(null)}>{trUi("取消", "Cancel")}</Button>
                      <Button type="submit" variant="primary">{trUi("保存", "Save")}</Button>
                    </div>
                  </form>
                </Modal>
              )}
              {itemDialog && (
                <Modal aria-labelledby="memory-item-title" dismiss={() => setItemDialog(null)} style={{ width: "min(420px, 92vw)" }}>
                  <form style={memoryFormStyle} onSubmit={(event) => { event.preventDefault(); void saveItemDraft(); }}>
                    <h2 id="memory-item-title" style={dialogTitleStyle}>{itemDialog.mode === "create" ? trUi("新增记忆", "New entry") : trUi("编辑记忆", "Edit entry")}</h2>
                    <Select
                      aria-label={trUi("记忆类别", "Category")}
                      value={itemDraft.category}
                      onValueChange={value => setItemDraft((draft) => ({ ...draft, category: value }))}
                    >
                      {categories.map((category) => (
                        <option key={category.id} value={category.id}>{category.name}</option>
                      ))}
                    </Select>
                    <Input
                      aria-label={trUi("记忆标题", "Entry title")}
                      value={itemDraft.title}
                      onChange={(event) => setItemDraft((draft) => ({ ...draft, title: event.target.value }))}
                      placeholder={trUi("标题", "Title")}
                    />
                    <TextArea
                      aria-label={trUi("命令或快捷键", "Command or shortcut")}
                      value={itemDraft.value}
                      onChange={(event) => setItemDraft((draft) => ({ ...draft, value: event.target.value }))}
                      placeholder={trUi("命令或快捷键", "Command or shortcut")}
                      style={{ fontFamily: "var(--dl-mono)", minHeight: 70, resize: "vertical" }}
                    />
                    <TextArea
                      aria-label={trUi("记忆说明", "Entry description")}
                      value={itemDraft.detail}
                      onChange={(event) => setItemDraft((draft) => ({ ...draft, detail: event.target.value }))}
                      placeholder={trUi("说明", "Description")}
                      style={{ minHeight: 60, resize: "vertical" }}
                    />
                    <Select
                      aria-label={trUi("记忆类型", "Entry type")}
                      value={itemDraft.kind}
                      onValueChange={value => setItemDraft((draft) => ({ ...draft, kind: value as "command" | "shortcut" }))}
                    >
                      <option value="command">{trUi("命令", "Command")}</option>
                      <option value="shortcut">{trUi("快捷键", "Shortcut")}</option>
                    </Select>
                    <Input
                      aria-label={trUi("标签", "Tags")}
                      value={itemDraft.tagsText}
                      onChange={(event) => setItemDraft((draft) => ({ ...draft, tagsText: event.target.value }))}
                      placeholder={trUi("标签，用逗号或空格分隔", "Tags separated by commas or spaces")}
                    />
                    <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--dl-text)" }}>
                      <Input
                        type="checkbox"
                        checked={itemDraft.priority}
                        onChange={(event) => setItemDraft((draft) => ({ ...draft, priority: event.target.checked }))}
                      />
                      {trUi("置顶", "Pin")}
                    </label>
                    {formError && <div role="alert" style={dialogErrorStyle}>{formError}</div>}
                    <div style={dialogActionsStyle}>
                      <Button onClick={() => setItemDialog(null)}>{trUi("取消", "Cancel")}</Button>
                      <Button type="submit" variant="primary">{trUi("保存", "Save")}</Button>
                    </div>
                  </form>
                </Modal>
              )}
            </section>
          </main>
        </div>
      </div>
      {confirmDialog}
    </div>
  );
}
