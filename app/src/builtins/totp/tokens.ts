import { t as trUi } from "../../i18n";
import { invoke } from "@tauri-apps/api/core";

export interface Token { id: string; name: string }
export interface Snapshot {
  revision: string;
  tokens: Token[];
}

export type Change =
  | { kind: "delete"; id: string }
  | { kind: "edit"; id: string; name: string; secret?: string }
  | { kind: "add"; name: string; secret: string };

export function formChange(token: Token | null, label: string, input: string): Change {
  const name = label.trim();
  if (!name) throw new Error(trUi("请输入令牌名称", "Enter a token name"));
  const secret = input.replace(/\s/g, "").toUpperCase();
  if (!secret && token) return { kind: "edit", id: token.id, name };
  if (!/^[A-Z2-7]{8,}=*$/.test(secret)) throw new Error(trUi("请输入有效的 Base32 密钥", "Enter a valid Base32 key"));
  return token ? { kind: "edit", id: token.id, name, secret } : { kind: "add", name, secret };
}

export function changeTokens(snapshot: Snapshot, change: Change) {
  return invoke<Snapshot>("change_totp_tokens", { revision: snapshot.revision, change });
}
