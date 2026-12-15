import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { copyCurrentCode, watchCodes } from "./clock";

const native = vi.hoisted(() => ({ isVisible: vi.fn(), isMinimized: vi.fn(), onFocusChanged: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => native }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("TOTP refresh", () => {
  let stop: () => void;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    native.isVisible.mockResolvedValue(true);
    native.isMinimized.mockResolvedValue(false);
    native.onFocusChanged.mockResolvedValue(vi.fn());
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  });
  afterEach(() => {
    stop?.();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("runs only while shown and regenerates once per time step", async () => {
    native.isVisible.mockResolvedValue(false);
    const generate = vi.fn(async (step: number) => ({ mock: String(step) }));
    const remaining = vi.fn();
    const update = vi.fn();
    stop = watchCodes(generate, update, remaining);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(generate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    native.isVisible.mockResolvedValue(true);
    native.onFocusChanged.mock.calls[0][0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(generate).toHaveBeenCalledExactlyOnceWith(1);
    expect(remaining).toHaveBeenLastCalledWith(29);
    await vi.advanceTimersByTimeAsync(28_999);
    expect(generate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(generate).toHaveBeenLastCalledWith(2);
    native.isMinimized.mockResolvedValue(true);
    window.dispatchEvent(new Event("blur"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(update).toHaveBeenLastCalledWith(null);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("discards late codes when hidden and refreshes on return", async () => {
    let complete!: (codes: Record<string, string>) => void;
    const generate = vi.fn().mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }))
      .mockResolvedValue({ mock: "222222" });
    const update = vi.fn();
    stop = watchCodes(generate, update, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    Object.assign(document, { hidden: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(90_000);
    expect(vi.getTimerCount()).toBe(0);
    Object.assign(document, { hidden: false });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    complete({ mock: "111111" });
    await vi.advanceTimersByTimeAsync(0);
    expect(update).toHaveBeenLastCalledWith({ step: 3, codes: { mock: "222222" } });
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("only copies a current six-digit code, bypassing clipboard history", async () => {
    const batch = { step: 0, codes: { mock: "012345", invalid: "------" } };
    expect(await copyCurrentCode(batch, "mock")).toBe(true);
    expect(await copyCurrentCode(batch, "invalid")).toBe(false);
    vi.setSystemTime(30_000);
    expect(await copyCurrentCode(batch, "mock")).toBe(false);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("set_clipboard_text", {
      text: "012345", suppressHistory: true,
    });
  });
});
