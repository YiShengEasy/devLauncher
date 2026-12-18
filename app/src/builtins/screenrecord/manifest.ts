import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest = {
  id: "screenrecord",
  name: trUi("录屏", "Screen Recording"),
  description: trUi("选择主屏或副屏录制，停止后保存视频", "Record a display and save the video"),
  emoji: "⏺",
  window: { width: 520, height: 466, resizable: true, alwaysOnTop: true },
} as const satisfies BuiltinManifest;
