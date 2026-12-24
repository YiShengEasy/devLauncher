import { useEffect } from "react";
import { loadConfig } from "@/api/config";
import { activePageKey, savedBindingKey } from "@/launcher/keyBinding";
import { useKeyboardStore } from "./useKeyboardStore";

// Only share a page index and a revision. Keyboard contents stay in the
// config file, including when the main webview is hidden during the edit.
export function useSearchBindings(page: number) {
  useEffect(() => {
    localStorage.setItem(activePageKey, String(page));
  }, [page]);

  useEffect(() => {
    const refresh = async () => {
      const before = useKeyboardStore.getState().config;
      if (!before || !(Number(localStorage.getItem(savedBindingKey)) > (before.revision ?? 0))) return;
      try {
        const saved = await loadConfig();
        useKeyboardStore.setState(state => {
          if (state.config !== before || (saved.revision ?? 0) <= (before.revision ?? 0)) return state;
          return {
            config: saved,
            theme: saved.theme ?? state.theme,
            activePageIndex: Math.min(state.activePageIndex, Math.max(0, saved.pages.length - 1)),
          };
        });
      } catch (error) {
        console.warn("Keyboard refresh failed", error);
      }
    };
    const changed = (event: StorageEvent) => {
      if (event.key === savedBindingKey) void refresh();
    };
    window.addEventListener("storage", changed);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("storage", changed);
      window.removeEventListener("focus", refresh);
    };
  }, []);
}
