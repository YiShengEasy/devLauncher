import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "webaccounts",
  name: "网页账号说明",
  description: "查看 Chrome 扩展安装与账号自动填入说明。管理账号请前往设置中的网页账号。",
  keywords: ["网页账号", "自动填充", "Chrome 扩展", "Native Messaging Host"],
  emoji: "WEB",
  window: { width: 560, height: 620, resizable: true, alwaysOnTop: true },
};
