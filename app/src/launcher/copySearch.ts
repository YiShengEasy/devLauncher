import { t as tr } from "../i18n";
import { invoke } from "@tauri-apps/api/core";
import type { LauncherActionRecord } from "./actionIndex";

interface ClipboardMatch {
  id: string;
  title: string;
  kind: "图片" | "文件" | "文本";
  favorite: boolean;
  note?: string;
}

export function clipboardTerms(term: string) {
  const favoritesOnly = /^(?:收藏(?:[：:\s]|$)|favorites:)/i.test(term);
  return { favoritesOnly, query: favoritesOnly ? term.replace(/^(?:收藏|favorites:)[：:\s]*/i, "") : term };
}

export async function searchClipboard(term: string): Promise<LauncherActionRecord[]> {
  const matches = await invoke<ClipboardMatch[]>("search_clipboard_entries", clipboardTerms(term));
  return matches.map(match => ({
    id: "clipboard:" + match.id, clipboardId: match.id, source: "clipboard", actionKind: "copy-entry",
    title: match.note || match.title,
    subtitle: [match.favorite ? tr("收藏", "Favorite") : tr("历史", "History"), match.kind, match.note && match.title].filter(Boolean).join(" · "),
    keywords: [], favorite: match.favorite,
  }));
}

// Commands are only loaded on request, never mixed into executable key bindings.
export async function commandRecords(): Promise<LauncherActionRecord[]> {
  const [{ mergeQuickMemoryData }, { loadQuickMemoryData }] = await Promise.all([
    import("@/builtins/quickmemory/data"), import("@/builtins/quickmemory/storage"),
  ]);
  const { categories, items, copyCounts } = mergeQuickMemoryData(await loadQuickMemoryData());
  const category = new Map(categories.map(c => [c.id, c.name]));
  return items.sort((a, b) =>
    (copyCounts[b.id] ?? 0) - (copyCounts[a.id] ?? 0) || Number(!!b.priority) - Number(!!a.priority)
  ).map(item => ({
    id: "memory:" + item.id, source: "memory", actionKind: "copy-command",
    title: item.title, subtitle: [category.get(item.category), item.value].filter(Boolean).join(" · "),
    keywords: [item.value, item.detail, ...item.tags], copyValue: item.value,
  }));
}
