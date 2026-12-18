import { nativeMessage } from "@/nativeMessage";
import { locale, t as trUi } from "../../i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Input, Select, TextArea } from "@/components/ui/controls";
import type { CSSProperties, ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { DeleteIcon } from "@/icons/controlIcons";
import { MacWindowControls } from "@/components/MacWindowControls";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { animateListEnter, animatePanelEnter } from "@/motion/presets";
import { useGsapContext } from "@/motion/useGsapContext";
import { useReducedMotion } from "@/motion/useReducedMotion";
import { layoutCallout } from "../screenshot/annotationText";
import {
  clearScreenshots,
  deleteScreenshot,
  loadScreenshots,
  updateScreenshot,
  loadScreenshot,
  type ScreenshotPreview,
  setPendingScreenshotEdit,
  type StoredScreenshot,
} from "../screenshotStore";
import {
  describePosition, drawCalloutBox, reportAnnotation, toneMeta, type Annotation, type MarkerTone,
} from "./reportAnnotations";

const DRAFT_KEY = "screenshotai_annotation_draft";

const panelStyle: CSSProperties = {
  border: "1px solid var(--dl-border)",
  borderRadius: 10,
  background: "var(--dl-panel)",
  boxShadow: "0 1px 0 rgba(255,255,255,0.05) inset",
};

function annotationColor(annotation: Annotation) {
  return annotation.color || toneMeta[annotation.tone].color;
}

const titleStyle: CSSProperties = {
  fontSize: 12,
  fontWeight: 700,
  color: "var(--dl-text)",
};

const mutedStyle: CSSProperties = {
  fontSize: 11,
  color: "var(--dl-muted)",
};

const toolbarStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  minHeight: 30,
};

function SectionHeader({ title, meta, action }: { title: string; meta?: string; action?: ReactNode }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, minHeight: 30 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, minWidth: 0 }}>
        <div style={titleStyle}>{title}</div>
        {meta && <div style={mutedStyle}>{meta}</div>}
      </div>
      {action && <div style={toolbarStyle}>{action}</div>}
    </div>
  );
}

function buildPrompt(appName: string, page: string, operation: string, expected: string, annotations: Annotation[]) {
  const lines = annotations
    .filter((annotation) => annotation.label.trim())
    .map((annotation) => `${annotation.id}. [${toneMeta[annotation.tone].label}] ${annotation.label.trim()} (${describePosition(annotation)})`)
    .join("\n");

  if (locale === "en") return `Analyze this UI issue using the numbered screenshot annotations.

Context
- App: ${appName || "Not provided"}
- Page: ${page || "Not provided"}
- Action: ${operation || "Not provided"}

Annotations
${lines || "None provided"}

Expected result
${expected || "Not provided"}

Identify likely causes, components, state or APIs to inspect, and a recommended fix.
If this is part of the current project, search the related code before proposing implementation steps.`;

  return `请根据截图中的编号分析这个 UI 问题。

上下文：
- 应用：${appName || "待补充"}
- 页面：${page || "待补充"}
- 当前操作：${operation || "待补充"}

截图标注：
${lines || "1. 待补充"}

期望效果：
${expected || "待补充"}

请帮我判断：
- 可能的问题原因
- 应该检查哪些组件、状态或 API
- 推荐修复方案
- 如果是在当前项目中，请先搜索相关代码，再给出实现路径`;
}

function drawNumberAnnotation(
  ctx: CanvasRenderingContext2D,
  annotation: Annotation,
  width: number,
  height: number,
) {
  if (annotation.burnedIn) return;
  drawCalloutBox(ctx, annotation, width, height);
  const x = annotation.x * width;
  const y = annotation.y * height;
  const radius = Math.max(18, Math.round(width * 0.012));
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.28)";
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 4;
  ctx.fillStyle = annotationColor(annotation);
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.strokeStyle = "rgba(255,255,255,0.92)";
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fillStyle = "#ffffff";
  ctx.font = `700 ${Math.round(radius * 0.95)}px Arial`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(annotation.id), x, y + 1);

  const text = annotation.label.trim();
  if (text) {
    const layout = layoutCallout(ctx, { x, y }, annotation.id, text, { x: 0, y: 0, w: width, h: height }, 0, radius);
    ctx.font = layout.font;
    ctx.fillStyle = "rgba(28,28,30,0.78)";
    ctx.beginPath();
    ctx.roundRect(layout.x, layout.y, layout.w, layout.h, 8);
    ctx.fill();
    ctx.fillStyle = "rgba(255,255,255,0.92)";
    ctx.textAlign = "left";
    layout.lines.forEach((line, i) => ctx.fillText(line, layout.x + layout.padX,
      layout.y + layout.padY + (i + 0.5) * layout.lineHeight, layout.w - 2 * layout.padX));
  }
  ctx.restore();
}

