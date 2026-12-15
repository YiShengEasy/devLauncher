import type { LauncherActionRecord } from "./actionIndex";

const STORAGE_KEY = "devlauncher.recentActions";
const MAX_RECENT = 20;

export type RecentAction = Pick<LauncherActionRecord, "id" | "title" | "lastUsedAt">;

// Read old full records as hints only. Commands, arguments and project metadata
// always come from the current catalog, even for an existing installation.
export function loadRecentActions(): RecentAction[] {
  try {
    const items: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(items)) return [];
    return items.filter(item => typeof item?.id === "string" && typeof item.title === "string"
      && Number.isFinite(item.lastUsedAt)).slice(0, MAX_RECENT)
      .map(({ id, title, lastUsedAt }) => ({ id, title, lastUsedAt }));
  } catch {
    return [];
  }
}

export function recordRecentAction(record: LauncherActionRecord): void {
  if (record.runId || record.source === "clipboard" || record.source === "memory") return;
  const next = [
    { id: record.id, title: record.title, lastUsedAt: Date.now() },
    ...loadRecentActions().filter(item => item.id !== record.id),
  ].slice(0, MAX_RECENT);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch (error) {
    console.warn("[DevLauncher] 保存最近使用失败", error);
  }
}
