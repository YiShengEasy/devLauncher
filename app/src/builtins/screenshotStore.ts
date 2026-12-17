import { emit } from "@tauri-apps/api/event";
import { clampPointToRect, normRect, type Pt, type Rect } from "./screenshot/geometry";

export type StoredScreenshot = {
  id: string;
  data: string;
  width: number;
  height: number;
  createdAt: number;
  title: string;
  annotations?: StoredScreenshotAnnotation[];
};

export type StoredScreenshotAnnotation = {
  id: number;
  label: string;
  tone?: "problem" | "expected" | "focus";
  x: number;
  y: number;
  kind?: "marker" | "boxCallout";
  // Coordinates are fractions of the cropped image. x/y locate the badge,
  // independently of the box. Thickness is relative to the image width.
  rect?: Rect;
  lineWidth?: number;
  color?: string;
  burnedIn?: boolean;
};

type CalloutGeometry = { rect: Rect; labelPos: Pt; lw: number };

function intersection(rect: Rect, bounds: Rect): Rect | null {
  const r = normRect(rect);
  const x = Math.max(bounds.x, r.x);
  const y = Math.max(bounds.y, r.y);
  const w = Math.min(bounds.x + bounds.w, r.x + r.w) - x;
  const h = Math.min(bounds.y + bounds.h, r.y + r.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

export function storeCalloutGeometry({ rect, labelPos, lw }: CalloutGeometry, selection: Rect) {
  const crop = normRect(selection);
  const box = intersection(rect, crop);
  if (!box) return null;
  // A resize can exclude just the badge. Keep the surviving target and note.
  const inside = labelPos.x >= crop.x && labelPos.x <= crop.x + crop.w
    && labelPos.y >= crop.y && labelPos.y <= crop.y + crop.h;
  const badge = inside ? labelPos : clampPointToRect(labelPos, crop, Math.min(16, crop.w / 2, crop.h / 2));
  return {
    x: (badge.x - crop.x) / crop.w,
    y: (badge.y - crop.y) / crop.h,
    rect: {
      x: (box.x - crop.x) / crop.w, y: (box.y - crop.y) / crop.h,
      w: box.w / crop.w, h: box.h / crop.h,
    },
    lineWidth: lw / crop.w,
  };
}

export function restoreCalloutGeometry(annotation: StoredScreenshotAnnotation, bounds: Rect): CalloutGeometry | null {
  if (annotation.kind !== "boxCallout" || !annotation.rect) return null;
  const box = intersection(annotation.rect, { x: 0, y: 0, w: 1, h: 1 });
  if (!box) return null;
  const { x, y, w, h } = normRect(bounds);
  return {
    labelPos: { x: x + annotation.x * w, y: y + annotation.y * h },
    rect: { x: x + box.x * w, y: y + box.y * h, w: box.w * w, h: box.h * h },
    lw: annotation.lineWidth && annotation.lineWidth > 0 ? annotation.lineWidth * w : 2,
  };
}

export const SCREENSHOT_STORE_KEY = "devlauncher_screenshots";
export const PENDING_SCREENSHOT_EDIT_KEY = "devlauncher_pending_screenshot_edit";

export type PendingScreenshotEdit = Pick<StoredScreenshot, "id" | "data" | "width" | "height" | "annotations">;

export function loadScreenshots(): StoredScreenshot[] {
  try {
    const raw = localStorage.getItem(SCREENSHOT_STORE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveScreenshots(items: StoredScreenshot[]) {
  localStorage.setItem(SCREENSHOT_STORE_KEY, JSON.stringify(items.slice(0, 40)));
  window.dispatchEvent(new Event("devlauncher-screenshots-updated"));
  void emit("screenshots-updated").catch(() => {});
}

export function updateScreenshot(id: string, patch: Partial<Omit<StoredScreenshot, "id" | "createdAt">>) {
  const next = loadScreenshots().map((item) => item.id === id ? { ...item, ...patch } : item);
  saveScreenshots(next);
  return next.find((item) => item.id === id) ?? null;
}

export function deleteScreenshot(id: string) {
  const next = loadScreenshots().filter((item) => item.id !== id);
  saveScreenshots(next);
  return next;
}

export function clearScreenshots() {
  saveScreenshots([]);
}

export function setPendingScreenshotEdit(item: Pick<PendingScreenshotEdit, "id">) {
  // Both webviews already share the report store. A second base64 image can exhaust its quota.
  localStorage.setItem(PENDING_SCREENSHOT_EDIT_KEY, JSON.stringify({ id: item.id }));
  window.dispatchEvent(new Event("devlauncher-pending-screenshot-edit"));
}

export function takePendingScreenshotEdit(): PendingScreenshotEdit | null {
  try {
    const raw = localStorage.getItem(PENDING_SCREENSHOT_EDIT_KEY);
    if (!raw) return null;
    localStorage.removeItem(PENDING_SCREENSHOT_EDIT_KEY);
    const pending = JSON.parse(raw) as PendingScreenshotEdit;
    if (pending.data) return pending;
    return loadScreenshots().find(item => item.id === pending.id) ?? null;
  } catch {
    localStorage.removeItem(PENDING_SCREENSHOT_EDIT_KEY);
    return null;
  }
}

export function addScreenshot(item: Omit<StoredScreenshot, "id" | "createdAt" | "title"> & { title?: string }) {
  const createdAt = Date.now();
  const saved: StoredScreenshot = {
    ...item,
    id: `${createdAt.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    createdAt,
    title: item.title || new Date(createdAt).toLocaleString(),
  };
  saveScreenshots([saved, ...loadScreenshots()]);
  return saved;
}
