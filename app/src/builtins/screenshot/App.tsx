import { nativeMessage } from "@/nativeMessage";
import { t as trUi } from "../../i18n";
import { useEffect, useLayoutEffect, useEffectEvent, useRef, useState, useCallback } from "react";
import { Button, TextArea } from "@/components/ui/controls";
import type { PointerEvent as CanvasPointer } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { save as dialogSave } from "@tauri-apps/plugin-dialog";
import { Maximize, Video } from "lucide-react";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { captureShortcut, includeAnnotation, openRecorder, type Phase, type Tool } from "./captureActions";
import { layoutText, layoutCallout } from "./annotationText";
import { BADGE_R, annotationBounds, hitAnnotation, moveAnnotation, constrainDrawing, type Ann } from "./annotationEditing";
import "./screenshot.css";
import { ScreenshotToolbar } from "./ScreenshotToolbar";
import { RetryIcon } from "@/icons/controlIcons";
import { addScreenshot, restoreCalloutGeometry, storeCalloutGeometry, takePendingScreenshotEdit, updateScreenshot } from "../screenshotStore";
import {
  clampPointToRect,
  clampRectToBounds,
  clamp,
  fitImageInViewport,
  normRect,
  nudgeSelection,
  pixelDimensions,
  resizeSelection,
  placeTextInput,
} from "./geometry";
import type { Pt, Rect } from "./geometry";
import type { StoredScreenshotAnnotation } from "../screenshotStore";
import {
  cancelScreenshotWorkflowCapture,
  completeScreenshotWorkflowCapture,
  readActiveScreenshotWorkflowRequest,
  type ScreenshotWorkflowRequest,
} from "./workflowCapture";

// Types
type TextInputState = { pos: Pt; val: string; index?: number; newNote?: boolean };
type PickedColor = { hex: string; rgb: string; r: number; g: number; b: number };
type OcrLine = { id: number; text: string; rect: { x: number; y: number; width: number; height: number } };
type OcrLayout = { text: string; width: number; height: number; lines: OcrLine[] };
type OcrTextLayer = {
  layout: OcrLayout;
  selectionRect: Rect;
  selectedText?: string;
  translatedText?: string;
  translateError?: string;
  translateBusy?: boolean;
};
type TranslateResponse = {
  sourceLanguage: string;
  targetLanguage: string;
  sourceText: string;
  targetText: string;
};
// Constants
const HANDLE_R = 5;
const SEL_COLOR = "rgba(78, 186, 255, 0.9)";

const CALLOUT_GAP = 30;

// Rect helpers
function norm(r: Rect): Rect {
  return normRect(r);
}

/** 8 handle points: TL TC TR ML MR BL BC BR */
function getHandles(r: Rect): Pt[] {
  const { x, y, w, h } = norm(r);
  return [
    { x,       y       }, // 0 TL
    { x: x+w/2, y      }, // 1 TC
    { x: x+w,   y      }, // 2 TR
    { x,        y: y+h/2 }, // 3 ML
    { x: x+w,   y: y+h/2 }, // 4 MR
    { x,        y: y+h  }, // 5 BL
    { x: x+w/2, y: y+h  }, // 6 BC
    { x: x+w,   y: y+h  }, // 7 BR
  ];
}

function hitHandle(pt: Pt, r: Rect): number {
  return getHandles(r).findIndex(h => Math.hypot(pt.x - h.x, pt.y - h.y) <= 9);
}

function inRect(pt: Pt, r: Rect): boolean {
  const n = norm(r);
  return pt.x >= n.x && pt.x <= n.x + n.w && pt.y >= n.y && pt.y <= n.y + n.h;
}

function nextCalloutLabel(anns: Ann[]): number {
  return anns.reduce((max, ann) => {
    if (ann.t !== "marker" && ann.t !== "boxCallout") return max;
    return Math.max(max, ann.label);
  }, 0) + 1;
}

