import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtimeRefresh } from "./runtimeRefresh";

const native = vi.hoisted(() => ({ isVisible: vi.fn(), isMinimized: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => native }));

describe("project workbench refresh", () => {
  let scheduler: ReturnType<typeof runtimeRefresh>;
  const refresh = vi.fn(async (_full: boolean) => {});
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("document", Object.assign(new EventTarget(), { hasFocus: vi.fn(() => true), hidden: false }));
    native.isVisible.mockResolvedValue(true);
    native.isMinimized.mockResolvedValue(false);
    scheduler = runtimeRefresh(refresh);
  });
  afterEach(() => {
    scheduler.stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("suspends hidden and minimized native windows until focus returns", async () => {
    native.isVisible.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(60000);
    scheduler.activity();
    await vi.advanceTimersByTimeAsync(500);
    expect(native.isVisible).toHaveBeenCalledTimes(1);
    native.isVisible.mockResolvedValue(true);
    native.isMinimized.mockResolvedValue(true);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(60000);
    expect(refresh).not.toHaveBeenCalled();
    native.isMinimized.mockResolvedValue(false);
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(100);
    expect(refresh.mock.calls).toEqual([[true]]);
  });

  it("does not starve updates while a long workflow emits events", async () => {
    await vi.advanceTimersByTimeAsync(1);
    for (let i = 0; i < 5; i++) {
      scheduler.activity();
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(refresh.mock.calls).toEqual([[true], [false]]);
  });

  it("merges event bursts behind one active probe and preserves catalog changes", async () => {
    let release!: () => void;
    refresh.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(1);
    scheduler.sync();
    for (let i = 0; i < 50; i++) scheduler.activity();
    await vi.advanceTimersByTimeAsync(10000);
    expect(refresh).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(200);
    expect(refresh.mock.calls).toEqual([[true], [true]]);
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(20000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("keeps visible idle workbenches current with fewer probes", async () => {
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(14999);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    scheduler.activity();
    await vi.advanceTimersByTimeAsync(151);
    expect(refresh.mock.calls).toEqual([[true], [false], [false]]);
  });
});