async function decodeImage(item: StoredScreenshot) {
  const image = new Image();
  image.src = `data:image/jpeg;base64,${item.data}`;
  await image.decode();
  return image;
}

export function ScreenshotAiApp() {
  const rootRef = useRef<HTMLDivElement>(null);
  const screenshotListRef = useRef<HTMLDivElement>(null);
  const annotationListRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const editInFlight = useRef(false);
  const [openingEditor, setOpeningEditor] = useState(false);
  const [editorError, setEditorError] = useState("");
  const [items, setItems] = useState<ScreenshotPreview[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [appName, setAppName] = useState("");
  const [page, setPage] = useState("");
  const [operation, setOperation] = useState("");
  const [expected, setExpected] = useState("");
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [zoom, setZoom] = useState(100);
  const [copied, setCopied] = useState<"none" | "prompt" | "image">("none");
  const [status, setStatus] = useState("");
  const [recognizingText, setRecognizingText] = useState(false);
  const reducedMotion = useReducedMotion();
  const { confirm: confirmAction, dialog: confirmDialog } = useConfirmDialog();

  const current = items.find(item => item.id === selectedId) ?? items[0];
  const [original, setOriginal] = useState<{ id: string; revision: number; data: string } | null>(null);
  const selected = current && original?.id === current.id && original.revision === current.revision
    ? { ...current, data: original.data } : null;
  const pendingWrites = useRef(0);
  useEffect(() => {
    if (!current) { setOriginal(null); return; }
    let active = true;
    const { id, revision } = current;
    void loadScreenshot(id).then(item => {
      if (active && item) setOriginal({ id, revision, data: item.data });
    }).catch(() => { if (active) setStatus(trUi("读取截图失败，请重新打开报告", "Reopen report to load screenshot")); });
    return () => { active = false; };
  }, [current?.id, current?.revision]);

  useGsapContext(rootRef, () => {
    if (!rootRef.current) return;
    animatePanelEnter(rootRef.current, reducedMotion);
  }, [reducedMotion]);

  useGsapContext(screenshotListRef, () => {
    if (!screenshotListRef.current) return;
    animateListEnter(Array.from(screenshotListRef.current.children), reducedMotion);
  }, [items.length, selectedId, reducedMotion]);

  useGsapContext(annotationListRef, () => {
    if (!annotationListRef.current) return;
    animateListEnter(Array.from(annotationListRef.current.children), reducedMotion);
  }, [annotations.length, reducedMotion]);

  useEffect(() => {
    let generation = 0;
    const refresh = async () => {
      const token = ++generation;
      const loaded = await loadScreenshots().catch(() => null);
      if (generation !== token || pendingWrites.current) return;
      if (!loaded) { setStatus(trUi("读取截图历史失败，请重新打开报告", "Reopen report to load history")); return; }
      setItems(loaded);
      setSelectedId((current) => current && loaded.some((item) => item.id === current) ? current : loaded[0]?.id ?? null);
    };

    refresh();
    const unlistenScreenshots = listen("screenshots-updated", refresh);
    window.addEventListener("storage", refresh);
    window.addEventListener("devlauncher-screenshots-updated", refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);

    const raw = localStorage.getItem(DRAFT_KEY);
    if (raw) {
      try {
        const draft = JSON.parse(raw);
        setAppName(draft.appName ?? "");
        setPage(draft.page ?? "");
        setOperation(draft.operation ?? "");
        setExpected(draft.expected ?? "");
        setAnnotations(Array.isArray(draft.annotations) ? draft.annotations.map(reportAnnotation) : []);
        setZoom(Number(draft.zoom ?? 100));
      } catch {}
    }

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") getCurrentWindow().hide().catch(() => {});
    };
    window.addEventListener("keydown", onKey);
    return () => {
      generation++;
      window.removeEventListener("storage", refresh);
      window.removeEventListener("devlauncher-screenshots-updated", refresh);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("keydown", onKey);
      unlistenScreenshots.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ appName, page, operation, expected, annotations, zoom }));
  }, [appName, page, operation, expected, annotations, zoom]);

  useEffect(() => {
    if (!selected?.annotations?.length) {
      setAnnotations([]);
      return;
    }
    setAnnotations(selected.annotations.map(reportAnnotation));
  }, [selected?.id, selected?.annotations]);

  useEffect(() => {
    const layer = overlayRef.current;
    const ctx = layer?.getContext("2d");
    if (!layer || !ctx) return;
    ctx.clearRect(0, 0, layer.width, layer.height);
    for (const annotation of annotations) drawNumberAnnotation(ctx, annotation, layer.width, layer.height);
  }, [selected?.id, selected?.width, selected?.height, annotations]);

  const prompt = useMemo(
    () => buildPrompt(appName, page, operation, expected, annotations),
    [appName, page, operation, expected, annotations],
  );

  function setAnnotationsAndPersist(next: Annotation[]) {
    setAnnotations(next);
    if (!selected) return;
    const nextItems = items.map((item) => (
      item.id === selected.id ? { ...item, annotations: next } : item
    ));
    setItems(nextItems);
    pendingWrites.current++;
    void updateScreenshot(selected.id, { annotations: next })
      .catch(() => setStatus(trUi("保存标注失败，请检查可用空间", "Check storage and retry")))
      .finally(() => { pendingWrites.current--; });
  }

  function updateAnnotation(id: number, patch: Partial<Annotation>) {
    setAnnotationsAndPersist(annotations.map((annotation) => annotation.id === id ? { ...annotation, ...patch } : annotation));
  }

  function updateAnnotationTone(id: number, tone: MarkerTone) {
    updateAnnotation(id, { tone, color: toneMeta[tone].color });
  }

  function deleteAnnotation(id: number) {
    setAnnotationsAndPersist(annotations.filter((annotation) => annotation.id !== id));
  }

  async function deleteItem(id: string) {
    const confirmed = await confirmAction({
      title: trUi("删除截图", "Delete screenshot"),
      message: trUi("将删除这张截图及其全部编号备注。此操作无法撤销。", "Permanently delete this screenshot and all notes?"),
      confirmLabel: trUi("删除截图", "Delete screenshot"),
    });
    if (!confirmed) return;
    await deleteScreenshot(id).catch(() => setStatus(trUi("删除截图失败，请重试", "Delete failed. Retry.")));
  }

  async function clearItems() {
    if (items.length === 0) return;
    const confirmed = await confirmAction({
      title: trUi("清空所有截图", "Clear screenshots"),
      message: trUi(`将删除当前保存的 ${items.length} 张截图及其编号备注。此操作无法撤销。`, `Permanently delete ${items.length} screenshots and their notes?`),
      confirmLabel: trUi("全部清空", "Clear all"),
    });
    if (!confirmed) return;
    await clearScreenshots().catch(() => setStatus(trUi("清空截图失败，请重试", "Clear failed. Retry.")));
  }

  async function editSelectedScreenshot() {
    if (!selected || editInFlight.current) return;
    editInFlight.current = true;
    setOpeningEditor(true);
    setEditorError("");
    try {
      const { width, height } = selected;
      // Writing the pending edit immediately replaces any capture in the other window.
      await invoke("show_screenshot_editor_window", { width, height });
      setPendingScreenshotEdit(selected);
    } catch (error) {
      const reason = error instanceof Error ? error.message : nativeMessage(error);
      setEditorError(reason || trUi("无法打开截图编辑器，请重试", "Cannot open editor. Retry."));
    } finally {
      editInFlight.current = false;
      setOpeningEditor(false);
    }
  }

  async function copyPrompt() {
    await navigator.clipboard.writeText(prompt);
    setCopied("prompt");
    window.setTimeout(() => setCopied("none"), 1400);
  }

  async function copyAnnotatedImage() {
    if (!selected) {
      setStatus(trUi("没有可标注截图", "No screenshot"));
      return;
    }
    const image = await decodeImage(selected);
    const canvas = document.createElement("canvas");
    canvas.width = selected.width;
    canvas.height = selected.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(image, 0, 0, selected.width, selected.height);

    for (const annotation of annotations) {
      drawNumberAnnotation(ctx, annotation, selected.width, selected.height);
    }

    const dataUrl = canvas.toDataURL("image/png");
    await invoke("set_clipboard_image", { data: dataUrl.split(",")[1] });
    setCopied("image");
    setStatus(trUi("已复制标注图", "Annotated image copied"));
    window.setTimeout(() => setCopied("none"), 1400);
  }

  async function recognizeSelectedScreenshotText() {
    if (!selected) {
      setStatus(trUi("没有可识别的截图", "No screenshot"));
      return;
    }

    setRecognizingText(true);
    setStatus(trUi("正在识别截图文字...", "Reading text…"));
    try {
      const text = (await invoke<string>("ocr_recognize_image", { data: selected.data })).trim();
      if (!text) {
        setStatus(trUi("未识别到文字", "No text found"));
        return;
      }

      setOperation((current) => current ? `${current}\n\nOCR:\n${text}` : `OCR:\n${text}`);
      setStatus(trUi("已识别截图文字并附加到当前操作", "Text added to current action"));
    } catch (error) {
      setStatus(nativeMessage(error));
    } finally {
      setRecognizingText(false);
    }
  }

  const scale = zoom / 100;
  const visibleAnnotations = annotations.filter((item) => !item.burnedIn);
  const selectedIndex = selected ? items.findIndex((item) => item.id === selected.id) + 1 : 0;

  return (
    <div ref={rootRef} className="glass" style={{ width: "100vw", height: "100vh", display: "flex", flexDirection: "column", overflow: "hidden", borderRadius: 14, color: "var(--dl-text)" }}>
      <div data-tauri-drag-region style={{ height: 54, display: "flex", justifyContent: "space-between", alignItems: "center", padding: "0 14px 0 16px", borderBottom: "1px solid var(--dl-border)", flexShrink: 0 }}>
        <div data-tauri-drag-region style={{ minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 750, letterSpacing: 0 }}>{trUi("截图问题报告", "Screenshot Report")}</div>
          <div style={{ ...mutedStyle, marginTop: 3 }}>{items.length} {trUi("张截图 ·", " screenshots ·")} {annotations.length} {trUi("条标注", " notes")}</div>
        </div>
        <MacWindowControls
          onClose={() => getCurrentWindow().hide().catch(() => {})}
          onMinimize={() => getCurrentWindow().minimize().catch(() => getCurrentWindow().hide().catch(() => {}))}
          closeTitle={trUi("关闭截图报告", "Close report")}
          minimizeTitle={trUi("最小化截图报告", "Minimize report")}
        />
      </div>

      <div style={{ flex: 1, minHeight: 0, display: "grid", gridTemplateColumns: "228px minmax(430px, 1fr) 360px", gridTemplateRows: "minmax(260px, 1fr) minmax(220px, 36vh)", gap: 12, padding: 12, overflow: "auto" }}>
        <section style={{ ...panelStyle, gridRow: "1 / span 2", minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
          <div style={{ padding: "10px 10px 8px", borderBottom: "1px solid var(--dl-border)" }}>
            <SectionHeader
              title={trUi("截图列表", "Screenshots")}
              meta={selected ? `${selectedIndex}/${items.length}` : undefined}
              action={<Button onClick={clearItems} disabled={items.length === 0} density="compact" variant="danger">{trUi("清空", "Clear")}</Button>}
            />
          </div>
          <div className="motion-scroll-area" style={{ flex: 1, minHeight: 0, padding: 8 }}>
            {items.length === 0 && (
              <div style={{ ...mutedStyle, lineHeight: 1.7, padding: 10 }}>{trUi("暂无截图", "No screenshots")}</div>
            )}
            <div ref={screenshotListRef} className="motion-list" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {items.map((item) => {
                const active = item.id === selected?.id;
                return (
                  <div
                    key={item.id}
                    style={{
                      padding: 6,
                      borderRadius: 8,
                      border: active ? "1px solid var(--dl-focus)" : "1px solid var(--dl-border)",
                      background: active ? "var(--dl-highlight)" : "var(--dl-panel)",
                      color: "var(--dl-text)",
                      textAlign: "left",
                      position: "relative",
                    }}
                  >
                    <Button
                      onClick={() => setSelectedId(item.id)}
                      variant="plain" aria-pressed={active}
                      style={{ display: "grid", textAlign: "left", gridTemplateColumns: "72px 1fr", gap: 8, width: "100%", cursor: "pointer", alignItems: "center" }}
                    >
                      <img loading="lazy" src={item.thumbnail} alt="" style={{ width: 72, height: 54, objectFit: "cover", borderRadius: 6, display: "block", border: "1px solid var(--dl-border)" }} />
                      <div style={{ minWidth: 0, paddingRight: 28 }}>
                        <div style={{ fontSize: 11, fontWeight: 700, color: "var(--dl-text)" }}>{item.width} x {item.height}</div>
                        <div style={{ ...mutedStyle, marginTop: 5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.title}</div>
                      </div>
                    </Button>
                    <Button
                      title={trUi("删除截图", "Delete screenshot")}
                      onClick={(event) => {
                        event.stopPropagation();
                        deleteItem(item.id);
                      }}
                      aria-label={trUi(`删除截图 ${item.title}`, `Delete ${item.title}`)}
                      variant="danger"
                      density="compact"
                      style={{ position: "absolute", right: 7, top: 21, width: 26, padding: 0 }}
                    >
                      <DeleteIcon size={16} color="currentColor" decorative />
                    </Button>
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        <section style={{ ...panelStyle, gridColumn: 2, gridRow: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
            <div style={{ padding: "10px 12px 8px", borderBottom: "1px solid var(--dl-border)" }}>
              <SectionHeader
                title={trUi("截图预览", "Screenshot preview")}
                meta={selected ? trUi(`${selected.width} x ${selected.height} · ${visibleAnnotations.length} 个编号`, `${selected.width} x ${selected.height} · ${visibleAnnotations.length} markers`) : undefined}
                action={
                  <>
                    <span style={mutedStyle}>{zoom}%</span>
                    <Input aria-label={trUi("缩放截图", "Zoom")} type="range" min={50} max={220} step={10} value={zoom} onChange={(event) => setZoom(Number(event.target.value))} style={{ width: 104 }} />
                    <Button onClick={editSelectedScreenshot} disabled={!selected || openingEditor}
                      density="compact">
                      {openingEditor ? trUi("正在打开…", "Opening…") : trUi("编辑", "Edit")}
                    </Button>
                  </>
                }
              />
              {editorError && <div role="alert" style={{ fontSize: 12, marginTop: 6, color: "var(--dl-danger)" }}>{editorError}</div>}
            </div>
            <div className="motion-scroll-area" style={{ flex: 1, minHeight: 0, background: "var(--dl-panel)" }}>
              {selected ? (
                <div style={{ position: "relative", width: selected.width * scale, height: selected.height * scale, margin: 14 }}>
                  <img src={`data:image/jpeg;base64,${selected.data}`} alt="selected screenshot" draggable={false} style={{ display: "block", width: selected.width * scale, height: selected.height * scale, userSelect: "none", borderRadius: 4 }} />
                  <canvas ref={overlayRef} width={selected.width} height={selected.height} aria-hidden="true"
                    style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }} />
                </div>
              ) : (
                <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--dl-muted)", fontSize: 12 }}>{trUi("暂无截图", "No screenshots")}</div>
              )}
            </div>
            <div style={{ minHeight: 46, padding: "8px 12px", borderTop: "1px solid var(--dl-border)", display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8, background: "var(--dl-surface)" }}>
              <Button onClick={copyAnnotatedImage} disabled={!selected} density="compact">{copied === "image" ? trUi("已组合", "Combined") : trUi("组合标注", "Combine notes")}</Button>
              <Button onClick={recognizeSelectedScreenshotText} disabled={!selected || recognizingText} density="compact">{recognizingText ? trUi("识别中", "Reading") : trUi("识别截图文字", "Extract text")}</Button>
            </div>
        </section>

        <section style={{ gridColumn: 2, gridRow: 2, display: "grid", gridTemplateColumns: "minmax(214px, 0.9fr) minmax(280px, 1.1fr)", gap: 12, minHeight: 0, overflow: "auto" }}>
          <div style={{ ...panelStyle, padding: 12, display: "flex", flexDirection: "column", gap: 9, overflow: "auto" }}>
            <SectionHeader title={trUi("问题上下文", "Context")} />
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
              <Input aria-label={trUi("应用", "App")} style={{ width: "100%" }} value={appName} onChange={(event) => setAppName(event.target.value)} placeholder={trUi("应用", "App")} />
              <Input aria-label={trUi("页面或窗口", "Page or window")} style={{ width: "100%" }} value={page} onChange={(event) => setPage(event.target.value)} placeholder={trUi("页面/窗口", "Page/window")} />
            </div>
            <TextArea aria-label={trUi("当前操作", "Current action")} style={{ minHeight: 62, resize: "vertical" }} value={operation} onChange={(event) => setOperation(event.target.value)} placeholder={trUi("当前操作", "Current action")} />
            <TextArea aria-label={trUi("期望效果", "Expected result")} style={{ minHeight: 62, resize: "vertical" }} value={expected} onChange={(event) => setExpected(event.target.value)} placeholder={trUi("期望效果", "Expected result")} />
          </div>

          <div style={{ ...panelStyle, padding: 12, display: "flex", flexDirection: "column", gap: 8, minHeight: 0, overflow: "hidden" }}>
            <SectionHeader
              title={trUi("编号备注", "Notes")}
              meta={trUi(`${annotations.length} 条`, `${annotations.length} notes`)}
              action={<Button onClick={() => setAnnotationsAndPersist([])} disabled={annotations.length === 0} density="compact" variant="danger">{trUi("清空", "Clear")}</Button>}
            />
            <div ref={annotationListRef} className="motion-list motion-scroll-area" style={{ display: "flex", flexDirection: "column", gap: 7, paddingRight: 2 }}>
              {annotations.length === 0 && <div style={{ ...mutedStyle, padding: "6px 2px" }}>{trUi("暂无编号", "No markers")}</div>}
              {annotations.map((annotation) => (
                <div key={annotation.id} style={{ display: "grid", gridTemplateColumns: "28px 78px minmax(0, 1fr) 28px", gap: 6, alignItems: "center" }}>
                  <div style={{ width: 24, height: 24, borderRadius: "50%", background: annotationColor(annotation), color: "#fff", textShadow: "0 1px 2px rgba(0,0,0,0.35)", fontSize: 12, fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center" }}>{annotation.id}</div>
                  <Select
                    value={annotation.tone}
                    onValueChange={value => updateAnnotationTone(annotation.id, value as MarkerTone)}
                    aria-label={trUi(`编号 ${annotation.id} 类型`, `Marker ${annotation.id} type`)}
                    style={{ borderColor: annotationColor(annotation) }}
                  >
                    <option value="problem">{trUi("问题", "Issue")}</option>
                    <option value="expected">{trUi("期望", "Expected")}</option>
                    <option value="focus">{trUi("关注", "Focus")}</option>
                  </Select>
                  <TextArea rows={1} aria-label={trUi(`编号 ${annotation.id} 说明`, `Marker ${annotation.id} note`)} style={{ minHeight: 32, resize: "vertical" }} value={annotation.label} onChange={(event) => updateAnnotation(annotation.id, { label: event.target.value })} placeholder={trUi("说明", "Description")} />
                  <Button onClick={() => deleteAnnotation(annotation.id)} aria-label={trUi(`删除编号 ${annotation.id}`, `Remove marker ${annotation.id}`)} variant="danger" density="compact" style={{ padding: 0 }}><DeleteIcon size={16} color="currentColor" decorative /></Button>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section style={{ ...panelStyle, gridColumn: 3, gridRow: "1 / span 2", padding: 12, minHeight: 0, display: "flex", flexDirection: "column", gap: 9, overflow: "hidden" }}>
          <SectionHeader
            title="AI Prompt"
            meta={trUi(`${prompt.length} 字符`, `${prompt.length} chars`)}
            action={<Button onClick={copyPrompt} variant="primary" density="compact">{copied === "prompt" ? trUi("已复制", "Copied") : trUi("复制 Prompt", "Copy prompt")}</Button>}
          />
          <pre className="motion-scroll-area" style={{ flex: 1, minHeight: 0, margin: 0, whiteSpace: "pre-wrap", borderRadius: 8, background: "var(--dl-input-bg)", border: "1px solid var(--dl-border)", padding: 12, fontSize: 12, lineHeight: 1.6, color: "var(--dl-text)", fontFamily: "var(--dl-mono)" }}>{prompt}</pre>
          {status && <div style={{ ...mutedStyle, color: "var(--dl-muted)" }}>{status}</div>}
        </section>
      </div>
      {confirmDialog}
    </div>
  );
}
