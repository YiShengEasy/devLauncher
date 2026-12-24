import { t as trUi } from "../i18n";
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

export type ScreenshotPreview = Omit<StoredScreenshot, "data"> & { thumbnail: string; revision: number };
type Patch = Partial<Omit<StoredScreenshot, "id" | "createdAt">>;
const LIMIT = 40;
const migrated = "devlauncher_screenshots_indexed";
let opening: Promise<IDBDatabase | null> | undefined;

function legacy(): StoredScreenshot[] {
  const items = JSON.parse(localStorage.getItem(SCREENSHOT_STORE_KEY) ?? "[]");
  if (!Array.isArray(items)) throw new Error(trUi("截图历史格式异常", "Invalid screenshot history"));
  return items;
}

function transaction(db: IDBDatabase, write: boolean, run: (index: IDBObjectStore, images: IDBObjectStore) => void) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["reports", "images"], write ? "readwrite" : "readonly");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error(trUi("截图存储失败", "Could not save screenshot")));
    try { run(tx.objectStore("reports"), tx.objectStore("images")); }
    catch (error) { tx.abort(); reject(error); }
  });
}

async function prepare(data: string) {
  const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  const blob = new Blob([bytes], { type: "image/jpeg" });
  const image = new Image();
  const url = URL.createObjectURL(blob);
  try {
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    const scale = Math.min(144 / image.naturalWidth, 108 / image.naturalHeight, 1);
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
    return { blob, thumbnail: canvas.toDataURL("image/jpeg", 0.8) };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function openStore() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("devlauncher-reports", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("reports", { keyPath: "id" });
      request.result.createObjectStore("images");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.onversionchange = () => { db.close(); opening = undefined; };
  try {
    const raw = localStorage.getItem(SCREENSHOT_STORE_KEY);
    if (raw) {
      // Decode sequentially outside the transaction so migration cannot hold 40 full-size bitmaps.
      const rows: { blob: Blob; preview: ScreenshotPreview }[] = [];
      for (const { data, ...meta } of legacy()) {
        const { blob, thumbnail } = await prepare(data);
        rows.push({ blob, preview: { ...meta, thumbnail, revision: 1 } });
      }
      await transaction(db, true, (index, images) => {
        // Another window may have finished migrating while we prepared the thumbnails.
        if (raw !== localStorage.getItem(SCREENSHOT_STORE_KEY)) return;
        for (const { blob, preview } of rows) {
          const read = index.getKey(preview.id);
          read.onsuccess = () => {
            if (read.result !== undefined) return;
            index.add(preview);
            images.add(blob, preview.id);
          };
        }
      });
      if (raw === localStorage.getItem(SCREENSHOT_STORE_KEY)) localStorage.removeItem(SCREENSHOT_STORE_KEY);
    }
    localStorage.setItem(migrated, "1");
    return db;
  } catch (error) { db.close(); throw error; }
}

function database() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return opening ??= openStore().catch(error => {
    opening = undefined;
    // Never silently start an empty second history if an established database is unavailable.
    if (localStorage.getItem(migrated)) throw error;
    return null;
  });
}

export async function loadScreenshots(): Promise<ScreenshotPreview[]> {
  const db = await database();
  if (!db) return legacy().map(({ data, ...meta }) => ({
    ...meta, thumbnail: "data:image/jpeg;base64," + data, revision: 0,
  }));
  let rows: ScreenshotPreview[] = [];
  await transaction(db, false, index => {
    const read = index.getAll();
    read.onsuccess = () => { rows = read.result; };
  });
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

export async function loadScreenshot(id: string): Promise<StoredScreenshot | null> {
  const db = await database();
  if (!db) return legacy().find(item => item.id === id) ?? null;
  let meta: IDBRequest<ScreenshotPreview | undefined>;
  let image: IDBRequest<Blob | undefined>;
  await transaction(db, false, (index, images) => {
    meta = index.get(id);
    image = images.get(id);
  });
  const row = meta!.result;
  const blob = image!.result;
  if (!row || !blob) return null;
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return { ...row, data };
}

function notify() {
  window.dispatchEvent(new Event("devlauncher-screenshots-updated"));
  void emit("screenshots-updated").catch(() => {});
}

function saveLegacy(items: StoredScreenshot[]) {
  localStorage.setItem(SCREENSHOT_STORE_KEY, JSON.stringify(items.slice(0, LIMIT)));
}

export async function updateScreenshot(id: string, patch: Patch) {
  const db = await database();
  let found = false;
  if (!db) {
    saveLegacy(legacy().map(item => {
      if (item.id !== id) return item;
      found = true;
      return { ...item, ...patch };
    }));
  } else {
    const { data, ...changes } = patch;
    const replacement = data ? await prepare(data) : null;
    await transaction(db, true, (index, images) => {
      const read = index.get(id);
      read.onsuccess = () => {
        if (!read.result) return;
        found = true;
        const next = { ...read.result, ...changes };
        if (replacement) {
          images.put(replacement.blob, id);
          next.thumbnail = replacement.thumbnail;
          next.revision++;
        }
        index.put(next);
      };
    });
  }
  if (found) notify();
  return found;
}

export async function deleteScreenshot(id: string) {
  const db = await database();
  if (!db) saveLegacy(legacy().filter(item => item.id !== id));
  else await transaction(db, true, (index, images) => { index.delete(id); images.delete(id); });
  notify();
}

export async function clearScreenshots() {
  const db = await database();
  if (!db) saveLegacy([]);
  else await transaction(db, true, (index, images) => { index.clear(); images.clear(); });
  notify();
}

export function setPendingScreenshotEdit(item: Pick<PendingScreenshotEdit, "id">) {
  localStorage.setItem(PENDING_SCREENSHOT_EDIT_KEY, JSON.stringify({ id: item.id }));
  window.dispatchEvent(new Event("devlauncher-pending-screenshot-edit"));
}

export async function takePendingScreenshotEdit(): Promise<PendingScreenshotEdit | null> {
  const raw = localStorage.getItem(PENDING_SCREENSHOT_EDIT_KEY);
  if (!raw) return null;
  localStorage.removeItem(PENDING_SCREENSHOT_EDIT_KEY);
  const pending = JSON.parse(raw) as PendingScreenshotEdit;
  return pending.data ? pending : loadScreenshot(pending.id);
}

export async function addScreenshot(item: Omit<StoredScreenshot, "id" | "createdAt" | "title"> & { title?: string }) {
  const createdAt = Date.now();
  const { data, ...meta } = item;
  const saved = {
    ...meta, id: crypto.randomUUID?.() ?? createdAt.toString(36) + Math.random().toString(36).slice(2), createdAt, title: item.title || new Date(createdAt).toLocaleString(),
  };
  const db = await database();
  if (!db) saveLegacy([{ ...saved, data }, ...legacy()]);
  else {
    const { blob, thumbnail } = await prepare(data);
    await transaction(db, true, (index, images) => {
      index.add({ ...saved, thumbnail, revision: 1 });
      images.add(blob, saved.id);
      const read = index.getAll();
      read.onsuccess = () => {
        for (const row of read.result.sort((a, b) => b.createdAt - a.createdAt).slice(LIMIT)) {
          index.delete(row.id);
          images.delete(row.id);
        }
      };
    });
  }
  notify();
  return saved;
}
