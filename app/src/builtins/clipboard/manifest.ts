import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "clipboard",
  name: "剪切板历史",
  description: "打开剪切板历史记录，一键粘贴",
  keywords: ["剪贴板", "粘贴板"],
  emoji: "📋",
  window: { width: 520, height: 680, resizable: false, alwaysOnTop: true },
};
