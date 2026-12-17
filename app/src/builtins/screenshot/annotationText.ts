import { clamp, normRect, type Pt, type Rect } from "./geometry";

type Measure = (value: string) => number;
type TextContext = { font: string; measureText(value: string): { width: number } } | null | undefined;
export interface TextLayout extends Rect {
  lines: string[];
  lineHeight: number;
  font: string;
  padX: number;
  padY: number;
}

const segmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

// Keep ordinary words together. Long identifiers and Chinese text need breaks
// inside a run without splitting combining characters or emoji sequences.
export function wrapLines(text: string, width: number, measure: Measure): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r\n?|\n/)) {
    let line = "";
    for (const word of paragraph.match(/\s+|\S+/gu) ?? []) {
      if (measure(line + word) <= width) {
        line += word;
      } else if (measure(word) <= width || !word.trim()) {
        if (line.trim()) lines.push(line.trimEnd());
        line = word.trimStart();
      } else {
        const units = segmenter ? segmenter.segment(word) : word;
        for (const unit of units) {
          const char = typeof unit === "string" ? unit : unit.segment;
          if (line && measure(line + char) > width) {
            lines.push(line.trimEnd());
            line = "";
          }
          line += char;
        }
      }
    }
    lines.push(line.trimEnd());
  }
  return lines;
}

function layout(ctx: TextContext, pos: Pt, value: string, size: number, bounds: Rect,
  minWidth: number, label?: number, radius?: number): TextLayout {
  const note = label !== undefined;
  const font = (px: number) => `${note ? 600 : 700} ${px}px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif`;
  const crop = normRect(bounds);
  // A reselected crop must never pull old, off-crop text back into the image.
  if (!crop.w || !crop.h || pos.x < crop.x || pos.y < crop.y || pos.x > crop.x + crop.w || pos.y > crop.y + crop.h) {
    return { ...pos, w: 0, h: 0, lines: [], font: font(size), lineHeight: 0, padX: 0, padY: 0 };
  }
  const inset = Math.min(3, crop.w / 10, crop.h / 10);
  const left = crop.x + inset, top = crop.y + inset;
  const right = crop.x + crop.w - inset, bottom = crop.y + crop.h - inset;
  const padX = note ? Math.min(8, (right - left) / 6) : 0;
  const padY = note ? Math.min(3, (bottom - top) / 6) : 0;
  const maxW = right - left - 2 * padX;
  const maxH = bottom - top - 2 * padY;
  const previous = ctx?.font;
  if (ctx) ctx.font = font(size);
  try {
    const measure = (s: string) => ctx ? ctx.measureText(s).width : Array.from(s).length * size;
    const height = size + 5;
    // Prefer the click position. Near the right edge let the box move left
    // instead of wrapping to a column just one character wide.
    const preferred = note ? 280 : Math.max(Math.min(220, maxW), right - pos.x);
    const width = Math.min(maxW, preferred);
    let lines = wrapLines(value, width, measure);
    if (lines.length * height > maxH && width < maxW) lines = wrapLines(value, maxW, measure);
    if (lines.length * height > maxH) {
      // Balance line count and character size in a very short crop.
      lines = wrapLines(value, maxW * Math.sqrt(lines.length * height / maxH), measure);
    }
    const longest = lines.reduce((w, line) => Math.max(w, measure(line)), 0);
    const scale = Math.min(1, maxW / Math.max(1, longest), maxH / (lines.length * height));
    const lineHeight = height * scale;
    const w = Math.min(right - left, Math.max(minWidth, Math.ceil(longest * scale) + padX * 2));
    const h = Math.min(bottom - top, lines.length * lineHeight + padY * 2);
    let { x, y } = pos;
    if (note) {
      const gap = (radius ?? Math.max(13, 9 + String(label).length * 4)) + 10;
      y -= h / 2;
      if (pos.x + gap + w <= right) x += gap;
      else if (pos.x - gap - w >= left) x -= gap + w;
      else {
        x -= w / 2;
        y = bottom - pos.y >= pos.y - top ? pos.y + gap : pos.y - gap - h;
      }
    }
    return {
      x: clamp(x, left, right - w), y: clamp(y, top, bottom - h),
      w, h, lines, lineHeight, padX, padY, font: font(size * scale),
    };
  } finally {
    if (ctx && previous !== undefined) ctx.font = previous;
  }
}

export function layoutText(ctx: TextContext, pos: Pt, text: string, fs: number, bounds: Rect, minWidth = 0) {
  return layout(ctx, pos, text, fs, bounds, minWidth);
}

export function layoutCallout(ctx: TextContext, pos: Pt, label: number, note: string, bounds: Rect, minWidth = 0, radius?: number) {
  return layout(ctx, pos, note.trim(), 13, bounds, minWidth, label, radius);
}
