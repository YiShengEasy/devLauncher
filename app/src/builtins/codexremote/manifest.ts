import type { BuiltinManifest } from "../types";

export const manifest = {
  id: "codexremote",
  name: "Codex 远程访问",
  description: "查看手机配对二维码、FRP 状态和已授权设备",
  keywords: ["Codex Remote", "手机访问", "扫码", "配对码", "QR"],
  emoji: ">_",
  window: { width: 800, height: 680, resizable: true, alwaysOnTop: false },
} as const satisfies BuiltinManifest;