function calloutLabelPos(rect: Rect, bounds?: Rect | null): Pt {
  const n = norm(rect);
  const area = bounds ? norm(bounds) : { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
  const below = n.y + n.h + CALLOUT_GAP;
  const y = below + BADGE_R + 6 <= area.y + area.h ? below : n.y - CALLOUT_GAP;
  return clampPointToRect({ x: n.x + n.w / 2, y }, area, Math.min(BADGE_R + 3, area.w / 2, area.h / 2));
}

function toneFromColor(color: string): StoredScreenshotAnnotation["tone"] {
  const normalized = color.toLowerCase();
  if (normalized === "#34c759") return "expected";
  if (normalized === "#ffcc00" || normalized === "#ffd60a") return "focus";
  return "problem";
}

// Canvas drawing helpers
function drawArrow(ctx: CanvasRenderingContext2D, p1: Pt, p2: Pt) {
  const ARROW_LEN = 14;
  const angle = Math.atan2(p2.y - p1.y, p2.x - p1.x);
  ctx.beginPath();
  ctx.moveTo(p1.x, p1.y);
  ctx.lineTo(p2.x, p2.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(p2.x, p2.y);
  ctx.lineTo(p2.x - ARROW_LEN * Math.cos(angle - 0.42), p2.y - ARROW_LEN * Math.sin(angle - 0.42));
  ctx.lineTo(p2.x - ARROW_LEN * Math.cos(angle + 0.42), p2.y - ARROW_LEN * Math.sin(angle + 0.42));
  ctx.closePath();
  ctx.fill();
}

function drawCalloutBadge(ctx: CanvasRenderingContext2D, pos: Pt, label: number, color: string) {
  const text = String(label);
  const r = Math.max(BADGE_R, 9 + text.length * 4);
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.28)";
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 4;
  ctx.beginPath();
  ctx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.lineWidth = 3;
  ctx.strokeStyle = "rgba(255,255,255,0.92)";
  ctx.stroke();
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(0,0,0,0.18)";
  ctx.stroke();
  ctx.fillStyle = "#ffffff";
  ctx.font = "700 13px -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.shadowColor = "rgba(0,0,0,0.32)";
  ctx.shadowBlur = 2;
  ctx.shadowOffsetY = 1;
  ctx.fillText(text, pos.x, pos.y + 0.5);
  ctx.restore();
}

function drawCalloutNote(ctx: CanvasRenderingContext2D, pos: Pt, label: number, note: string | undefined, bounds: Rect) {
  const text = note?.trim();
  if (!text) return;
  const p = layoutCallout(ctx, pos, label, text, bounds);
  const { w, h, padX, padY, lineHeight, lines } = p;
  if (!lines.length) return;
  ctx.save();
  ctx.font = p.font;
  ctx.textBaseline = "middle";
  ctx.shadowColor = "rgba(0,0,0,0.22)";
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 4;
  ctx.fillStyle = "rgba(28,28,30,0.78)";
  ctx.beginPath();
  if ((ctx as any).roundRect) {
    (ctx as any).roundRect(p.x, p.y, w, h, 8);
  } else {
    ctx.rect(p.x, p.y, w, h);
  }
  ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(255,255,255,0.16)";
  ctx.stroke();
  ctx.fillStyle = "rgba(255,255,255,0.92)";
  lines.forEach((line, index) => {
    ctx.fillText(line, p.x + padX, p.y + padY + (index + 0.5) * lineHeight, w - 2 * padX);
  });
  ctx.restore();
}

function boxCalloutTarget(rect: Rect, labelPos: Pt): Pt {
  const n = norm(rect);
  const cx = n.x + n.w / 2;
  const cy = n.y + n.h / 2;
  const dx = labelPos.x - cx;
  const dy = labelPos.y - cy;
  if (Math.abs(dx) > Math.abs(dy)) {
    return { x: dx >= 0 ? n.x + n.w : n.x, y: cy };
  }
  return { x: cx, y: dy >= 0 ? n.y + n.h : n.y };
}

function renderAnnotationSelection(ctx: CanvasRenderingContext2D, ann: Ann, crop: Rect) {
  ctx.save();
  ctx.setLineDash([5, 4]);
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = "rgba(255,255,255,0.85)";
  ctx.shadowColor = "rgba(0,0,0,0.45)";
  ctx.shadowBlur = 3;
  if (ann.t === "marker") {
    ctx.beginPath();
    ctx.arc(ann.pos.x, ann.pos.y, BADGE_R + 7, 0, Math.PI * 2);
    ctx.stroke();
  } else {
    const n = annotationBounds(ann, crop, ctx);
    if (n.w || n.h) ctx.strokeRect(n.x - 4, n.y - 4, n.w + 8, n.h + 8);
  }
  ctx.restore();
}

function renderAnnotation(ctx: CanvasRenderingContext2D, ann: Ann, bgImg?: HTMLImageElement, bgRect?: Rect | null, bounds: Rect | null = null) {
  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  const area = bounds ?? bgRect ?? { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
  switch (ann.t) {
    case "marker": {
      drawCalloutBadge(ctx, ann.pos, ann.label, ann.color);
      drawCalloutNote(ctx, ann.pos, ann.label, ann.note, area);
      break;
    }
    case "boxCallout": {
      const { x, y, w, h } = norm(ann.rect);
      ctx.strokeStyle = ann.color;
      ctx.fillStyle = ann.color;
      ctx.lineWidth = ann.lw;
      ctx.shadowColor = "rgba(0,0,0,0.22)";
      ctx.shadowBlur = 8;
      ctx.shadowOffsetY = 3;
      if ((ctx as any).roundRect) {
        ctx.beginPath();
        (ctx as any).roundRect(x, y, w, h, 6);
        ctx.stroke();
      } else {
        ctx.strokeRect(x, y, w, h);
      }
      ctx.shadowColor = "transparent";
      ctx.globalAlpha = 0.08;
      ctx.fillRect(x, y, w, h);
      ctx.globalAlpha = 1;
      drawArrow(ctx, ann.labelPos, boxCalloutTarget(ann.rect, ann.labelPos));
      drawCalloutBadge(ctx, ann.labelPos, ann.label, ann.color);
      drawCalloutNote(ctx, ann.labelPos, ann.label, ann.note, area);
      break;
    }
    case "rect": {
      const { x, y, w, h } = norm(ann.rect);
      ctx.strokeStyle = ann.color;
      ctx.lineWidth = ann.lw;
      ctx.strokeRect(x, y, w, h);
      break;
    }
    case "ellipse": {
      const { x, y, w, h } = norm(ann.rect);
      ctx.strokeStyle = ann.color;
      ctx.lineWidth = ann.lw;
      ctx.beginPath();
      ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }
    case "arrow": {
      ctx.strokeStyle = ann.color;
      ctx.fillStyle = ann.color;
      ctx.lineWidth = ann.lw;
      drawArrow(ctx, ann.p1, ann.p2);
      break;
    }
    case "pencil": {
      if (ann.pts.length < 2) break;
      ctx.strokeStyle = ann.color;
      ctx.lineWidth = ann.lw;
      ctx.beginPath();
      ctx.moveTo(ann.pts[0].x, ann.pts[0].y);
      for (let i = 1; i < ann.pts.length; i++) ctx.lineTo(ann.pts[i].x, ann.pts[i].y);
      ctx.stroke();
      break;
    }
    case "text": {
      const layout = layoutText(ctx, ann.pos, ann.text, ann.fs, area);
      ctx.fillStyle = ann.color;
      ctx.font = layout.font;
      ctx.textBaseline = "top";
      // Subtle text shadow for readability
      ctx.shadowColor = "rgba(0,0,0,0.5)";
      ctx.shadowBlur = 3;
      layout.lines.forEach((line, index) => {
        ctx.fillText(line, layout.x, layout.y + index * layout.lineHeight, layout.w);
      });
      break;
    }
    case "mosaic": {
      if (!bgImg) break;
      const { x, y, w, h } = norm(ann.rect);
      if (w < 1 || h < 1) break;
      const BLOCK = 10;
      const sw = Math.max(1, Math.round(w / BLOCK));
      const sh = Math.max(1, Math.round(h / BLOCK));
      const offscreen = document.createElement("canvas");
      offscreen.width = sw;
      offscreen.height = sh;
      const oc = offscreen.getContext("2d", { willReadFrequently: true })!;
      const source = displayRectToImageRect({ x, y, w, h }, bgImg, bgRect ?? null);
      oc.drawImage(bgImg, source.x, source.y, source.w, source.h, 0, 0, sw, sh);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(offscreen, 0, 0, sw, sh, x, y, w, h);
      ctx.imageSmoothingEnabled = true;
      break;
    }
  }
  ctx.restore();
}

function imageDisplayScale(bgImg: HTMLImageElement, bgRect: Rect | null): { x: number; y: number } {
  if (!bgRect) return { x: 1, y: 1 };
  return {
    x: bgImg.width / Math.max(1, bgRect.w),
    y: bgImg.height / Math.max(1, bgRect.h),
  };
}

function displayRectToImageRect(rect: Rect, bgImg: HTMLImageElement, bgRect: Rect | null): Rect {
  const n = norm(rect);
  if (!bgRect) return n;
  const scale = imageDisplayScale(bgImg, bgRect);
  return {
    x: (n.x - bgRect.x) * scale.x,
    y: (n.y - bgRect.y) * scale.y,
    w: n.w * scale.x,
    h: n.h * scale.y,
  };
}

function displayPointToImagePoint(point: Pt, bgImg: HTMLImageElement, bgRect: Rect | null): Pt {
  if (!bgRect) return point;
  const scale = imageDisplayScale(bgImg, bgRect);
  return {
    x: (point.x - bgRect.x) * scale.x,
    y: (point.y - bgRect.y) * scale.y,
  };
}

function componentToHex(value: number): string {
  return Math.round(value).toString(16).padStart(2, "0").toUpperCase();
}

function rgbaToPickedColor(r: number, g: number, b: number): PickedColor {
  return {
    r,
    g,
    b,
    hex: `#${componentToHex(r)}${componentToHex(g)}${componentToHex(b)}`,
    rgb: `rgb(${r}, ${g}, ${b})`,
  };
}

function samplePickedColor(
  sampler: HTMLCanvasElement,
  bgImg: HTMLImageElement | null,
  bgRect: Rect | null,
  point: Pt | null,
): PickedColor | null {
  if (!sampler || !bgImg || !point) return null;
  if (bgRect && !inRect(point, bgRect)) return null;
  const imagePoint = displayPointToImagePoint(point, bgImg, bgRect);
  const sx = Math.max(0, Math.min(bgImg.width - 1, Math.floor(imagePoint.x)));
  const sy = Math.max(0, Math.min(bgImg.height - 1, Math.floor(imagePoint.y)));
  if (sampler.width !== 1 || sampler.height !== 1) sampler.width = sampler.height = 1;
  const ctx = sampler.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.clearRect(0, 0, 1, 1);
  ctx.drawImage(bgImg, sx, sy, 1, 1, 0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return rgbaToPickedColor(r, g, b);
}

function drawCursorGuide(ctx: CanvasRenderingContext2D, pos: Pt, selection: Rect | null, width: number, height: number, pickedColor: PickedColor | null, scale: Pt, image: HTMLImageElement, bounds: Rect | null) {
  ctx.save();
  ctx.setLineDash([5, 5]);
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(255,255,255,0.72)";
  ctx.shadowColor = "rgba(0,0,0,0.68)";
  ctx.shadowBlur = 2;
  ctx.beginPath();
  ctx.moveTo(0, pos.y + 0.5);
  ctx.lineTo(width, pos.y + 0.5);
  ctx.moveTo(pos.x + 0.5, 0);
  ctx.lineTo(pos.x + 0.5, height);
  ctx.stroke();
  ctx.setLineDash([]);

  // Sample the frozen image directly so the dimming layer and handles never affect the loupe.
  const point = displayPointToImagePoint(pos, image, bounds);
  const sx = clamp(Math.floor(point.x), 0, image.width - 1);
  const sy = clamp(Math.floor(point.y), 0, image.height - 1);
  const label = selection ? pixelDimensions(selection, scale) : sx + ", " + sy;
  ctx.font = "600 12px -apple-system, monospace";
  const w = Math.max(134, ctx.measureText(label).width + 16);
  const h = 116;
  const x = clamp(pos.x + w + 24 > width ? pos.x - w - 16 : pos.x + 16, 8, width - w - 8);
  const y = clamp(pos.y + h + 24 > height ? pos.y - h - 16 : pos.y + 16, 8, height - h - 8);
  ctx.fillStyle = "#191d24";
  ctx.shadowBlur = 8;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 9);
  ctx.fill();
  ctx.shadowBlur = 0;
  const cx = x + w / 2, cy = y + 37;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(image, sx - 8, sy - 4, 17, 9, cx - 59.5, cy - 31.5, 119, 63);
  ctx.strokeStyle = "#111";
  ctx.strokeRect(cx - 4.5, cy - 4.5, 9, 9);
  ctx.strokeStyle = "#fff";
  ctx.strokeRect(cx - 3.5, cy - 3.5, 7, 7);
  ctx.fillStyle = "#fff";
  ctx.textBaseline = "middle";
  ctx.fillText(label, x + 9, y + 82);
  if (pickedColor) {
    ctx.fillStyle = pickedColor.hex;
    ctx.fillRect(x + 9, y + 95, 11, 11);
    ctx.strokeRect(x + 9, y + 95, 11, 11);
    ctx.fillStyle = "#fff";
    ctx.fillText(pickedColor.hex, x + 27, y + 101);
    ctx.fillStyle = "#bac5ce";
    ctx.fillText("C", x + w - 18, y + 101);
  }
  ctx.restore();
}

function renderFrame(
  canvas: HTMLCanvasElement,
  bgImg: HTMLImageElement | null,
  phase: Phase,
  sel: Rect | null,
  anns: Ann[],
  curAnn: Ann | null,
  selectedAnnIndex: number | null = null,
  bgRect: Rect | null = null,
  editMode = false,
  cursor: Pt | null = null,
  pickedColor: PickedColor | null = null,
) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const dpr = window.devicePixelRatio || 1;
  const scale = bgImg ? imageDisplayScale(bgImg, bgRect) : { x: 1, y: 1 };
  const W = canvas.width / dpr;
  const H = canvas.height / dpr;

  ctx.clearRect(0, 0, W, H);

  if (bgImg) {
    if (bgRect) {
      ctx.drawImage(bgImg, bgRect.x, bgRect.y, bgRect.w, bgRect.h);
    } else {
      ctx.drawImage(bgImg, 0, 0, W, H);
    }
  }

  if (phase === "selecting" || phase === "annotating") {
    if (!editMode) {
      // Dark overlay
      ctx.fillStyle = "rgba(0, 0, 0, 0.36)";
      ctx.fillRect(0, 0, W, H);
    }

    if (sel) {
      const n = norm(sel);

      // Reveal selected area from background
      if (bgImg) {
        if (bgRect) {
          const source = displayRectToImageRect(n, bgImg, bgRect);
          ctx.drawImage(
            bgImg,
            source.x,
            source.y,
            source.w,
            source.h,
            n.x,
            n.y,
            n.w,
            n.h,
          );
        } else {
          ctx.drawImage(bgImg, n.x, n.y, n.w, n.h, n.x, n.y, n.w, n.h);
        }
      }

      // Match the exported crop, including annotations that cross its edges.
      ctx.save();
      ctx.beginPath();
      ctx.rect(n.x, n.y, n.w, n.h);
      ctx.clip();
      for (const ann of anns) renderAnnotation(ctx, ann, bgImg ?? undefined, bgRect, n);
      if (curAnn) renderAnnotation(ctx, curAnn, bgImg ?? undefined, bgRect, n);
      if (selectedAnnIndex !== null && anns[selectedAnnIndex]) renderAnnotationSelection(ctx, anns[selectedAnnIndex], n);
      ctx.restore();

      if (!editMode) {
        // Selection border - two-tone for visibility on any bg
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgba(0,0,0,0.4)";
        ctx.strokeRect(n.x - 1, n.y - 1, n.w + 2, n.h + 2);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = SEL_COLOR;
        ctx.strokeRect(n.x, n.y, n.w, n.h);

        // Corner handles
        for (const h of getHandles(n)) {
          ctx.beginPath();
          ctx.arc(h.x, h.y, HANDLE_R, 0, Math.PI * 2);
          ctx.fillStyle = "white";
          ctx.fill();
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = SEL_COLOR;
          ctx.stroke();
        }

        if (phase === "annotating") {
          const label = pixelDimensions(n, scale);
          ctx.font = "600 12px -apple-system, monospace";
          const width = ctx.measureText(label).width + 16;
          const x = clamp(n.x, 8, W - width - 8);
          const y = n.y > 34 ? n.y - 31 : 8;
          ctx.fillStyle = "rgba(19, 25, 32, .9)";
          ctx.beginPath();
          ctx.roundRect(x, y, width, 22, 6);
          ctx.fill();
          ctx.fillStyle = "#fff";
          ctx.textBaseline = "middle";
          ctx.fillText(label, x + 8, y + 11);
        }
      }
    }
  }

  if (!editMode && cursor && bgImg && phase === "selecting") {
    drawCursorGuide(ctx, cursor, sel, W, H, pickedColor, scale, bgImg, bgRect);
  }
}

async function encodeImage(out: HTMLCanvasElement, type: "image/png" | "image/jpeg" = "image/png") {
  const blob = await new Promise<Blob | null>(resolve => out.toBlob(resolve, type, 0.92));
  if (!blob) throw new Error(trUi("无法生成图片", "Cannot create image"));
  // Let the browser encode large Retina images without expanding every byte into a JS array.
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// Main component
export function ScreenshotApp() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const colorSamplerRef = useRef<HTMLCanvasElement | null>(null);
  const bgImgRef  = useRef<HTMLImageElement | null>(null);
  const bgRectRef = useRef<Rect | null>(null);
  const editingScreenshotIdRef = useRef<string | null>(null);
  const workflowRequestRef = useRef<ScreenshotWorkflowRequest | null>(null);
  const resolvingRequest = useRef(false);
  const captureVersion = useRef(0);
  const ocrVersion = useRef(0);
  const previousSelection = useRef<Rect | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const pendingAction = useRef(false);
  const [busy, setBusy] = useState(false);

  // React state (drives JSX)
  const [phase,       setPhaseState]  = useState<Phase>("init");
  const [selection,   setSelState]    = useState<Rect | null>(null);
  const [activeTool,  setToolState]   = useState<Tool | null>(null);
  const [activeColor, setColorState]  = useState("#ff3b30");
  const [textInput,   setTextInput]   = useState<TextInputState | null>(null);
  const [toast,       setToast]       = useState<string | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [selectedAnnIndex, setSelectedAnnIndexState] = useState<number | null>(null);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [ocrTextLayer, setOcrTextLayer] = useState<OcrTextLayer | null>(null);
  const [, setAnnEditVersion] = useState(0);
  const [lineWidth, setLineWidth] = useState(2);
  const draftRef = useRef<TextInputState | null>(null);
  const setDraft = (draft: TextInputState | null) => {
    draftRef.current = draft;
    setTextInput(draft);
  };

  // Refs (fast access in canvas callbacks without stale closures)
  const phaseRef  = useRef<Phase>("init");
  const selRef    = useRef<Rect | null>(null);
  const annsRef   = useRef<Ann[]>([]);
  const undoRef   = useRef<Ann[][]>([]);
  const redoRef = useRef<Ann[][]>([]);
  const canvasContext = () => canvasRef.current?.getContext("2d") ?? null;
  const remember = (before = annsRef.current) => {
    undoRef.current.push(before);
    if (undoRef.current.length > 100) undoRef.current.shift();
    redoRef.current = [];
    clearOcr();
    setAnnEditVersion(v => v + 1);
  };
  const toolRef   = useRef<Tool | null>(null);
  const colorRef  = useRef("#ff3b30");
  const lwRef     = useRef(2);
  const curAnnRef = useRef<Ann | null>(null);
  const cursorPosRef = useRef<Pt | null>(null);
  const frameRef = useRef<number | null>(null);
  const selectedAnnIndexRef = useRef<number | null>(null);
  const ocrSelectableLayerRef = useRef<HTMLDivElement | null>(null);
  const dragRef   = useRef<{
    mode: "sel-new" | "sel-move" | "sel-resize" | "ann" | "ann-move";
    startMouse: Pt;
    initSel?: Rect;
    initAnns?: Ann[];
    annIndex?: number;
    handleIdx?: number;
  } | null>(null);

  // Synced setters
  const setPhase = (p: Phase)           => { phaseRef.current = p;  setPhaseState(p); };
  const setSel   = (r: Rect | null)     => { selRef.current = r;    setSelState(r); };
  const showToast = (msg: string) => {
    window.clearTimeout(toastTimer.current);
    setToast(msg);
    toastTimer.current = window.setTimeout(() => setToast(null), 2300);
  };
  const runAction = async (action: () => Promise<unknown>) => {
    if (pendingAction.current) return;
    pendingAction.current = true;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      showToast(trUi(`操作失败，选区已保留 · ${nativeMessage(error)}`, `Failed, selection kept · ${nativeMessage(error)}`));
    } finally {
      pendingAction.current = false;
      setBusy(false);
    }
  };
  const clearOcr = useCallback(() => {
    ++ocrVersion.current;
    setOcrTextLayer(null);
    setOcrBusy(false);
  }, []);
  const sampleAt = useCallback((pos: Pt | null) => {
    if (!colorSamplerRef.current) colorSamplerRef.current = document.createElement("canvas");
    return samplePickedColor(colorSamplerRef.current, bgImgRef.current, bgRectRef.current, pos);
  }, []);
  const setCursor = (pos: Pt | null) => {
    cursorPosRef.current = pos;
    if (!dragRef.current) updateCursor();
  };
  const setTool  = (t: Tool | null)     => {
    toolRef.current = t;
    setToolState(t);
    setSelectedAnnIndex(null);
  };
  const setSelectedAnnIndex = (idx: number | null) => { selectedAnnIndexRef.current = idx; setSelectedAnnIndexState(idx); };
  const patchSelected = (patch: (ann: Ann) => Ann) => {
    const idx = selectedAnnIndexRef.current;
    if (idx === null || !annsRef.current[idx]) return;
    const updated = patch(annsRef.current[idx]);
    if (updated === annsRef.current[idx]) return;
    remember();
    annsRef.current = annsRef.current.map((ann, i) => i === idx ? updated : ann);
    doRender();
  };
  const setColor = (c: string) => {
    colorRef.current = c;
    setColorState(c);
    patchSelected(a => "color" in a && a.color !== c ? { ...a, color: c } : a);
  };
  const changeWidth = (width: number) => {
    lwRef.current = width;
    setLineWidth(width);
    patchSelected(a => "lw" in a && a.lw !== width ? { ...a, lw: width } : a);
  };
  const deleteSelected = () => {
    const idx = selectedAnnIndexRef.current;
    if (idx === null || !annsRef.current[idx]) return;
    remember();
    annsRef.current = annsRef.current.filter((_, i) => i !== idx);
    setSelectedAnnIndex(null);
    doRender();
  };
  const editAnnotation = (index: number, newNote = false) => {
    const a = annsRef.current[index];
    if (!a || (a.t !== "text" && a.t !== "marker" && a.t !== "boxCallout")) return;
    setSelectedAnnIndex(index);
    setDraft({ index, newNote, pos: a.t === "boxCallout" ? a.labelPos : a.pos,
      val: a.t === "text" ? a.text : a.note ?? "" });
  };

  // Canvas render
  const doRender = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    renderFrame(
      canvas,
      bgImgRef.current,
      phaseRef.current,
      selRef.current,
      annsRef.current,
      curAnnRef.current,
      selectedAnnIndexRef.current,
      bgRectRef.current,
      Boolean(editingScreenshotIdRef.current),
      cursorPosRef.current,
      phaseRef.current === "selecting" ? sampleAt(cursorPosRef.current) : null,
    );
  }, [sampleAt]);

  // Keep all pencil samples but repaint a large, scaled desktop at most once per frame on move.
  const scheduleRender = () => {
    if (frameRef.current !== null) return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      doRender();
    });
  };

  // Resize canvas to current window dimensions and restore DPR scale
  const resizeCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const W = window.innerWidth;
    const H = window.innerHeight;
    canvas.width  = W * dpr;
    canvas.height = H * dpr;
    canvas.style.width  = W + "px";
    canvas.style.height = H + "px";
    // Setting canvas.width resets the context - must re-apply scale
    const ctx = canvas.getContext("2d");
    if (ctx) ctx.scale(dpr, dpr);
  }, []);

  const syncCaptureViewport = useCallback(() => {
    resizeCanvas();
    if (
      bgImgRef.current &&
      !editingScreenshotIdRef.current &&
      phaseRef.current === "selecting"
    ) {
      bgRectRef.current = {
        x: 0,
        y: 0,
        w: window.innerWidth,
        h: window.innerHeight,
      };
    }
    doRender();
  }, [doRender, resizeCanvas]);

  const toEditorAnnotations = (annotations: StoredScreenshotAnnotation[] | undefined, bounds: Rect): Ann[] => {
    if (!annotations?.length) return [];
    return annotations.map((annotation) => {
      const color = annotation.color ?? "#ff3b30";
      const label = annotation.id;
      const note = annotation.label;
      const box = restoreCalloutGeometry(annotation, bounds);
      if (box) return { t: "boxCallout", ...box, label, color, note };
      // Older reports only saved the badge position.
      const pos = { x: bounds.x + annotation.x * bounds.w, y: bounds.y + annotation.y * bounds.h };
      return { t: "marker", pos, label, color, note };
    });
  };

  // Load a base64 PNG as the background and enter selecting phase
  const loadScreenshotData = useCallback((
    data: string,
    options?: {
      fullImageSelection?: boolean;
      editId?: string;
      width?: number;
      height?: number;
      annotations?: StoredScreenshotAnnotation[];
    },
  ) => {
    // Reset all editing state before loading new screenshot
    const version = ++captureVersion.current;
    previousSelection.current = null;
    clearOcr();
    setToast(null);
    cursorPosRef.current = null;
    editingScreenshotIdRef.current = options?.editId ?? null;
    selRef.current      = null;
    annsRef.current     = [];
    curAnnRef.current   = null;
    undoRef.current     = [];
    redoRef.current     = [];
    dragRef.current     = null;
    selectedAnnIndexRef.current = null;
    bgImgRef.current    = null;
    bgRectRef.current   = null;
    setSelState(null);
    setSelectedAnnIndexState(null);
    setDraft(null);
    setCaptureError(null);
    setToolState(null);
    toolRef.current = null;
    phaseRef.current = "init";
    setPhaseState("init");

    resizeCanvas();

    const img = new Image();
    img.onerror = () => {
      if (version === captureVersion.current) setCaptureError(trUi("图片加载失败，请重试", "Image failed to load"));
    };
    img.onload = () => {
      if (version !== captureVersion.current || !canvasRef.current) return;
      bgImgRef.current = img;
      if (options?.fullImageSelection) {
        const w = options.width ?? img.width;
        const h = options.height ?? img.height;
        const fitted = fitImageInViewport(
          { w, h },
          { w: window.innerWidth, h: window.innerHeight },
          { margin: 24, toolbarReserve: 96 },
        );
        bgRectRef.current = fitted;
        selRef.current = fitted;
        annsRef.current = toEditorAnnotations(options.annotations, fitted);
        setSelState(selRef.current);
        phaseRef.current = "annotating";
        setPhaseState("annotating");
      } else {
        bgRectRef.current = { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
        phaseRef.current = "selecting";
        setPhaseState("selecting");
      }
      doRender();
    };
    img.src = (data.startsWith("/9j/") ? "data:image/jpeg;base64," : "data:image/png;base64,") + data;
  }, [resizeCanvas, clearOcr, doRender]);

  const loadPendingEdit = useCallback(async () => {
    const version = captureVersion.current;
    const pending = await takePendingScreenshotEdit().catch(() => {
      showToast(trUi("读取截图失败，请重新编辑", "Cannot read screenshot. Reopen editor."));
      return null;
    });
    if (version !== captureVersion.current) return;
    if (!pending) return;
    if (workflowRequestRef.current || resolvingRequest.current) return;
    loadScreenshotData(pending.data, {
      fullImageSelection: true,
      editId: pending.id,
      width: pending.width,
      height: pending.height,
      annotations: pending.annotations,
    });
  }, [loadScreenshotData]);

  const selectFullScreenshot = useCallback(() => {
    const bgRect = bgRectRef.current;
    if (!bgRect) {
      showToast(trUi("截图还没准备好", "Screenshot not ready"));
      return;
    }
    clearOcr();
    previousSelection.current = null;
    setDraft(null);
    dragRef.current = null;
    curAnnRef.current = null;
    setSelectedAnnIndex(null);
    setTool(null);
    setSel(norm(bgRect));
    setPhase("annotating");
    setToast(null);
    doRender();
  }, [doRender, clearOcr]);

  const reselect = () => {
    if (editingScreenshotIdRef.current || !selRef.current) return;
    previousSelection.current = selRef.current;
    clearOcr();
    setTool(null);
    setSelectedAnnIndex(null);
    setSel(null);
    setPhase("selecting");
    doRender();
  };

  const copyPickedColor = useCallback(async () => {
    const sel = selRef.current;
    const picked = sampleAt(cursorPosRef.current ?? (sel ? { x: sel.x + sel.w / 2, y: sel.y + sel.h / 2 } : null));
    if (!picked) {
      showToast(trUi("当前没有可复制颜色", "No color to copy"));
      return;
    }
    try {
      await invoke("set_clipboard_text", { text: picked.hex });
      showToast(trUi(`已复制颜色 ${picked.hex}`, `Copied ${picked.hex}`));
    } catch (err) {
      console.error("copy picked color failed", err);
      showToast(trUi("复制颜色失败", "Cannot copy color"));
    }
  }, [sampleAt]);

  const handleRetryCapture = async () => {
    if (previousSelection.current) return;
    const version = ++captureVersion.current;
    const request = workflowRequestRef.current;
    const overlay = getCurrentWindow();
    setCaptureError(null);
    setPhase("init");
    setSel(null);
    bgImgRef.current = null;
    bgRectRef.current = null;
    doRender();
    try {
      await overlay.hide();
      // Allow the compositor to remove the overlay before capturing the screen under the pointer.
      await new Promise(resolve => window.setTimeout(resolve, 80));
      if (version !== captureVersion.current) return;
      if (request || resolvingRequest.current) {
        const active = await readActiveScreenshotWorkflowRequest(invoke);
        if (version !== captureVersion.current || (request && active?.requestId !== request.requestId)) return;
        workflowRequestRef.current = active;
        resolvingRequest.current = false;
      }
      await invoke("show_screenshot_window");
    } catch (error) {
      if (version !== captureVersion.current) return;
      setCaptureError(nativeMessage(error));
      await overlay.show();
      await overlay.setFocus();
    }
  };

  const switchToRecorder = async () => {
    if (workflowRequestRef.current || editingScreenshotIdRef.current || previousSelection.current) return;
    try {
      await openRecorder(getCurrentWindow(), invoke);
      resetCapture();
    } catch (error) {
      showToast(trUi(`打开录屏失败 · ${nativeMessage(error)}`, `Cannot open recorder · ${nativeMessage(error)}`));
    }
  };

  const onKey = useEffectEvent((e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.matches?.("input, textarea, select") || target?.isContentEditable || pendingAction.current) return;
    if (target?.closest?.("button") && (e.key === "Enter" || e.key === " ")) return;
    if (dragRef.current && e.key !== "Escape") return;
    const action = captureShortcut(e, phaseRef.current, Boolean(ocrTextLayer), Boolean(editingScreenshotIdRef.current), selectedAnnIndexRef.current !== null);
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    switch (action) {
      case "cancel": return handleEscape();
      case "copy": return void runAction(handleCopy);
      case "save": return void runAction(handleSave);
      case "stage": return void runAction(handleStage);
      case "confirm": return void runAction(handleConfirm);
      case "color": return void copyPickedColor();
      case "undo": return handleUndo();
      case "redo": return handleUndo(true);
      case "delete": return deleteSelected();
      case "edit": {
        const idx = selectedAnnIndexRef.current;
        if (idx !== null) editAnnotation(idx);
        return;
      }
      case "fullscreen": return selectFullScreenshot();
      case "recapture": return void runAction(handleRetryCapture);
      case "reselect": return reselect();
    }
    if ("tool" in action) {
      setTool(toolRef.current === action.tool ? null : action.tool);
      doRender();
    } else if (selRef.current && bgRectRef.current && bgImgRef.current) {
      const scale = imageDisplayScale(bgImgRef.current, bgRectRef.current);
      clearOcr();
      if (selectedAnnIndexRef.current !== null) {
        const crop = selRef.current;
        patchSelected(a => moveAnnotation(a, { x: action.nudge.x / scale.x, y: action.nudge.y / scale.y }, crop, canvasContext()));
      } else {
        setSel(nudgeSelection(selRef.current, bgRectRef.current, action.nudge, scale));
      }
      doRender();
    }
  });

  const onCaptureFrame = useEffectEvent(async (payload: string, failed: boolean) => {
    resetCapture();
    const version = captureVersion.current;
    resolvingRequest.current = true;
    try {
      // Failed frames belong to the same workflow as the retry or cancellation.
      const request = await readActiveScreenshotWorkflowRequest(invoke);
      if (version !== captureVersion.current) return;
      workflowRequestRef.current = request;
      resolvingRequest.current = false;
      if (failed) {
        setCaptureError(payload || trUi("截图失败", "Capture failed"));
        return;
      }
      // Wait for the native full-screen resize to reach WebKit.
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
        if (version === captureVersion.current) loadScreenshotData(payload);
      }));
    } catch (error) {
      if (version === captureVersion.current) setCaptureError(trUi(`读取截图请求失败 · ${nativeMessage(error)}`, `Cannot read request · ${nativeMessage(error)}`));
    }
  });

  const onWorkflowEnded = useEffectEvent((requestId: string) => {
    const active = workflowRequestRef.current;
    if ((!active && phaseRef.current === "init") || active?.requestId === requestId) resetCapture();
  });

  useEffect(() => {
    resizeCanvas();
    loadPendingEdit();
    window.addEventListener("resize", syncCaptureViewport);
    window.addEventListener("keydown", onKey, true);

    let disposed = false;
    const takeFrame = async () => {
      const version = captureVersion.current;
      try {
        const frame = await invoke<{ payload: string; failed: boolean } | null>("get_pending_screenshot");
        if (frame && !disposed && version === captureVersion.current) {
          await onCaptureFrame(frame.payload, frame.failed);
        }
      } catch (error) {
        if (!disposed && version === captureVersion.current && phaseRef.current === "init") {
          setCaptureError(trUi(`读取截图失败 · ${nativeMessage(error)}`, `Cannot read screenshot · ${nativeMessage(error)}`));
        }
      }
    };
    const subscriptions = [
      listen<string | null>("screenshot-ready", ({ payload }) => payload ? onCaptureFrame(payload, false) : takeFrame()),
      listen<string | null>("screenshot-error", ({ payload }) => payload ? onCaptureFrame(payload, true) : takeFrame()),
      listen<string>("screenshot-workflow-ended", ({ payload }) => onWorkflowEnded(payload)),
    ];
    // Subscribe before checking for a frame that arrived while WebKit loaded.
    // The native side hands each frame out only once, including after refocus.
    window.addEventListener("focus", takeFrame);
    void Promise.allSettled(subscriptions).then(() => { if (!disposed) void takeFrame(); });
    window.addEventListener("storage", loadPendingEdit);
    window.addEventListener("devlauncher-pending-screenshot-edit", loadPendingEdit);

    return () => {
      disposed = true;
      window.removeEventListener("focus", takeFrame);
      window.clearTimeout(toastTimer.current);
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", syncCaptureViewport);
      window.removeEventListener("storage", loadPendingEdit);
      window.removeEventListener("devlauncher-pending-screenshot-edit", loadPendingEdit);
      for (const subscription of subscriptions) void subscription.then(unlisten => unlisten(), () => {});
    };
  }, [resizeCanvas, syncCaptureViewport, loadPendingEdit]);

  // Mouse position helper
  const getPos = (e: CanvasPointer<HTMLCanvasElement>): Pt => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  // Mouse Down
  const onMouseDown = (e: CanvasPointer<HTMLCanvasElement>) => {
    if (e.button !== 0 || !e.isPrimary || textInput || pendingAction.current || phaseRef.current === "init") return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    if (ocrTextLayer || ocrBusy) clearOcr();
    const rawPos = getPos(e);
    const pos = bgRectRef.current ? clampPointToRect(rawPos, bgRectRef.current) : rawPos;
    setCursor(pos);
    const ph   = phaseRef.current;
    const sel  = selRef.current;
    const tool = toolRef.current;

    setToast(null);
    if (ph === "annotating" && sel && !editingScreenshotIdRef.current) {
      const hi = hitHandle(pos, sel);
      if (hi >= 0) {
        setSelectedAnnIndex(null);
        dragRef.current = { mode: "sel-resize", startMouse: pos, initSel: norm(sel), handleIdx: hi };
        return;
      }
    }

    if (ph === "selecting") {
      dragRef.current = { mode: "sel-new", startMouse: pos };
      setSel({ x: pos.x, y: pos.y, w: 0, h: 0 });

    } else if (ph === "annotating") {
      if (!sel || !inRect(rawPos, sel)) return;
      if (!tool || tool === "move") {
        const annIdx = hitAnnotation(pos, annsRef.current, sel, canvasContext(), tool === "move");
        if (annIdx >= 0) {
          setSelectedAnnIndex(annIdx);
          dragRef.current = { mode: "ann-move", startMouse: pos, initAnns: annsRef.current, annIndex: annIdx };
          doRender();
          return;
        }
        setSelectedAnnIndex(null);
        doRender();
        if (editingScreenshotIdRef.current || tool === "move") return;
        if (sel && inRect(pos, sel)) {
          dragRef.current = { mode: "sel-move", startMouse: pos, initSel: norm(sel) };
        }
        return;
      }

      if (tool === "text") {
        setSelectedAnnIndex(null);
        const index = hitAnnotation(pos, annsRef.current, sel, canvasContext());
        if (index >= 0 && annsRef.current[index].t === "text") editAnnotation(index);
        else setDraft({ pos, val: "" });
        return;
      }
      if (tool === "marker") {
        setSelectedAnnIndex(null);
        remember();
        const label = nextCalloutLabel(annsRef.current);
        const annIndex = annsRef.current.length;
        annsRef.current = [
          ...annsRef.current,
          { t: "marker", pos: clampPointToRect(pos, sel, Math.min(BADGE_R + 2, sel.w / 2, sel.h / 2)), label, color: colorRef.current },
        ];
        editAnnotation(annIndex, true);
        doRender();
        return;
      }

      const color = colorRef.current;
      const lw    = lwRef.current;
      let initAnn: Ann | undefined;
      if (tool === "boxCallout") {
        const rect = { x: pos.x, y: pos.y, w: 0, h: 0 };
        initAnn = { t: "boxCallout", rect, label: nextCalloutLabel(annsRef.current), labelPos: calloutLabelPos(rect, selRef.current), color, lw };
      }
      if (tool === "rect")    initAnn = { t: "rect",    rect: { x: pos.x, y: pos.y, w: 0, h: 0 }, color, lw };
      if (tool === "ellipse") initAnn = { t: "ellipse", rect: { x: pos.x, y: pos.y, w: 0, h: 0 }, color, lw };
      if (tool === "arrow")   initAnn = { t: "arrow",   p1: pos, p2: pos, color, lw };
      if (tool === "pencil")  initAnn = { t: "pencil",  pts: [pos], color, lw };
      if (tool === "mosaic")  initAnn = { t: "mosaic",  rect: { x: pos.x, y: pos.y, w: 0, h: 0 } };

      if (initAnn) {
        setSelectedAnnIndex(null);
        curAnnRef.current = initAnn;
        dragRef.current = { mode: "ann", startMouse: pos };
      }
    }
  };

  // Mouse Move
  const onMouseMove = (e: CanvasPointer<HTMLCanvasElement>) => {
    if (!e.isPrimary) return;
    const dr = dragRef.current;
    const pointer = getPos(e);
    let pos = dr?.mode === "ann" && selRef.current ? clampPointToRect(pointer, selRef.current) : pointer;
    if (dr?.mode === "ann" && curAnnRef.current && selRef.current && e.shiftKey) {
      pos = constrainDrawing(curAnnRef.current.t, dr.startMouse, pos, selRef.current);
    }
    setCursor(pos);
    if (!dr) {
      if (phaseRef.current === "selecting") scheduleRender();
      return;
    }

    const bounds = bgRectRef.current ?? { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
    if (dr.mode === "sel-new") {
      const boundedPos = clampPointToRect(pos, bounds);
      selRef.current = clampRectToBounds(
        { x: dr.startMouse.x, y: dr.startMouse.y, w: boundedPos.x - dr.startMouse.x, h: boundedPos.y - dr.startMouse.y },
        bounds,
      );
    } else if (dr.mode === "sel-move") {
      const dx = pos.x - dr.startMouse.x;
      const dy = pos.y - dr.startMouse.y;
      const s  = dr.initSel!;
      selRef.current = clampRectToBounds({ x: s.x + dx, y: s.y + dy, w: s.w, h: s.h }, bounds);
    } else if (dr.mode === "sel-resize") {
      selRef.current = resizeSelection(dr.initSel!, dr.handleIdx!, dr.startMouse, pos, bounds);
    } else if (dr.mode === "ann-move") {
      const dx = pos.x - dr.startMouse.x;
      const dy = pos.y - dr.startMouse.y;
      const idx = dr.annIndex!;
      const initAnns = dr.initAnns!;
      const moved = moveAnnotation(initAnns[idx], { x: dx, y: dy }, selRef.current!, canvasContext());
      annsRef.current = initAnns.map((ann, i) => i === idx ? moved : ann);
    } else if (dr.mode === "ann" && curAnnRef.current) {
      const ann = curAnnRef.current;
      if (ann.t === "rect" || ann.t === "ellipse" || ann.t === "mosaic" || ann.t === "boxCallout") {
        (ann as Ann & { rect: Rect }).rect = {
          x: dr.startMouse.x, y: dr.startMouse.y,
          w: pos.x - dr.startMouse.x, h: pos.y - dr.startMouse.y,
        };
        if (ann.t === "boxCallout") ann.labelPos = calloutLabelPos(ann.rect, selRef.current);
      } else if (ann.t === "arrow") {
        ann.p2 = pos;
      } else if (ann.t === "pencil") {
        ann.pts.push(pos);
      }
    }
    scheduleRender();
  };

  // Mouse Up
  const onMouseUp = (_e: CanvasPointer<HTMLCanvasElement>) => {
    if (!_e.isPrimary) return;
    const dr = dragRef.current;
    dragRef.current = null;
    if (!dr) return;
    updateCursor();

    if (dr.mode === "sel-new" || dr.mode === "sel-move" || dr.mode === "sel-resize") {
      const sel = selRef.current;
      if (sel) {
        const n = norm(sel);
        if (n.w > 4 && n.h > 4) {
          setSel(n);
          if (dr.mode === "sel-new" && phaseRef.current === "selecting") {
            previousSelection.current = null;
            setPhase("annotating");
            setTool(null);
          }
        } else if (dr.mode === "sel-new") {
          setSel(null);
        }
      }
      doRender();

    } else if (dr.mode === "ann-move") {
      const end = getPos(_e);
      const index = dr.annIndex!;
      if (Math.hypot(end.x - dr.startMouse.x, end.y - dr.startMouse.y) < 3) {
        annsRef.current = dr.initAnns!;
      } else if (annsRef.current[index] !== dr.initAnns![index]) {
        remember(dr.initAnns!);
      }
      doRender();

    } else if (dr.mode === "ann") {
      const ann = curAnnRef.current;
      curAnnRef.current = null;
      if (ann) {
        let valid = true;
        if ((ann.t === "rect" || ann.t === "ellipse" || ann.t === "mosaic" || ann.t === "boxCallout") &&
            (Math.abs(ann.rect.w) < 3 || Math.abs(ann.rect.h) < 3)) valid = false;
        if (ann.t === "arrow" && Math.hypot(ann.p2.x - ann.p1.x, ann.p2.y - ann.p1.y) < 5) valid = false;
        if (ann.t === "pencil" && ann.pts.length < 2) valid = false;

        if (valid) {
          remember();
          const annIndex = annsRef.current.length;
          annsRef.current = [...annsRef.current, ann];
          if (ann.t === "boxCallout") {
            editAnnotation(annIndex, true);
          }
        }
      }
      doRender();
    }
  };

  // Actions
  const handleUndo = (redo = false) => {
    const source = redo ? redoRef : undoRef;
    const dest = redo ? undoRef : redoRef;
    const next = source.current.pop();
    if (!next) return showToast(redo ? trUi("暂无可重做的标注", "Nothing to redo") : trUi("暂无可撤销的标注", "Nothing to undo"));
    clearOcr();
    dest.current.push(annsRef.current);
    annsRef.current = next;
    setSelectedAnnIndex(null);
    setAnnEditVersion(v => v + 1);
    doRender();
  };

  /** Build result canvas: selected area + annotations composited */
  const buildResult = (target: "export" | "report" | "ocr" = "export"): HTMLCanvasElement | null => {
    const sel  = selRef.current ? norm(selRef.current) : null;
    const bgImg = bgImgRef.current;
    if (!sel || !bgImg) return null;
    const bgRect = bgRectRef.current;
    const scale = imageDisplayScale(bgImg, bgRect);
    const out = document.createElement("canvas");
    out.width  = Math.max(1, Math.round(sel.w * scale.x));
    out.height = Math.max(1, Math.round(sel.h * scale.y));
    const ctx = out.getContext("2d")!;
    if (bgRect) {
      const source = displayRectToImageRect(sel, bgImg, bgRect);
      ctx.drawImage(bgImg, source.x, source.y, source.w, source.h, 0, 0, out.width, out.height);
    } else {
      ctx.drawImage(bgImg, sel.x, sel.y, sel.w, sel.h, 0, 0, sel.w, sel.h);
    }
    ctx.scale(scale.x, scale.y);
    ctx.translate(-sel.x, -sel.y);
    for (const ann of annsRef.current) {
      if (includeAnnotation(ann.t, target)) renderAnnotation(ctx, ann, bgImg, bgRect, sel);
    }
    return out;
  };

  const buildStoredAnnotations = (): StoredScreenshotAnnotation[] => {
    const sel = selRef.current ? norm(selRef.current) : null;
    if (!sel || !sel.w || !sel.h) return [];
    const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
    return annsRef.current.flatMap((ann): StoredScreenshotAnnotation[] => {
      if (ann.t === "marker") {
        if (!inRect(ann.pos, sel)) return [];
        return [{
          id: ann.label,
          label: ann.note?.trim() ?? "",
          tone: toneFromColor(ann.color),
          x: clamp01((ann.pos.x - sel.x) / sel.w),
          y: clamp01((ann.pos.y - sel.y) / sel.h),
          kind: "marker",
          color: ann.color,
          burnedIn: false,
        }];
      }
      if (ann.t === "boxCallout") {
        const geometry = storeCalloutGeometry(ann, sel);
        if (!geometry) return [];
        return [{
          id: ann.label,
          label: ann.note?.trim() ?? "",
          tone: toneFromColor(ann.color),
          ...geometry,
          kind: "boxCallout",
          color: ann.color,
          burnedIn: false,
        }];
      }
      return [];
    }).sort((a, b) => a.id - b.id);
  };

  const handleCopy = async (): Promise<boolean> => {
    commitTextInput();
    const out = buildResult();
    if (!out) {
      showToast(trUi("没有可复制内容", "Nothing to copy"));
      return false;
    }
    try {
      const data = await encodeImage(out);
      await invoke("set_clipboard_image", { data });
      showToast(trUi("已复制，可继续编辑", "Copied. Continue editing."));
      return true;
    } catch (error) {
      console.error("copy failed", error);
      showToast(trUi("复制失败，可重试或另存为 PNG", "Copy failed. Retry or save PNG."));
      return false;
    }
  };

  const completeWorkflowCapture = async (out: HTMLCanvasElement, destinationPath?: string): Promise<boolean> => {
    const request = workflowRequestRef.current;
    const version = captureVersion.current;
    if (!request) return false;
    try {
      const base64 = await encodeImage(out);
      if (version !== captureVersion.current) return false;
      let copiedToClipboard = false;
      if (request.copyToClipboard) {
        await invoke("set_clipboard_image", { data: base64 });
        copiedToClipboard = true;
      }
      await completeScreenshotWorkflowCapture(invoke, {
        requestId: request.requestId,
        data: base64,
        width: out.width,
        height: out.height,
        copiedToClipboard,
        destinationPath,
      });
      if (version !== captureVersion.current) return false;
      workflowRequestRef.current = null;
      showToast(trUi("工作流截图已完成", "Workflow capture complete"));
      return true;
    } catch (error) {
      if (version !== captureVersion.current) return false;
      console.error("complete workflow screenshot failed", error);
      showToast(trUi(`工作流截图失败：${nativeMessage(error)}`, `Capture failed: ${nativeMessage(error)}`));
      return false;
    }
  };

  const handleOcr = async () => {
    if (ocrBusy) return;
    commitTextInput();
    const out = buildResult("ocr");
    const selectedRect = selRef.current ? norm(selRef.current) : null;
    if (!out || !selectedRect) {
      showToast(trUi("没有可识别截图", "Nothing to recognize"));
      return;
    }

    const version = ++ocrVersion.current;
    setOcrBusy(true);
    showToast(trUi("正在识别截图文字…", "Reading text…"));
    try {
      const data = await encodeImage(out);
      if (version !== ocrVersion.current) return;
      const layout = await invoke<OcrLayout>("ocr_recognize_image_layout", { data });
      if (version !== ocrVersion.current) return;
      if (!layout.text.trim() || layout.lines.length === 0) {
        showToast(trUi("未识别到文字", "No text found"));
        return;
      }
      setOcrTextLayer({
        layout,
        selectionRect: selectedRect,
        selectedText: "",
      });
      setToast(null);
    } catch (err) {
      if (version !== ocrVersion.current) return;
      console.error("ocr failed", err);
      showToast(trUi(`OCR 失败：${nativeMessage(err)}`, `OCR failed: ${nativeMessage(err)}`));
    } finally {
      if (version === ocrVersion.current) setOcrBusy(false);
    }
  };

  const readOcrSelectedText = useCallback(() => {
    const root = ocrSelectableLayerRef.current;
    const selection = window.getSelection();
    if (!root || !selection || selection.rangeCount === 0 || selection.isCollapsed) return "";
    const { anchorNode, focusNode } = selection;
    if (!anchorNode || !focusNode || !root.contains(anchorNode) || !root.contains(focusNode)) return "";
    return selection.toString().trim();
  }, []);

  const syncOcrSelectionText = useCallback(() => {
    const text = readOcrSelectedText();
    setOcrTextLayer(layer => layer ? { ...layer, selectedText: text, translatedText: undefined, translateError: undefined } : layer);
  }, [readOcrSelectedText]);

  const getOcrLayerText = (layer = ocrTextLayer) => {
    if (!layer) return "";
    const liveSelection = readOcrSelectedText();
    if (liveSelection) return liveSelection;
    if (layer.selectedText?.trim()) return layer.selectedText.trim();
    return layer.layout.lines.map(line => line.text).join("\n").trim();
  };

  const friendlyTranslateError = (err: unknown) => {
    const message = nativeMessage(err);
    const languagePair = message.split(":").slice(1).join(":").trim();
    if (message.includes("LANGUAGE_PACK_REQUIRED")) {
      return languagePair
        ? trUi(`需要先安装 macOS 系统翻译语言包（${languagePair}）。请打开“翻译”App下载对应语言后重试。`, `Download ${languagePair} in Translate and retry.`)
        : trUi("需要先安装 macOS 系统翻译语言包。请打开“翻译”App下载对应语言后重试。", "Download the languages in Translate and retry.");
    }
    if (message.includes("UNSUPPORTED_LANGUAGE_PAIR")) {
      return languagePair ? trUi(`macOS 系统翻译暂不支持这个语言对（${languagePair}）。`, `Unsupported pair (${languagePair}).`) : trUi("macOS 系统翻译暂不支持这个语言对。", "Unsupported language pair.");
    }
    if (message.includes("macOS system translation requires macOS 15")) {
      return trUi("系统翻译需要 macOS 15 或更高版本。", "Requires macOS 15 or later.");
    }
    if (message.includes("TRANSLATION_TIMEOUT")) {
      return trUi("macOS 系统翻译响应超时。请先打开“翻译”App确认对应语言已下载，然后重试。", "Translation timed out. Check downloaded languages and retry.");
    }
    if (message.includes("unable to identify source language")) {
      return trUi("无法识别这段文字的语言，请多选一点文字再试。", "Select more text for language detection.");
    }
    return trUi(`翻译失败：${message}`, `Translation failed: ${message}`);
  };

  const copyOcrSelection = async () => {
    const text = getOcrLayerText();
    if (!text) {
      showToast(trUi("没有可复制文字", "No text to copy"));
      return;
    }
    try {
      await invoke("set_clipboard_text", { text });
      showToast(trUi("已复制文字", "Text copied"));
    } catch {
      showToast(trUi("复制文字失败，请重试", "Copy failed. Retry."));
    }
  };

  const translateOcrSelection = async (targetLanguage: "zh-Hans" | "en-US") => {
    const text = getOcrLayerText();
    if (!text) {
      showToast(trUi("没有可翻译文字", "No text to translate"));
      return;
    }
    const version = ocrVersion.current;
    setOcrTextLayer(layer => layer ? { ...layer, translateBusy: true, translatedText: undefined, translateError: undefined } : layer);
    try {
      const result = await invoke<TranslateResponse>("translate_text", { text, targetLanguage });
      if (version !== ocrVersion.current) return;
      setOcrTextLayer(layer => layer ? { ...layer, translateBusy: false, translatedText: result.targetText, translateError: undefined } : layer);
      showToast(trUi("已翻译", "Translated"));
    } catch (err) {
      if (version !== ocrVersion.current) return;
      const errorText = friendlyTranslateError(err);
      setOcrTextLayer(layer => layer ? { ...layer, translateBusy: false, translateError: errorText } : layer);
      showToast(trUi("翻译暂不可用", "Translation unavailable"));
    }
  };

  const commitTextInput = () => {
    const draft = draftRef.current;
    if (!draft) return;
    setDraft(null);
    const value = draft.val.trim();
    const idx = draft.index;
    if (idx === undefined) {
      if (!value) return;
      remember();
      annsRef.current = [...annsRef.current, { t: "text", pos: draft.pos, text: value, color: colorRef.current, fs: 18 }];
    } else {
      const ann = annsRef.current[idx];
      if (!ann) return;
      let updated: Ann = ann;
      if (ann.t === "text" && value && ann.text !== value) updated = { ...ann, text: value };
      if ((ann.t === "marker" || ann.t === "boxCallout") && value !== (ann.note ?? "")) {
        updated = { ...ann, note: value };
      }
      if (ann !== updated) {
        // A newly placed badge and its first description are one edit.
        if (!draft.newNote) remember();
        annsRef.current = annsRef.current.map((a, i) => i === idx ? updated : a);
      }
    }
    setSelectedAnnIndex(null);
    doRender();
  };

  const handleStage = async () => {
    if (workflowRequestRef.current) return;
    commitTextInput();
    const version = captureVersion.current;
    const out = buildResult();
    if (!out) return;
    const data = await encodeImage(out);
    if (version !== captureVersion.current) return;
    await invoke("hub_stage_screenshot", { data });
    if (version === captureVersion.current) showToast(trUi("已放入文件库暂存区，可继续编辑", "Staged in File Library. Continue editing."));
  };

  const handleSave = async () => {
    commitTextInput();
    const out = buildResult();
    if (!out) return;
    const version = captureVersion.current;
    try {
      const path = await dialogSave({
        filters: [{ name: "PNG Image", extensions: ["png"] }],
        defaultPath: `screenshot_${Date.now()}.png`,
      });
      if (!path || version !== captureVersion.current) return;
      if (workflowRequestRef.current) {
        if (await completeWorkflowCapture(out, path)) handleCancel();
        return;
      }
      await invoke("screenshot_write_file", { path, data: await encodeImage(out) });
      showToast(trUi("已保存 PNG，可继续编辑", "PNG saved. Continue editing."));
    } catch (error) {
      console.error("save failed", error);
      showToast(trUi("保存失败，请重试或选择其他目录", "Save failed. Try another folder."));
    }
  };

  const handlePinScreenshot = async () => {
    commitTextInput();
    const out = buildResult();
    if (!out) return;
    try {
      await invoke("create_pinned_screenshot_window", {
        data: await encodeImage(out),
        width: out.width,
        height: out.height,
      });
      showToast(trUi("已钉住到屏幕", "Pinned"));
    } catch (error) {
      console.error("pin screenshot failed", error);
      showToast(trUi("钉住失败，请重试", "Pin failed. Retry."));
    }
  };

  /** Save to screenshot library (for screenshotai plugin) and close */
  const handlePin = async () => {
    commitTextInput();
    const editingId = editingScreenshotIdRef.current;
    const version = captureVersion.current;
    const annotations = buildStoredAnnotations();
    // Editing a numbered note leaves the original photo intact, without another JPEG generation.
    const reuseImage = editingId && !annsRef.current.some(a => includeAnnotation(a.t, "report"));
    const out = reuseImage ? null : buildResult("report");
    if (!reuseImage && !out) return;
    const image = out ? { data: await encodeImage(out, "image/jpeg"), width: out.width, height: out.height } : null;
    if (version !== captureVersion.current) return;
    try {
      if (editingId) {
        if (!await updateScreenshot(editingId, { ...image, annotations })) {
          showToast(trUi("原截图已不存在，可另存为 PNG", "Original missing. Save as PNG."));
          return;
        }
      } else if (image) {
        await addScreenshot({ ...image, annotations });
      }
    } catch (error) {
      console.error("store screenshot failed", error);
      showToast(trUi("无法存入截图报告，请检查可用空间或另存为 PNG", "Cannot save report. Check storage or save PNG."));
      return;
    }
    try {
      await invoke("show_screenshotai_window");
      if (version === captureVersion.current) handleCancel();
    } catch (error) {
      console.error("open screenshot issue report failed", error);
      showToast(trUi("已存入，可从截图问题报告中查看", "Saved to screenshot report"));
    }
  };

  const handleConfirm = async () => {
    commitTextInput();
    if (workflowRequestRef.current) {
      const out = buildResult();
      if (!out) {
        showToast(trUi("没有可确认内容", "Nothing to confirm"));
        return;
      }
      if (await completeWorkflowCapture(out)) {
        handleCancel();
      }
      return;
    }
    if (editingScreenshotIdRef.current) return handlePin();
    const copied = await handleCopy();
    if (copied) {
      handleCancel();
    }
  };

  const handleCancel = async () => {
    let request = workflowRequestRef.current;
    if (resolvingRequest.current || (!request && phaseRef.current === "init")) {
      // Invalidate the outstanding frame lookup before waiting for the cancellation ID.
      const version = ++captureVersion.current;
      try {
        request = await readActiveScreenshotWorkflowRequest(invoke);
      } catch (error) {
        console.error("read workflow on cancel failed", error);
      }
      if (version !== captureVersion.current) return;
    }
    resetCapture();
    void getCurrentWindow().hide();
    if (request) {
      void cancelScreenshotWorkflowCapture(invoke, request.requestId).catch((error) => {
        console.error("cancel workflow screenshot failed", error);
      });
    }
  };

  const resetCapture = () => {
    ++captureVersion.current;
    resolvingRequest.current = false;
    workflowRequestRef.current = null;
    previousSelection.current = null;
    editingScreenshotIdRef.current = null;
    bgImgRef.current = null;
    bgRectRef.current = null;
    annsRef.current = [];
    curAnnRef.current = null;
    undoRef.current = [];
    redoRef.current = [];
    dragRef.current = null;
    setPhase("init");
    setCaptureError(null);
    setSel(null);
    setTool(null);
    setSelectedAnnIndex(null);
    setDraft(null);
    setToast(null);
    setCursor(null);
    clearOcr();
    doRender();
  };

  const cancelDrag = () => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    curAnnRef.current = null;
    if (drag.mode === "sel-new") setSel(null);
    if (drag.initSel) setSel(drag.initSel);
    if (drag.initAnns) annsRef.current = drag.initAnns;
    doRender();
  };

  const handleEscape = () => {
    if (textInput) return setDraft(null);
    if (ocrTextLayer || ocrBusy) return clearOcr();
    if (dragRef.current) return cancelDrag();
    if (previousSelection.current) {
      setSel(previousSelection.current);
      previousSelection.current = null;
      setPhase("annotating");
      return doRender();
    }
    if (selectedAnnIndexRef.current !== null || toolRef.current) {
      setSelectedAnnIndex(null);
      setTool(null);
      return doRender();
    }
    handleCancel();
  };

  const getCursor = () => {
    const cursorPos = cursorPosRef.current;
    if (phase === "init") return "default";
    if (phase === "selecting") return "crosshair";
    if (selection && cursorPos && !editingScreenshotIdRef.current) {
      const handle = hitHandle(cursorPos, selection);
      if (handle >= 0) return ["nwse", "ns", "nesw", "ew", "ew", "nesw", "ns", "nwse"][handle] + "-resize";
      if (!activeTool && inRect(cursorPos, selection)) return "move";
    }
    if (activeTool === "move") {
      return selection && cursorPos && hitAnnotation(cursorPos, annsRef.current, selection, canvasContext(), true) !== -1
        ? "move" : "default";
    }
    if (activeTool === "text") return "text";
    return activeTool ? "crosshair" : "default";
  };

  const updateCursor = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const cursor = getCursor();
    if (canvas.style.cursor !== cursor) canvas.style.cursor = cursor;
  };
  useLayoutEffect(updateCursor);

  const selectedAnn = selectedAnnIndex !== null ? annsRef.current[selectedAnnIndex] : null;
  const draftAnn = textInput?.index !== undefined ? annsRef.current[textInput.index] : null;
  const note = draftAnn?.t === "marker" || draftAnn?.t === "boxCallout" ? draftAnn : null;
  const draftLayout = textInput && selection ? (note
    ? layoutCallout(canvasContext(), textInput.pos, note.label, textInput.val, selection, 170)
    : layoutText(canvasContext(), textInput.pos, textInput.val, draftAnn?.t === "text" ? draftAnn.fs : 18, selection, 200)) : null;
  const inputHeight = draftLayout ? Math.min(160, Math.max(38, draftLayout.h + 14)) : 0;
  const textInputPlacement = draftLayout && selection && placeTextInput({
    x: clamp(draftLayout.x - 8, selection.x, selection.x + selection.w - Math.max(135, draftLayout.w + 18)),
    y: clamp(draftLayout.y - 5, selection.y, selection.y + selection.h - inputHeight - 2),
  },
    { w: window.innerWidth, h: window.innerHeight }, { width: Math.max(draftLayout.w + 18, 135), height: inputHeight });
  const ocrScale = ocrTextLayer && ocrTextLayer.layout.width > 0 && ocrTextLayer.layout.height > 0
    ? {
        x: ocrTextLayer.selectionRect.w / ocrTextLayer.layout.width,
        y: ocrTextLayer.selectionRect.h / ocrTextLayer.layout.height,
      }
    : null;
  const ocrSelectedText = getOcrLayerText();
  const workflow = Boolean(workflowRequestRef.current);
  const editing = Boolean(editingScreenshotIdRef.current);
  const reselecting = Boolean(previousSelection.current);

  // JSX
  return (
    <div
      style={{ width: "100vw", height: "100vh", overflow: "hidden", userSelect: "none", background: "transparent" }}
      onContextMenu={(event) => {
        event.preventDefault();
      }}
    >
      {/* Full-screen canvas */}
      <canvas
        ref={canvasRef}
        style={{ display: "block", position: "absolute", top: 0, left: 0 }}
        onPointerDown={onMouseDown}
        onPointerMove={onMouseMove}
        onPointerUp={onMouseUp}
        onDoubleClick={event => {
          const sel = selRef.current;
          if (!sel || phaseRef.current !== "annotating" || pendingAction.current || draftRef.current ||
              (toolRef.current && toolRef.current !== "move")) return;
          const idx = hitAnnotation({ x: event.clientX, y: event.clientY }, annsRef.current, sel, canvasContext());
          if (idx >= 0) editAnnotation(idx);
        }}
        onLostPointerCapture={cancelDrag}
        onPointerLeave={() => {
          setCursor(null);
          if (phaseRef.current === "selecting") doRender();
        }}
      />

      {ocrTextLayer && ocrScale && (
        <div style={{ position: "absolute", inset: 0, pointerEvents: "none", zIndex: 10020 }}>
          <div
            ref={ocrSelectableLayerRef}
            onMouseDown={event => {
              event.stopPropagation();
              ++ocrVersion.current;
              setOcrTextLayer(layer => layer ? { ...layer, selectedText: "", translateBusy: false, translatedText: undefined, translateError: undefined } : layer);
            }}
            onMouseUp={event => {
              event.stopPropagation();
              window.setTimeout(syncOcrSelectionText, 0);
            }}
            onDoubleClick={event => {
              event.stopPropagation();
              window.setTimeout(syncOcrSelectionText, 0);
            }}
            style={{
              position: "absolute",
              inset: 0,
              pointerEvents: "none",
              userSelect: "text",
              WebkitUserSelect: "text",
              zIndex: 1,
            }}
          >
          {ocrTextLayer.layout.lines.map(line => {
            const left = ocrTextLayer.selectionRect.x + line.rect.x * ocrScale.x;
            const top = ocrTextLayer.selectionRect.y + line.rect.y * ocrScale.y;
            const width = Math.max(12, line.rect.width * ocrScale.x);
            const height = Math.max(10, line.rect.height * ocrScale.y);
            const fontSize = Math.max(10, Math.min(22, height * 0.82));
            return (
              <div
                key={line.id}
                title={line.text}
                style={{
                  position: "absolute",
                  left,
                  top,
                  width,
                  height,
                  pointerEvents: "auto",
                  border: "1px solid rgba(255,255,255,0.18)",
                  background: "rgba(59,130,246,0.1)",
                  borderRadius: 4,
                  boxShadow: "none",
                  cursor: "text",
                  padding: "0 2px",
                  zIndex: 1,
                  color: "rgba(255,255,255,0.02)",
                  fontSize,
                  lineHeight: `${height}px`,
                  fontWeight: 600,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textAlign: "left",
                  userSelect: "text",
                  WebkitUserSelect: "text",
                }}
              >
                {line.text}
              </div>
            );
          })}
          </div>

          <div
            style={{
              position: "fixed",
              left: "50%",
              bottom: 22,
              transform: "translateX(-50%)",
              width: Math.min(520, window.innerWidth - 16),
              boxSizing: "border-box",
              pointerEvents: "auto",
              padding: 8,
              borderRadius: 12,
              border: "1px solid var(--dl-border)",
              background: "var(--dl-floating, rgba(20,20,24,0.96))",
              color: "var(--dl-text)",
              zIndex: 2147483000,
            }}
            onMouseDown={event => event.stopPropagation()}
            onMouseUp={event => event.stopPropagation()}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap", position: "relative", zIndex: 2 }}>
              <div style={{ fontSize: 11, color: "var(--dl-muted)", marginRight: "auto", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 80 }}>
                {ocrTextLayer.selectedText?.trim() ? trUi("处理拖选文字", "Use selected text") : trUi("未拖选时处理全文", "Use all text if unselected")}
              </div>
              <Button density="compact" onClick={copyOcrSelection}>{trUi("复制", "Copy")}</Button>
              <Button density="compact" onClick={() => translateOcrSelection("en-US")} disabled={ocrTextLayer.translateBusy || !ocrSelectedText}>
                {trUi("译成英文", "Translate to English")}
              </Button>
              <Button density="compact" onClick={() => translateOcrSelection("zh-Hans")} disabled={ocrTextLayer.translateBusy || !ocrSelectedText}>
                {trUi("译成中文", "Translate to Chinese")}
              </Button>
              <Button density="compact" onClick={clearOcr}>{trUi("关闭", "Close")}</Button>
            </div>
            <div aria-label={trUi("识别原文", "Original")} style={{
              marginTop: 8, padding: "7px 8px", borderRadius: 6, background: "var(--dl-panel)",
              fontSize: 13, lineHeight: 1.5, maxHeight: 72, overflow: "auto",
              whiteSpace: "pre-wrap", overflowWrap: "anywhere", userSelect: "text", WebkitUserSelect: "text",
            }}>{ocrSelectedText}</div>
            {ocrTextLayer.translateBusy && (
              <div style={{ marginTop: 8, fontSize: 12, color: "var(--dl-muted)", position: "relative", zIndex: 1 }}>{trUi("正在调用系统翻译...", "Translating…")}</div>
            )}
            {ocrTextLayer.translateError && (
              <div style={{
                marginTop: 8,
                fontSize: 12,
                lineHeight: 1.45,
                color: "var(--dl-warning)",
                position: "relative",
                zIndex: 1,
              }}>
                {ocrTextLayer.translateError}
              </div>
            )}
            {ocrTextLayer.translatedText && (
              <div style={{
                marginTop: 8,
                maxHeight: 92,
                overflow: "auto",
                whiteSpace: "pre-wrap",
                fontSize: 12,
                lineHeight: 1.55,
                color: "var(--dl-text)",
                position: "relative",
                zIndex: 1,
              }}>
                {ocrTextLayer.translatedText}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Loading indicator */}
      {phase === "init" && (
        <div style={{
          position: "absolute", inset: 0,
          display: "flex", alignItems: "center", justifyContent: "center",
          pointerEvents: captureError ? "auto" : "none",
        }}>
          <div style={{
            color: "var(--dl-text)", fontSize: 13,
            background: "var(--dl-floating, rgba(0,0,0,0.62))",
            border: "1px solid var(--dl-border)",
            borderRadius: 12,
            padding: captureError ? "14px 16px" : "6px 14px",
            maxWidth: "min(420px, calc(100vw - 32px))",
          }}>
            {captureError ? (
              <div style={{ display: "grid", gap: 10 }}>
                <div style={{ color: "var(--dl-text)", fontWeight: 700 }}>{trUi("截图失败", "Capture failed")}</div>
                <div style={{ lineHeight: 1.45, wordBreak: "break-word" }}>
                  {captureError.includes("screencapture")
                    ? trUi("系统截图没有返回图片。请检查 macOS 屏幕录制权限后重试。", "Capture returned no image. Check Screen Recording permission.")
                    : captureError}
                </div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <Button onClick={handleCancel}>{trUi("取消", "Cancel")}</Button>
                  <Button variant="primary" onClick={() => void runAction(handleRetryCapture)}>{trUi("重试", "Retry")}</Button>
                </div>
              </div>
            ) : trUi("正在截图...", "Capturing…")}
          </div>
        </div>
      )}

      {phase === "selecting" && !selection && (
        <div className="shot-start" role="group" aria-label={trUi("截图方式", "Capture mode")} inert={busy}>
          <span>{workflow ? trUi("工作流截图", "Workflow capture") : reselecting ? trUi("重新框选", "Select again") : trUi("拖动框选", "Drag to select")} {trUi("· C 取色", "· C Pick color")}</span>
          <Button onClick={selectFullScreenshot}><Maximize size={15} />{trUi("全屏", "Full screen")} <kbd>F</kbd></Button>
          {!reselecting && <Button title={trUi("先把鼠标移到目标屏幕，再按空格重截", "Move pointer to target screen and press Space")} onClick={() => void runAction(handleRetryCapture)}>
            <RetryIcon size={15} />{trUi("重截鼠标所在屏", "Capture current display")} <kbd>{trUi("空格", "Space")}</kbd>
          </Button>}
          {!workflow && !editing && !reselecting && (
            <Button onClick={() => void runAction(switchToRecorder)}><ThemedIcon kind="screenrecord" size={16} classic={<Video size={16} />} />{trUi("录屏", "Screen Recording")}</Button>
          )}
          <Button onClick={handleEscape}>{reselecting ? trUi("返回选区", "Back to selection") : trUi("取消", "Cancel")} <kbd>Esc</kbd></Button>
        </div>
      )}

      {phase === "annotating" && selection && !ocrTextLayer && !textInput && !editing &&
        (selection.y > 146 || selection.y + selection.h < window.innerHeight - 146) && (
        <div style={{
          position: "absolute",
          ...(selection.y > 146 ? { top: 14 } : { bottom: 14 }),
          left: "50%", transform: "translateX(-50%)",
          color: "var(--dl-text)", fontSize: 12,
          background: "var(--dl-floating, rgba(20,20,24,0.84))", borderRadius: 9,
          padding: "6px 12px", pointerEvents: "none", zIndex: 9998,
          width: "max-content", maxWidth: "calc(100vw - 16px)", textAlign: "center",
        }}>
          {busy ? trUi("正在处理…", "Processing…") : selectedAnn ? trUi("方向键微调标注 · Delete 删除 · Esc 取消选择", "Arrows Nudge · Delete Remove · Esc Deselect")
            : activeTool === "move" ? trUi("拖动标注 · 双击修改文字或说明", "Drag to move · Double-click to edit")
            : activeTool === "rect" || activeTool === "ellipse" ? trUi("按住 Shift 绘制正方形或正圆", "Shift for square or circle")
            : activeTool === "arrow" ? trUi("按住 Shift 锁定水平、垂直或 45°", "Shift to snap to 45°")
            : activeTool === "text" ? trUi("点击输入文字 · Shift + 回车换行", "Click to type · Shift+Enter New line")
            : trUi("V 移动标注 · 方向键微调选区 · D 重选 · ", "V Move · Arrows Nudge · D Reselect · ") + (workflow ? trUi("Enter 完成工作流", "Enter Finish workflow") : trUi("Enter 复制并退出", "Enter Copy and exit"))}
        </div>
      )}

      {phase === "annotating" && selection && (
        <ScreenshotToolbar
          selection={selection}
          activeTool={activeTool}
          activeColor={selectedAnn && "color" in selectedAnn ? selectedAnn.color : activeColor}
          lineWidth={selectedAnn && "lw" in selectedAnn ? selectedAnn.lw : lineWidth}
          onWidth={changeWidth}
          selected={!!selectedAnn}
          onDelete={deleteSelected}
          canUndo={undoRef.current.length > 0}
          canRedo={redoRef.current.length > 0}
          onUndo={() => handleUndo()}
          onRedo={() => handleUndo(true)}
          editing={editing}
          workflow={workflow}
          busy={busy}
          onReselect={reselect}
          onTool={tool => { clearOcr(); setTool(tool); doRender(); }}
          onColor={setColor}
          onSelectFullScreen={selectFullScreenshot}
          onPinScreenshot={() => void runAction(handlePinScreenshot)}
          onCopy={() => void runAction(handleCopy)}
          onOcr={handleOcr}
          onSave={() => void runAction(handleSave)}
          onStage={() => void runAction(handleStage)}
          onPin={() => void runAction(handlePin)}
          onCancel={handleCancel}
          onConfirm={() => void runAction(handleConfirm)}
          ocrBusy={ocrBusy}
          ocrActive={!!ocrTextLayer}
        />
      )}

      {toast && (
        <div role="status" style={{
          position: "absolute",
          left: "50%",
          ...(ocrTextLayer ? { top: 18 } : { bottom: 92 }),
          transform: "translateX(-50%)",
          color: "var(--dl-text)",
          fontSize: 13,
          fontWeight: 600,
          background: "var(--dl-floating, rgba(28,28,30,0.78))",
          border: "1px solid var(--dl-border)",
          borderRadius: 12,
          padding: "8px 14px",
          pointerEvents: "none",
          zIndex: 10030,
          maxWidth: "calc(100vw - 24px)", wordBreak: "break-word",
        }}>
          {toast}
        </div>
      )}

      {textInput && textInputPlacement && (
        <TextArea
          density="plain"
          className="shot-text-input"
          autoFocus
          aria-label={note ? trUi("标注说明", "Note") : trUi("标注文字", "Text")}
          value={textInput.val}
          onFocus={e => e.currentTarget.select()}
          onChange={e => setDraft({ ...textInput, val: e.target.value })}
          onKeyDown={e => {
            e.stopPropagation();
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              commitTextInput();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setDraft(null);
              setSelectedAnnIndex(null);
              doRender();
            } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              commitTextInput();
              void runAction(handleSave);
            }
          }}
          onBlur={commitTextInput}
          placeholder={note ? trUi("输入说明，可留空", "Optional note") : trUi("输入文字", "Enter text")}
          title={trUi("回车确认 · Shift + 回车换行 · Esc 放弃修改", "Enter Confirm · Shift+Enter New line · Esc Cancel")}
          style={{
            left: textInputPlacement.point.x, top: textInputPlacement.point.y,
            width: textInputPlacement.width, height: inputHeight,
            borderBottomColor: draftAnn && "color" in draftAnn ? draftAnn.color : activeColor,
            fontSize: note ? 13 : 18,
          }}
        />
      )}
    </div>
  );
}
