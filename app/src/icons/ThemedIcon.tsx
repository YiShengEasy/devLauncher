import type { ReactElement } from "react";
import { useIconSkin } from "./iconSkin";
import { LauncherIcon, type LauncherIconProps } from "./LauncherIcon";

type ThemedIconProps = Omit<LauncherIconProps, "skin"> & { classic?: ReactElement };

/** Use the window's active skin, keeping a control's own classic glyph when provided. */
export function ThemedIcon({ classic, ...props }: ThemedIconProps) {
  const skin = useIconSkin();
  if (skin === "classic" && classic) return classic;
  return <LauncherIcon {...props} skin={skin} />;
}
