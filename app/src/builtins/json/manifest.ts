import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "json",
  name: trUi("JSON 助手", "JSON Tools"),
  description: trUi("格式化、转义/去转义、生成 OpenAI 文档", "Format, escape, unescape and generate OpenAI docs"),
  emoji: "{ }",
  window: { width: 700, height: 620, resizable: true, alwaysOnTop: true },
};
