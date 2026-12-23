import { invoke } from "@tauri-apps/api/core";
import type { Snapshot } from "@/builtins/totp/tokens";

export type TokenCard = { id: string; title: string; revision: string };

export async function loadTokens(): Promise<TokenCard[]> {
  const { tokens, revision } = await invoke<Snapshot>("island_totp_tokens");
  return tokens.map(({ id, name }) => ({ id, title: name, revision }));
}

export function tokenClock(now: number) {
  return { step: Math.floor(now / 30000), remaining: 30 - Math.floor(now / 1000) % 30 };
}

export async function requestTokenCode({ id, revision }: TokenCard, copy: boolean) {
  const result = await invoke<{ step: number; code?: string }>("island_totp_code", { id, revision, copy });
  if (result.step !== tokenClock(Date.now()).step) throw new Error("Expired code");
  if (copy) return;
  if (!result.code || !/^\d{6}$/.test(result.code)) throw new Error("Invalid code");
  return { id, step: result.step, code: result.code };
}
