import { clamp, normRect, type Pt, type Rect } from "./geometry";
import { layoutCallout, layoutText } from "./annotationText";

export type Ann =
  | { t: "marker"; pos: Pt; label: number; color: string; note?: string }
  | { t: "boxCallout"; rect: Rect; label: number; labelPos: Pt; color: string; lw: number; note?: string }
  | { t: "rect"; rect: Rect; color: string; lw: number }
  | { t: "ellipse"; rect: Rect; color: string; lw: number }
  | { t: "arrow"; p1: Pt; p2: Pt; color: string; lw: number }
  | { t: "pencil"; pts: Pt[]; color: string; lw: number }
  | { t: "text"; pos: Pt; text: string; color: string; fs: number }
  | { t: "mosaic"; rect: Rect };

export const BADGE_R = 13;
type Context = CanvasRenderingContext2D | null;

function segmentDistance(p: Pt, a: Pt, b: Pt) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const t = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1), 0, 1);
  return Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t);
}

function contains(r: Rect, p: Pt, gap = 0) {
  return p.x >= r.x - gap && p.x <= r.x + r.w + gap && p.y >= r.y - gap && p.y <= r.y + r.h + gap;
}

function pointBounds(points: Pt[]): Rect {
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
  for (const p of points) {
    x = Math.min(x, p.x); y = Math.min(y, p.y);
    right = Math.max(right, p.x); bottom = Math.max(bottom, p.y);
  }
  return { x, y, w: right - x, h: bottom - y };
}

function badgeBounds(p: Pt) {
  return { x: p.x - BADGE_R, y: p.y - BADGE_R, w: BADGE_R * 2, h: BADGE_R * 2 };
}

export function annotationBounds(a: Ann, crop: Rect, ctx: Context): Rect {
  switch (a.t) {
    case "marker": return badgeBounds(a.pos);
    case "arrow": return pointBounds([a.p1, a.p2]);
    case "pencil": return pointBounds(a.pts);
    case "text": return layoutText(ctx, a.pos, a.text, a.fs, crop);
    default: return normRect(a.rect);
  }
}

// Prefer visible strokes to the empty centre of a box, even if the box was drawn last.
export function hitAnnotation(p: Pt, anns: Ann[], crop: Rect, ctx: Context, interiors = false) {
  if (!contains(crop, p)) return -1;
  let interior = -1;
  for (let i = anns.length - 1; i >= 0; --i) {
    const a = anns[i];
    const tolerance = 5 + ("lw" in a ? a.lw / 2 : 0);
    if (a.t === "marker" || a.t === "boxCallout") {
      const pos = a.t === "marker" ? a.pos : a.labelPos;
      if (Math.hypot(p.x - pos.x, p.y - pos.y) <= BADGE_R + 5) return i;
      if (a.note) {
        const rect = layoutCallout(ctx, pos, a.label, a.note, crop);
        if (rect.w > 0 && contains(rect, p, 2)) return i;
      }
      if (a.t === "marker") continue;
    }
    if (a.t === "arrow") {
      if (segmentDistance(p, a.p1, a.p2) <= tolerance) return i;
    } else if (a.t === "pencil") {
      for (let j = 1; j < a.pts.length; j++) {
        if (segmentDistance(p, a.pts[j - 1], a.pts[j]) <= tolerance) return i;
      }
    } else if (a.t === "text") {
      const r = annotationBounds(a, crop, ctx);
      if (r.w > 0 && contains(r, p, 3)) return i;
    } else {
      const r = normRect(a.rect);
      if (!contains(r, p, tolerance)) continue;
      if (a.t === "mosaic") return i;
      if (a.t === "ellipse") {
        const rx = Math.max(1, r.w / 2), ry = Math.max(1, r.h / 2);
        const dx = p.x - r.x - rx, dy = p.y - r.y - ry;
        const radius = Math.hypot(dx / rx, dy / ry);
        if (radius > 0 && Math.abs(1 - 1 / radius) * Math.hypot(dx, dy) <= tolerance) return i;
        if (radius > 1) continue;
      } else if (!contains(r, p, -tolerance)) return i;
      if (interior === -1 && (interiors || a.t === "boxCallout")) interior = i;
    }
  }
  return interior;
}

export function moveAnnotation(a: Ann, delta: Pt, crop: Rect, ctx: Context): Ann {
  let box = annotationBounds(a, crop, ctx);
  if (a.t === "boxCallout") {
    const badge = badgeBounds(a.labelPos);
    box = pointBounds([box, badge, { x: box.x + box.w, y: box.y + box.h }, { x: badge.x + badge.w, y: badge.y + badge.h }]);
  }
  // Resizing a crop may leave part of an older drawing outside. Allow moving it back in.
  const dx = clamp(delta.x, Math.min(0, crop.x - box.x), Math.max(0, crop.x + crop.w - box.x - box.w));
  const dy = clamp(delta.y, Math.min(0, crop.y - box.y), Math.max(0, crop.y + crop.h - box.y - box.h));
  if (!dx && !dy) return a;
  const shift = <T extends Pt>(p: T) => ({ ...p, x: p.x + dx, y: p.y + dy });
  switch (a.t) {
    case "text": return { ...a, pos: { x: box.x + dx, y: box.y + dy } };
    case "marker": return { ...a, pos: shift(a.pos) };
    case "boxCallout": return { ...a, rect: shift(a.rect), labelPos: shift(a.labelPos) };
    case "arrow": return { ...a, p1: shift(a.p1), p2: shift(a.p2) };
    case "pencil": return { ...a, pts: a.pts.map(shift) };
    default: return { ...a, rect: shift(a.rect) };
  }
}

export function constrainDrawing(tool: Ann["t"], start: Pt, end: Pt, crop: Rect): Pt {
  const dx = end.x - start.x, dy = end.y - start.y;
  const maxX = dx < 0 ? start.x - crop.x : crop.x + crop.w - start.x;
  const maxY = dy < 0 ? start.y - crop.y : crop.y + crop.h - start.y;
  let size = Math.min(Math.abs(dx), Math.abs(dy));
  if (tool === "arrow") {
    if (Math.abs(dy) < Math.abs(dx) * Math.tan(Math.PI / 8)) return { x: end.x, y: start.y };
    if (Math.abs(dx) < Math.abs(dy) * Math.tan(Math.PI / 8)) return { x: start.x, y: end.y };
    size = Math.min(maxX, maxY, (Math.abs(dx) + Math.abs(dy)) / 2);
  } else if (tool !== "rect" && tool !== "ellipse") return end;
  return { x: start.x + Math.sign(dx) * size, y: start.y + Math.sign(dy) * size };
}
