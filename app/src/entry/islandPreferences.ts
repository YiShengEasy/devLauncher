import { useMemo, useSyncExternalStore } from "react";
import { BUILTIN_FEATURES, isBuiltinFeature } from "@/builtins/catalog";
import { legacyRemoteNames } from "@/builtins/remotedesk/manifest";
import { t } from "@/i18n";
import { isWindowsPlatform } from "@/platform/shortcuts";
import type { Action } from "@/types/actions";

export type IslandShortcut = { id: string; kind: string; label?: string; action?: Action };
export type IslandPreferences = {
  items: IslandShortcut[];
  projects: boolean;
  codex: boolean;
  remote: boolean;
  wave: number;
  delay: number;
};

export const defaultIslandPreferences: IslandPreferences = {
  items: ["search", "clipboard", "filehub", "screenshot", isWindowsPlatform() ? "calculator" : "screenrecord", "totp", "quickmemory", "operations"]
    .map(kind => ({ id: kind, kind })),
  projects: true, codex: true, remote: true, wave: 140, delay: 135,
};

const labels = new Map([
  ["calculator", t("计算器", "Calculator")],
  ["search", t("搜索", "Search")], ["clipboard", t("剪贴板", "Clipboard")],
  ["filehub", t("文件库", "Files")], ["screenshot", t("截图", "Screenshot")],
  ["screenrecord", t("录屏", "Recording")], ["totp", t("令牌", "Tokens")],
  ["quickmemory", t("命令速查", "Commands")], ["operations", t("工作台", "Workspace")],
]);

export function shortcutLabel(item: IslandShortcut) {
  return item.label?.trim() || item.action?.name || labels.get(item.kind)
    || (isBuiltinFeature(item.kind) ? BUILTIN_FEATURES[item.kind].name : item.kind);
}

export function validIslandPath(kind: "app" | "folder", target: string) {
  if (!target || target.includes("\0")) return false;
  if (!isWindowsPlatform()) {
    return kind === "folder" ? target.startsWith("/") : /^\/(?:[^/]+\/)*[^/]+\.app\/?$/i.test(target);
  }
  const path = target.replaceAll("/", "\\");
  if (/[\x00-\x1f"<>|?*]/.test(path) || path.startsWith("\\\\.\\")) return false;
  const drive = /^[a-z]:\\/i.test(path);
  const share = /^\\\\[^\\]+\\[^\\]+/.test(path);
  if ((!drive && !share) || path.slice(drive ? 2 : 0).includes(":")) return false;
  return kind === "folder" || (drive && /\\[^\\]+\.exe$/i.test(path));
}

// Rebuild the supported action fields. Never take a native command, app arguments,
// sign-in options or an external folder opener from web storage.
function shortcut(value: unknown): IslandShortcut | undefined {
  if (!value || typeof value !== "object") return;
  const { id, kind, label, action } = value as IslandShortcut;
  if (typeof id !== "string" || !id.trim() || typeof kind !== "string") return;
  const item = { id, kind, ...(typeof label === "string" && label.trim() ? { label: label.trim() } : {}) };
  if (kind === "screenrecord" && isWindowsPlatform()) return;
  if (kind === "codexremote" || kind === "remotedesk") {
    return item.label && legacyRemoteNames.includes(item.label)
      ? { id, kind: "remotedesk" } : { ...item, kind: "remotedesk" };
  }
  if (kind === "search" || kind === "calculator" || isBuiltinFeature(kind)) return item;
  if (!action || action.type !== kind || typeof action.name !== "string" || !action.name.trim()) return;
  const name = action.name.trim();
  if (action.type === "workflow" && typeof action.workflowId === "string" && action.workflowId.trim()) {
    return { ...item, action: { type: "workflow", name, workflowId: action.workflowId } };
  }
  if (action.type !== "app" && action.type !== "url" && action.type !== "folder") return;
  const target = action.target;
  if (typeof target !== "string" || !target || target.includes("\0")) return;
  if (action.type === "url") {
    try {
      const url = new URL(target);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
    } catch { return; }
  } else if (!validIslandPath(action.type, target)) return;
  return { ...item, action: { type: action.type, name, target } };
}

export function normalizeIslandPreferences(raw: unknown): IslandPreferences {
  if (!raw || typeof raw !== "object") return defaultIslandPreferences;
  const value = raw as Partial<IslandPreferences>;
  const result = { ...defaultIslandPreferences };
  if (Array.isArray(value.items)) {
    const ids = new Set<string>();
    // When both legacy tools were pinned, keep the first tile's position and label.
    let hasRemote = false;
    const items = value.items.map(shortcut).filter((item): item is IslandShortcut => {
      if (!item || ids.has(item.id)) return false;
      if (item.kind === "remotedesk") {
        if (hasRemote) return false;
        hasRemote = true;
      }
      ids.add(item.id);
      return true;
    });
    if (items.length || !value.items.length) result.items = items;
  }
  for (const key of ["projects", "remote", "codex"] as const) {
    if (typeof value[key] === "boolean") result[key] = value[key];
  }
  if (Number.isFinite(value.wave)) result.wave = Math.max(100, Math.min(150, Math.round(value.wave!)));
  if (Number.isFinite(value.delay)) result.delay = Math.max(0, Math.min(800, Math.round(value.delay!)));
  return result;
}

const key = "devlauncher.island.preferences.v1";
export const islandEditKey = "devlauncher.island.edit";
function read() {
  try { return localStorage.getItem(key); } catch { return null; }
}
function subscribe(refresh: () => void) {
  const changed = (event: StorageEvent) => { if (!event.key || event.key === key) refresh(); };
  window.addEventListener("storage", changed);
  window.addEventListener(key, refresh);
  return () => {
    window.removeEventListener("storage", changed);
    window.removeEventListener(key, refresh);
  };
}
function save(next: IslandPreferences) {
  try {
    const prefs = normalizeIslandPreferences(next);
    if (prefs.items.length !== next.items.length) return false;
    localStorage.setItem(key, JSON.stringify(prefs));
    window.dispatchEvent(new Event(key));
    return true;
  } catch { return false; }
}
export function useIslandPreferences() {
  const raw = useSyncExternalStore(subscribe, read, () => null);
  const prefs = useMemo(() => {
    try { return raw ? normalizeIslandPreferences(JSON.parse(raw)) : defaultIslandPreferences; }
    catch { return defaultIslandPreferences; }
  }, [raw]);
  return [prefs, save] as const;
}
