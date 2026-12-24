import { invoke } from "@tauri-apps/api/core";
import { getOrderedCategoryItems, mergeQuickMemoryData } from "@/builtins/quickmemory/data";
import type { MemoryKind } from "@/builtins/quickmemory/model";
import { loadQuickMemoryData } from "@/builtins/quickmemory/storage";

export type CommandCard = {
  id: string;
  title: string;
  category: string;
  value: string;
  custom: boolean;
  priority: boolean;
  kind: MemoryKind;
};

// Keep only IDs and counts for this island session. Saving a full snapshot here
// could overwrite edits in an open Command Reference window.
const sessionCopies = new Map<string, number>();

export async function loadCommands(): Promise<CommandCard[]> {
  const { categories, items, order, copyCounts } = mergeQuickMemoryData(await loadQuickMemoryData());
  const seen = new Set<string>();
  const candidates = categories.flatMap(category =>
    getOrderedCategoryItems(category.id, items, order).flatMap((item, index) => {
      if (seen.has(item.id) || !item.value.trim()) return [];
      seen.add(item.id);
      const { id, title, value, kind } = item;
      const custom = item.source === "custom";
      const priority = !!item.priority;
      return [{
        card: { id, title, category: category.name, value, custom, priority, kind },
        highlighted: Number(custom && priority),
        copies: (copyCounts[id] ?? 0) + (sessionCopies.get(id) ?? 0),
        index,
      }];
    })
  );
  // Only explicit user priorities outrank frequently copied items. For ties,
  // interleave categories in their existing order (including built-in priorities).
  candidates.sort((a, b) => b.highlighted - a.highlighted || b.copies - a.copies || a.index - b.index);
  return candidates.slice(0, 12).map(({ card }) => card);
}

export async function copyCommand(item: CommandCard): Promise<void> {
  await invoke("set_clipboard_text", { text: item.value, suppressHistory: item.custom });
  sessionCopies.set(item.id, (sessionCopies.get(item.id) ?? 0) + 1);
}
