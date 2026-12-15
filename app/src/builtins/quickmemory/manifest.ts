import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "quickmemory",
  name: "命令速查",
  description: "开发常用命令与快捷键速查面板",
  keywords: ["快捷记忆", "快捷键速查"],
  emoji: "MEM",
  window: { width: 1040, height: 720, resizable: true, alwaysOnTop: false },
};
