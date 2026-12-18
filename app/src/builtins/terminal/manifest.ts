import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "terminal",
  name: trUi("终端", "Terminal"),
  description: trUi("内置终端，支持命令执行与 SSH 会话", "Built-in terminal with SSH support"),
  emoji: "🖥️",
  window: { width: 860, height: 520, resizable: true, alwaysOnTop: false },
};
