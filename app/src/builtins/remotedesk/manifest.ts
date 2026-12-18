import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "remotedesk",
  name: trUi("远程桌面", "Remote Desktop"),
  description: trUi("手机扫码、电脑浏览器远控与 RDP 连接", "Connect by QR, browser or RDP"),
  emoji: "🖥️",
  window: { width: 580, height: 660, resizable: true, alwaysOnTop: true },
};
