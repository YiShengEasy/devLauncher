import { useEffect, useState, useCallback } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { save as dialogSave } from "@tauri-apps/plugin-dialog";
import { ClipboardPanel } from "@/components/ClipboardPanel";
import type { ClipboardEntry, ClipboardFavorite } from "@/types/actions";

export function ClipboardApp() {
  const [items, setItems] = useState<ClipboardEntry[]>([]);
  const [favorites, setFavorites] = useState<ClipboardFavorite[]>([]);

  const refresh = useCallback(async () => {
    try {
      const hist = await invoke<ClipboardEntry[]>("get_clipboard_history", { previews: true });
      setItems(hist);
    } catch {
      setItems([]);
    }
  }, []);

  const refreshFavorites = useCallback(async () => {
    try {
      const favs = await invoke<ClipboardFavorite[]>("get_clipboard_favorites");
      setFavorites(favs);
    } catch {
      setFavorites([]);
    }
  }, []);

  // Load on mount
  useEffect(() => {
    refresh();
    refreshFavorites();
  }, [refresh, refreshFavorites]);

  // Refresh when window is shown
  useEffect(() => {
    const unlisten = listen("clipboard-refresh", () => {
      refresh();
      refreshFavorites();
    });
    return () => {
      unlisten.then(fn => fn());
    };
  }, [refresh, refreshFavorites]);

  // Esc to hide window
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        getCurrentWindow().hide().catch(() => {});
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const handleCopyText = async (text: string, options?: { keepOpen?: boolean }) => {
    try {
      await invoke("set_clipboard_text", { text, suppressHistory: true });
      if (!options?.keepOpen) {
        getCurrentWindow().hide().catch(() => {});
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleCopyImage = async (id: string, options?: { keepOpen?: boolean }) => {
    try {
      await invoke("copy_clipboard_entry", { id });
      if (!options?.keepOpen) {
        getCurrentWindow().hide().catch(() => {});
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleClear = async () => {
    await invoke("clear_clipboard_history");
    setItems([]);
  };

  const handleToggleFavorite = async (entry: ClipboardEntry) => {
    const isFav = favorites.some(f => f.id === entry.id);
    if (isFav) {
      await invoke("remove_favorite", { id: entry.id });
    } else {
      await invoke("add_favorite", entry.kind === "image"
        ? { entry: { ...entry, data: "" }, fromHistory: true }
        : { entry });
    }
    refreshFavorites();
  };

  const handleRemoveFavorite = async (id: string) => {
    await invoke("remove_favorite", { id });
    refreshFavorites();
  };

  const handleClearFavorites = async () => {
    await invoke("clear_favorites");
    setFavorites([]);
  };

  const saveFavoriteNote = async (id: string, note: string) => {
    await invoke("set_clipboard_favorite_note", { id, note });
    setFavorites(current => current.map(entry =>
      entry.id === id ? { ...entry, note: note || undefined } : entry));
  };

  const handleSaveMarkdown = async (
    content: string,
    defaultFilename: string,
  ): Promise<"saved" | "cancelled"> => {
    const path = await dialogSave({
      filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
      defaultPath: defaultFilename,
    });
    if (!path) return "cancelled";
    await invoke("save_clipboard_markdown", { path, content });
    return "saved";
  };

  return (
    <div style={{ width: "100vw", height: "100vh", display: "flex", alignItems: "flex-end", justifyContent: "center", background: "transparent", boxSizing: "border-box" }}>
      <ClipboardPanel
        items={items}
        favorites={favorites}
        onCopyText={handleCopyText}
        onCopyImage={handleCopyImage}
        onClear={handleClear}
        onClose={() => getCurrentWindow().hide().catch(() => {})}
        onToggleFavorite={handleToggleFavorite}
        onRemoveFavorite={handleRemoveFavorite}
        onClearFavorites={handleClearFavorites}
        onSaveFavoriteNote={saveFavoriteNote}
        onSaveMarkdown={handleSaveMarkdown}
      />
    </div>
  );
}
