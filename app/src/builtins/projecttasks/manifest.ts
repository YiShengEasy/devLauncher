import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "projecttasks",
  name: trUi("项目任务", "Project Tasks"),
  description: trUi("按目录运行 npm 和 Runme 任务，查看收藏和终端输出", "Run npm and Runme tasks by folder, see favorites and output"),
  emoji: "RUN",
  window: { width: 1240, height: 800, resizable: true, alwaysOnTop: false },
};
