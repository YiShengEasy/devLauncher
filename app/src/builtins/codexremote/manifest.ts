import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest = {
  id: "codexremote",
  name: trUi("Codex 远程访问", "Codex Remote"),
  description: trUi("手机配对、文件互传、Codex 会话和 FRP 状态", "Pair phones, transfer files, view Codex chats and FRP status"),
  keywords: ["Codex Remote", "手机访问", "扫码", "二维码", "配对码", "QR", "手机远程", "手机互传", "文件互传", "Phone transfer", "File transfer", "WorkBuddy"],
  emoji: ">_",
  window: { width: 800, height: 680, resizable: true, alwaysOnTop: false },
} as const satisfies BuiltinManifest;
