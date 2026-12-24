import { t } from "../i18n";
import type { ClipboardEntry, ClipboardFavorite } from "@/types/actions";

export function isClipboardFile(entry: ClipboardEntry): boolean {
  if (entry.kind === "files") return true;
  if (entry.kind !== "text") return false;
  const lines = entry.content.trim().split(/\r?\n/);
  return lines.every(line => /^(?:\/(?![/*])|[a-z]:[\\/])\S/i.test(line.trim()));
}

export function filterClipboardEntries(
  entries: ClipboardEntry[], search: string, favorites?: ReadonlyMap<string, ClipboardFavorite>,
): ClipboardEntry[] {
  const query = search.trim().toLowerCase();
  if (!query) return entries;
  return entries.filter((entry) => {
    const saved = favorites?.get(entry.id);
    if (saved?.note?.toLowerCase().includes(query)) return true;
    if (entry.kind === "image") return !saved || clipboardEntryTitle(entry).includes(query);
    if (entry.kind === "files") return entry.paths.some(path => path.toLowerCase().includes(query));
    return entry.content.toLowerCase().includes(query);
  });
}

export function clipboardEntryTitle(entry: ClipboardEntry): string {
  if (entry.kind === "files") return entry.paths.length === 1 ? entry.paths[0].split(/[\\/]/).pop() || t("文件", "File") : t(`${entry.paths.length} 个文件`, `${entry.paths.length} files`);
  if (entry.kind === "image") return t(`图片 ${entry.width}x${entry.height}`, `Image ${entry.width}x${entry.height}`);
  const firstLine = entry.content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return firstLine ? clampText(firstLine, 34) : t("文本内容", "Text content");
}

export function clipboardEntryPreview(entry: ClipboardEntry, maxLength = 140): string {
  if (entry.kind === "files") return clampText(entry.paths.join("\n"), maxLength);
  if (entry.kind === "image") return `${entry.width}x${entry.height}`;
  return clampText(entry.content.trim() || t("空文本", "Empty text"), maxLength);
}

export function clipboardEntryMeta(entry: ClipboardEntry): string {
  if (entry.kind === "files") return t(`${entry.paths.length} 项`, `${entry.paths.length} items`);
  if (entry.kind === "image") return "image";
  return `${entry.content.length} chars`;
}

export function isFavoriteEntry(entry: ClipboardEntry, favorites: ClipboardEntry[]): boolean {
  return favorites.some((favorite) => favorite.id === entry.id);
}

export function resolveSelectedEntryId(entries: ClipboardEntry[], selectedId: string | null): string | null {
  if (selectedId && entries.some((entry) => entry.id === selectedId)) return selectedId;
  return entries[0]?.id ?? null;
}

export function markdownFilename(entry: ClipboardEntry): string {
  if (entry.kind !== "text") return "clipboard-note.md";
  const title = entry.content
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,6}\s+/, "").trim())
    .find(Boolean);
  const safeTitle = (title || "clipboard-note")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48)
    .trim();
  return `${safeTitle || "clipboard-note"}.md`;
}

function clampText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength)).trimEnd()}...`;
}
