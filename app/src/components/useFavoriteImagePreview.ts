import { useEffect, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isMacPlatform } from "@/platform/shortcuts";

export function createFavoriteImagePreview(display: (id: string | null) => Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: string | null = null;

  function dismiss() {
    clearTimeout(timer);
    if (active === null) return false;
    active = null;
    void display(null).catch(() => {});
    return true;
  }

  function hover(id: string) {
    dismiss();
    timer = setTimeout(() => {
      active = id;
      void display(id).catch(() => {
        if (active === id) active = null;
      });
    }, 180);
  }

  return { hover, dismiss };
}

export function useFavoriteImagePreview(favoritesTab: boolean) {
  const enabled = favoritesTab && isMacPlatform();
  const preview = useMemo(() => createFavoriteImagePreview(
    id => invoke<void>("preview_clipboard_favorite", { id }),
  ), []);

  useEffect(() => {
    if (!enabled) return;
    const { dismiss } = preview;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !dismiss()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("blur", dismiss);
    window.addEventListener("pagehide", dismiss);
    document.addEventListener("visibilitychange", dismiss);
    return () => {
      dismiss();
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("pagehide", dismiss);
      document.removeEventListener("visibilitychange", dismiss);
    };
  }, [enabled, preview]);

  return enabled ? preview : undefined;
}
