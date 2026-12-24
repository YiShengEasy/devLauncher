import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "screenshot",
  name: trUi("截图", "Screenshot"),
  description: trUi("全屏截图，区域选择，标注工具", "Capture and annotate screens or regions"),
  emoji: "📸",
  window: { width: 1280, height: 800, resizable: false, alwaysOnTop: true },
};
