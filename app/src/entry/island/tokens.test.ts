import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadTokens, requestTokenCode, tokenClock } from "./tokens";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const call = vi.mocked(invoke);
const row = { id: "a", title: "Demo", revision: "v1" };

describe("island token preview", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(29999); });
  afterEach(() => { vi.useRealTimers(); call.mockReset(); });

  it("requests labels only on hover and delegates copying to the native side", async () => {
    call.mockResolvedValueOnce({ tokens: [{ id: "a", name: "Demo" }], revision: "v1" });
    expect(await loadTokens()).toEqual([row]);
    expect(call).toHaveBeenCalledExactlyOnceWith("island_totp_tokens");
    call.mockResolvedValueOnce({ step: 0 });
    expect(await requestTokenCode(row, true)).toBeUndefined();
    expect(call).toHaveBeenLastCalledWith("island_totp_code", { id: "a", revision: "v1", copy: true });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("discards replies that cross a time step, including stale copy feedback", async () => {
    expect(tokenClock(29999)).toEqual({ step: 0, remaining: 1 });
    expect(tokenClock(30000)).toEqual({ step: 1, remaining: 30 });
    call.mockResolvedValueOnce({ step: 0, code: "000012" });
    const pending = requestTokenCode(row, false);
    vi.setSystemTime(30000);
    await expect(pending).rejects.toThrow("Expired");
    call.mockResolvedValueOnce({ step: 0 });
    await expect(requestTokenCode(row, true)).rejects.toThrow("Expired");
  });

  it("reveals only a valid current code on explicit request", async () => {
    call.mockResolvedValueOnce({ step: 0, code: "000012" });
    expect(await requestTokenCode(row, false)).toEqual({ id: "a", step: 0, code: "000012" });
    expect(call).toHaveBeenLastCalledWith("island_totp_code", { id: "a", revision: "v1", copy: false });
    call.mockResolvedValueOnce({ step: 0, code: "invalid" });
    await expect(requestTokenCode(row, false)).rejects.toThrow("Invalid");
  });
});
