import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "filehub",
  name: trUi("文件库", "File Library"),
  description: trUi("收纳、暂存、查找最近生成的文件和项目资料", "Organize, stage and find recent files and project assets"),
  keywords: ["文件收纳", trUi("归档", "Archive"), trUi("暂存区", "Staging"), "file hub", "files"],
  emoji: "FILE",
  window: { width: 1060, height: 698, resizable: true, alwaysOnTop: false },
};
