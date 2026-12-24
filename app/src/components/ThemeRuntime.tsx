import { useEffect, useLayoutEffect, type ReactNode } from "react";
import { applyTheme, watchThemeChanges } from "@/api/theme";
import { IconSkinContext } from "@/icons/iconSkin";
import { useKeyboardStore } from "@/store/useKeyboardStore";

const IS_TAURI_RUNTIME = Boolean(
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__,
);

export function ThemeRuntime({ load = true, children }: { load?: boolean; children: ReactNode }) {
  const theme = useKeyboardStore(state => state.theme);
  useLayoutEffect(() => applyTheme(theme), [theme]);

  useEffect(() => {
    // The main keyboard owns its config and applies optimistic edits immediately.
    if (!IS_TAURI_RUNTIME || !load) return;
    return watchThemeChanges(load, next => useKeyboardStore.setState({ theme: next }));
  }, [load]);

  return <IconSkinContext.Provider value={theme.iconSkin}>{children}</IconSkinContext.Provider>;
}
