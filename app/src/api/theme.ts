import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { normalizeTheme } from "./config";
import type { ThemeConfig } from "@/types/actions";

export const THEME_CONFIG_CHANGED_EVENT = "theme-config-changed";

function hexToRgba(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

export function applyTheme(theme: ThemeConfig): void {
  const root = document.documentElement;
  root.dataset.keyboardSkin = theme.keyboardSkin;
  const r = root.style;
  // Physical skins use opaque reading surfaces. Keep glass preferences for the original skin.
  if (theme.keyboardSkin !== "original") {
    for (const name of ["--theme-bg", "--theme-blur", "--theme-border", "--theme-bg-solid"]) {
      r.removeProperty(name);
    }
    return;
  }
  r.setProperty("--theme-bg", hexToRgba(theme.bgColor, theme.bgOpacity));
  r.setProperty("--theme-blur", `${theme.blurRadius}px`);
  r.setProperty("--theme-border", theme.borderColor);
  r.setProperty("--theme-bg-solid", theme.bgColor);
}

/** Subscribe first so a slow startup read cannot overwrite a newer settings event. */
export function watchThemeChanges(load: boolean, update: (theme: ThemeConfig) => void) {
  let disposed = false;
  let updated = false;
  const stop = listen<ThemeConfig>(THEME_CONFIG_CHANGED_EVENT, ({ payload }) => {
    updated = true;
    if (!disposed) update(normalizeTheme(payload));
  }).catch(error => console.warn("Theme subscription failed", error));
  if (load) void stop.then(async () => {
    if (disposed || updated) return;
    const config = await invoke<{ theme?: Partial<ThemeConfig> }>("load_config").catch(() => undefined);
    if (!disposed && !updated) update(normalizeTheme(config?.theme));
  });
  return () => {
    disposed = true;
    void stop.then(unlisten => unlisten?.());
  };
}
