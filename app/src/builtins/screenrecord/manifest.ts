import type { BuiltinManifest } from "../types";

export const manifest = {
  id: "screenrecord",
  name: "录屏",
  description: "选择主屏或副屏录制，停止后保存视频",
  emoji: "⏺",
  window: { width: 520, height: 466, resizable: true, alwaysOnTop: true },
} as const satisfies BuiltinManifest;
