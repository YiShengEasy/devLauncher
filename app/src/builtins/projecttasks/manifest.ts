import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "projecttasks",
  name: "项目任务",
  description: "按目录运行 npm 和 Runme 任务，查看收藏和终端输出",
  emoji: "RUN",
  window: { width: 1240, height: 800, resizable: true, alwaysOnTop: false },
};
