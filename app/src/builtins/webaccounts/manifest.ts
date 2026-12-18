import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "webaccounts",
  name: trUi("网页账号", "Web Accounts"),
  description: trUi("在设置中管理登录页绑定、自动填入及 Chrome 扩展。", "Manage login bindings, autofill and Chrome extension in Settings."),
  keywords: ["网页账号说明", "自动填充", "Chrome 扩展", "Native Messaging Host"],
  emoji: "WEB",
  window: { width: 1160, height: 648, resizable: false },
};
