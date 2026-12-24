import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const legacyRemoteNames = ["远程桌面", "Remote Desktop", "Codex 远程访问", "Codex 远程", "Codex Remote"];

export const manifest = {
  id: "remotedesk",
  name: trUi("远程办公", "Remote Office"),
  description: trUi("手机扫码远控、设备管理、文件互传与 Codex 会话", "Scan to control this computer, manage devices, transfer files and access Codex sessions"),
  keywords: [
    "远程桌面", "Desktop", "Codex 远程访问", "Codex Remote", "远程办公", "Remote Office", "远程访问", "扫码即远控", "扫码即远程", "手机扫码", "二维码", "QR",
    "Codex", "codexremote", "Codex 会话", "手机访问", "手机配对", "配对码", "手机远程",
    "手机互传", "文件互传", "Phone transfer", "File transfer", "Pair phones",
  ],
  emoji: "🖥️",
  window: { width: 800, height: 740, resizable: true, alwaysOnTop: false },
} as const satisfies BuiltinManifest;
