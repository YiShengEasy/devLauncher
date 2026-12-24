import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "screenshotai",
  name: trUi("截图问题报告", "Screenshot Report"),
  description: trUi("选择截图插件保存的截图，整理编号说明、上下文并生成 AI Prompt", "Turn screenshots, notes and context into AI prompts"),
  emoji: "AI",
  window: { width: 1180, height: 720, resizable: true, alwaysOnTop: true },
};
