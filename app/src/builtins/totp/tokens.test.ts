import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { changeTokens, formChange, type Snapshot } from "./tokens";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const token = { id: "example", name: "Demo" };
const state: Snapshot = { revision: "a", tokens: [token] };

describe("TOTP storage contract", () => {
  beforeEach(() => vi.resetAllMocks());

  it("preserves the key on a rename, submitting only the requested change and revision", async () => {
    const edit = formChange(token, " New name ", "");
    await changeTokens(state, edit);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("change_totp_tokens", {
      revision: "a", change: { kind: "edit", id: "example", name: "New name" },
    });
  });

  it("requires a secret on creation and normalizes typed keys", () => {
    expect(() => formChange(null, "Demo", "")).toThrow();
    expect(() => formChange(token, "", "test")).toThrow();
    expect(() => formChange(token, "Demo", "01234567")).toThrow();
    expect(formChange(null, "Demo", "abcd 2345")).toEqual({ kind: "add", name: "Demo", secret: "ABCD2345" });
  });

  it("uses the restored revision when deleting a synced token", async () => {
    const restored = { revision: "cloud", tokens: [token] };
    vi.mocked(invoke).mockResolvedValueOnce({ revision: "next", tokens: [] });
    await expect(changeTokens(restored, { kind: "delete", id: token.id }))
      .resolves.toEqual({ revision: "next", tokens: [] });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("change_totp_tokens", {
      revision: "cloud", change: { kind: "delete", id: token.id },
    });
  });

  it("keeps the current snapshot when a write fails", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("denied"));
    await expect(changeTokens(state, { kind: "delete", id: "example" })).rejects.toThrow("denied");
    expect(state.tokens).toEqual([token]);
  });
});
