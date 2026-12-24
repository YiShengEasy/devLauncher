import type { ClipboardEntry, ClipboardFavorite } from "../types/actions";
import { classifyText } from "./contentRegistry";

export interface JsonEntry {
  id: string; text: string; index: number; favorite: boolean; note?: string;
}

// Called only when Compare opens. Capture both sides independently of future history changes.
export function jsonEntries(history: ClipboardEntry[], favorites: ClipboardFavorite[]) {
  const out: JsonEntry[] = [];
  const ids = new Set<string>();
  const append = (entry: ClipboardFavorite, index: number, favorite: boolean) => {
    if (entry.kind !== "text" || ids.has(entry.id)) return;
    const item = classifyText(entry.content);
    if (item?.kind !== "json") return;
    ids.add(entry.id);
    out.push({ id: entry.id, index: index + 1, text: item.text, favorite, note: entry.note });
  };
  history.forEach((entry, i) => append(entry, i, false));
  favorites.forEach((entry, i) => append(entry, i, true));
  return out;
}

export function jsonPair(entries: JsonEntry[], current: string) {
  const right = entries.findIndex(e => e.id === current);
  return { left: entries[right + 1] ?? entries[right - 1], right: entries[right] };
}
