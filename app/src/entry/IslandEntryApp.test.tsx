import { invoke } from "@tauri-apps/api/core";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import IslandEntryApp, { createIslandControls, islandShortcuts } from "./IslandEntryApp";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("Mac island entry", () => {
  const setExpanded = vi.fn();
  const setError = vi.fn();
  let controls: ReturnType<typeof createIslandControls>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(invoke).mockResolvedValue(undefined);
    controls = createIslandControls(setExpanded, setError);
  });

  afterEach(() => {
    controls.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("opens the keyboard immediately and cancels a pending hover", async () => {
    const html = renderToStaticMarkup(<IslandEntryApp />);
    expect(html).toContain('aria-label="打开虚拟键盘"');
    expect(html).toContain('aria-expanded="false"');
    controls.hover(true);
    await controls.activate();
    await vi.advanceTimersByTimeAsync(500);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("control_main_window", { action: "show" });
  });

  it("ignores a passing pointer and tolerates a brief exit while expanded", async () => {
    controls.hover(true);
    await vi.advanceTimersByTimeAsync(120);
    controls.hover(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(invoke).not.toHaveBeenCalled();
    controls.hover(true);
    await vi.advanceTimersByTimeAsync(180);
    controls.hover(false);
    await vi.advanceTimersByTimeAsync(100);
    controls.hover(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("set_island_expanded", { expanded: true });
    controls.hover(false);
    await vi.advanceTimersByTimeAsync(160);
    expect(invoke).toHaveBeenLastCalledWith("set_island_expanded", { expanded: false });
    expect(setExpanded.mock.calls).toEqual([[true], [false]]);
  });

  it("keeps the native hover active across the menu bar and ignores stale web events", async () => {
    controls.hover(true, "native");
    await vi.advanceTimersByTimeAsync(100);
    controls.hover(false);
    await vi.advanceTimersByTimeAsync(80);
    expect(setExpanded).toHaveBeenLastCalledWith(true);
    controls.hover(false, "native");
    controls.hover(true);
    await vi.advanceTimersByTimeAsync(160);
    expect(setExpanded.mock.calls).toEqual([[true], [false]]);
  });

  it("does not restart the delay on movement or reopen after a click until reentry", async () => {
    controls.hover(true);
    await vi.advanceTimersByTimeAsync(100);
    controls.hover(true);
    await vi.advanceTimersByTimeAsync(80);
    await controls.activate();
    controls.hover(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(setExpanded.mock.calls).toEqual([[true], [false]]);
    controls.hover(false);
    controls.hover(true);
    await vi.advanceTimersByTimeAsync(180);
    expect(setExpanded).toHaveBeenLastCalledWith(true);
  });

  it("accepts a new web hover when the clicked action disappears without a leave event", async () => {
    controls.hover(true);
    await vi.advanceTimersByTimeAsync(180);
    await controls.activate(islandShortcuts.find(action => action.label === "录屏"));
    controls.hover(true);
    await vi.advanceTimersByTimeAsync(180);
    expect(setExpanded.mock.calls).toEqual([[true], [false], [true]]);
  });

  it("serializes window changes when clicked during expansion", async () => {
    let finish!: () => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const expanding = controls.resize(true);
    await Promise.resolve();
    await controls.activate();
    expect(invoke).toHaveBeenLastCalledWith("control_main_window", { action: "show" });
    finish();
    await expanding;
    await controls.resize(false);
    expect(invoke).toHaveBeenLastCalledWith("set_island_expanded", { expanded: false });
    expect(setExpanded).toHaveBeenLastCalledWith(false);
  });

  it("routes all seven tools and collapses before opening capture controls", async () => {
    for (const shortcut of islandShortcuts) {
      await controls.resize(true);
      await controls.activate(shortcut);
      await controls.resize(false);
    }
    const commands = vi.mocked(invoke).mock.calls.map(([command]) => command);
    expect(commands.filter(command => command !== "set_island_expanded")).toEqual([
      "show_search_window", "show_clipboard_window", "show_screenshot_window",
      "toggle_screenrecord_window", "toggle_totp_window", "show_quickmemory_window", "show_operations_window",
    ]);
    for (const command of ["show_screenshot_window", "toggle_screenrecord_window"]) {
      expect(vi.mocked(invoke).mock.calls[commands.indexOf(command) - 1])
        .toEqual(["set_island_expanded", { expanded: false }]);
    }
  });

  it("recovers from a failed resize and clears an action error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(invoke).mockRejectedValueOnce(new Error("resize"));
    await controls.resize(true);
    expect(setError).toHaveBeenLastCalledWith("展开失败");
    await controls.resize(true);
    expect(setExpanded).toHaveBeenCalledWith(true);
    await controls.resize(false);
    vi.mocked(invoke).mockRejectedValueOnce(new Error("keyboard"));
    await controls.activate();
    expect(setError).toHaveBeenLastCalledWith("键盘打开失败");
    await vi.advanceTimersByTimeAsync(2200);
    expect(setError).toHaveBeenLastCalledWith("");
  });

  it("discards delayed events after window teardown", async () => {
    controls.hover(true);
    controls.dispose();
    await vi.advanceTimersByTimeAsync(500);
    expect(invoke).not.toHaveBeenCalled();
  });
});
