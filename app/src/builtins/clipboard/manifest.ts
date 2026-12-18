import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "clipboard",
  name: trUi("剪切板历史", "Clipboard History"),
  description: trUi("打开剪切板历史记录，一键粘贴", "Browse clipboard history and paste in one click"),
  keywords: ["剪贴板", "粘贴板"],
  emoji: "📋",
  window: { width: 520, height: 680, resizable: false, alwaysOnTop: true },
};
