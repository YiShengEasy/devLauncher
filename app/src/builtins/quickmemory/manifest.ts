import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "quickmemory",
  name: trUi("命令速查", "Command Reference"),
  description: trUi("开发常用命令与快捷键速查面板", "Quick reference for developer commands and shortcuts"),
  keywords: ["快捷记忆", "快捷键速查"],
  emoji: "MEM",
  window: { width: 1040, height: 720, resizable: true, alwaysOnTop: false },
};
