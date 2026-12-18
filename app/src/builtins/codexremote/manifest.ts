import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest = {
  id: "codexremote",
  name: trUi("Codex 远程访问", "Codex Remote"),
  description: trUi("查看手机配对二维码、FRP 状态和已授权设备", "View pairing QR code, FRP status and authorized devices"),
  keywords: ["Codex Remote", "手机访问", "扫码", "配对码", "QR"],
  emoji: ">_",
  window: { width: 800, height: 680, resizable: true, alwaysOnTop: false },
} as const satisfies BuiltinManifest;
