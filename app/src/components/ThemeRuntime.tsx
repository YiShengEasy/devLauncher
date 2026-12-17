import { useEffect, type ReactNode } from "react";
import { applyTheme, watchThemeChanges } from "@/api/theme";
import { IconSkinContext } from "@/icons/iconSkin";
import { useKeyboardStore } from "@/store/useKeyboardStore";

const IS_TAURI_RUNTIME = Boolean(
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__,
);

export function ThemeRuntime({ load = true, children }: { load?: boolean; children: ReactNode }) {
  const skin = useKeyboardStore(state => state.theme.iconSkin);
  useEffect(() => {
    if (!IS_TAURI_RUNTIME) return;

    return watchThemeChanges(load, theme => {
      applyTheme(theme);
      // The main keyboard owns its config. Other webviews only need the theme.
      if (load) useKeyboardStore.setState({ theme });
    });
  }, [load]);

  return <IconSkinContext.Provider value={skin}>{children}</IconSkinContext.Provider>;
}
