import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest: BuiltinManifest = {
  id: "totp",
  name: trUi("令牌生成器", "Authenticator"),
  description: trUi("TOTP 两步验证码生成", "Generate TOTP codes"),
  emoji: "🔐",
  window: { width: 400, height: 560, resizable: true, alwaysOnTop: true },
};
