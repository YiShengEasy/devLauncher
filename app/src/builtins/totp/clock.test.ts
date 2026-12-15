import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { copyCurrentCode, watchCodes, type CodeBatch } from "./clock";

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
    const generate = vi.fn(async () => ({ step: Math.floor(Date.now() / 30_000), codes: { mock: "112233" } }));
    const remaining = vi.fn();
    const update = vi.fn();
    const hide = vi.fn();
    stop = watchCodes(generate, update, remaining, vi.fn(), hide);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(generate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    native.isVisible.mockResolvedValue(true);
    native.onFocusChanged.mock.calls[0][0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenLastCalledWith({ step: 1, codes: { mock: "112233" } });
    expect(remaining).toHaveBeenLastCalledWith(29);
    await vi.advanceTimersByTimeAsync(28_999);
    expect(generate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith({ step: 2, codes: { mock: "112233" } });
    hide.mockClear();
    native.isMinimized.mockResolvedValue(true);
    window.dispatchEvent(new Event("blur"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(update).toHaveBeenLastCalledWith(null);
    expect(hide).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("discards late codes when hidden and refreshes on return", async () => {
    let complete!: (batch: CodeBatch) => void;
    const generate = vi.fn().mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }))
      .mockResolvedValue({ step: 3, codes: { mock: "222222" } });
    const update = vi.fn();
    stop = watchCodes(generate, update, vi.fn(), vi.fn(), vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    Object.assign(document, { hidden: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(90_000);
    expect(vi.getTimerCount()).toBe(0);
    Object.assign(document, { hidden: false });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    complete({ step: 0, codes: { mock: "111111" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(update).toHaveBeenLastCalledWith({ step: 3, codes: { mock: "222222" } });
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never labels an old native result with the current time step", async () => {
    const update = vi.fn();
    const error = vi.fn();
    const generate = vi.fn().mockResolvedValue({ step: -1, codes: { mock: "111111" } });
    stop = watchCodes(generate, update, vi.fn(), error, vi.fn());
    await vi.advanceTimersByTimeAsync(50);
    expect(update).toHaveBeenLastCalledWith(null);
    expect(error).toHaveBeenCalledOnce();
  });

  it("does not retry a failed read on every tick or window focus", async () => {
    const generate = vi.fn().mockRejectedValue("read error");
    const error = vi.fn();
    stop = watchCodes(generate, vi.fn(), vi.fn(), error, vi.fn());
    await vi.advanceTimersByTimeAsync(30_000);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(generate).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith("read error");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never starts overlapping native reads if a request crosses the step boundary", async () => {
    let release!: (result: CodeBatch) => void;
    const generate = vi.fn().mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValue({ step: 1, codes: { mock: "222222" } });
    const update = vi.fn();
    stop = watchCodes(generate, update, vi.fn(), vi.fn(), vi.fn());
    await vi.advanceTimersByTimeAsync(31_000);
    expect(generate).toHaveBeenCalledOnce();
    release({ step: 0, codes: { mock: "111111" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(update).toHaveBeenLastCalledWith(null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(update).toHaveBeenLastCalledWith({ step: 1, codes: { mock: "222222" } });
  });

  it("clears a hidden edit form even when code generation is disabled", async () => {
    const hide = vi.fn();
    stop = watchCodes(null, vi.fn(), vi.fn(), vi.fn(), hide);
    await vi.advanceTimersByTimeAsync(0);
    native.isVisible.mockResolvedValue(false);
    native.onFocusChanged.mock.calls[0][0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(hide).toHaveBeenCalledOnce();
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
