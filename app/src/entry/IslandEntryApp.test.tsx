import { invoke } from "@tauri-apps/api/core";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_FEATURES } from "@/builtins/catalog";
import { IconSkinContext } from "@/icons/iconSkin";
import { defaultIslandPreferences } from "./islandPreferences";
import { IslandDock } from "./IslandDock";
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

  it("places recent and saved after the eight applications and marks just the active shelf", () => {
    const html = renderToStaticMarkup(<IslandDock preferences={defaultIslandPreferences} edit={vi.fn()} remove={vi.fn()} view="saved"
      change={vi.fn()} activate={vi.fn()} pinned={false} />);
    expect(Array.from(html.matchAll(/data-kind="(.*?)"/g), m => m[1])).toEqual([
      "search", "clipboard", "filehub", "screenshot", "screenrecord", "totp",
      "quickmemory", "operations", "recent", "saved",
    ]);
    expect(html.match(/aria-expanded="true"/g)).toHaveLength(1);
    expect(html).toMatch(/data-kind="saved"[^>]*aria-expanded="true"/);
  });

  it.each(["minimal", "classic"] as const)("keeps every built-in on the %s island tile in both dock and preview", skin => {
    const tools = Object.keys(BUILTIN_FEATURES).map(kind => ({ id: kind, kind }));
    const preferences = { ...defaultIslandPreferences, items: [
      ...tools,
      { id: "docs", kind: "folder", action: { type: "folder" as const, name: "Docs", target: "/Docs" } },
    ] };
    for (const dock of [
      <IslandDock preferences={preferences} preview />,
      <IslandDock preferences={preferences} edit={vi.fn()} remove={vi.fn()} view={null}
        change={vi.fn()} activate={vi.fn()} pinned={false} />,
    ]) {
      const html = renderToStaticMarkup(<IconSkinContext.Provider value={skin}>{dock}</IconSkinContext.Provider>);
      expect(html.match(/data-artwork="true"/g)).toHaveLength(1);
      expect(html).toMatch(/data-kind="folder"[^>]*><span class="island-tile" data-artwork="true"/);
      for (const { kind } of tools) {
        const button = html.split(`data-kind="${kind}"`)[1].split("</button>")[0];
        expect(button).toContain('data-artwork="false"');
        expect(button).toContain(skin === "minimal" ? 'width="21"' : 'class="launcher-icon');
      }
    }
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

  it("honors a custom hover delay while keeping the top edge instant", async () => {
    controls.setHoverDelay(500);
    controls.hover(true, "native");
    await vi.advanceTimersByTimeAsync(499);
    expect(setExpanded).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(setExpanded).toHaveBeenCalledWith(true);
    await controls.resize(false);
    controls.hover(true, "edge");
    await vi.advanceTimersByTimeAsync(0);
    expect(setExpanded.mock.calls).toEqual([[true], [false], [true]]);
  });

  it("dispatches new shortcuts through the existing native actions", async () => {
    await controls.activate({ id: "one", kind: "calculator" });
    expect(invoke).toHaveBeenLastCalledWith("execute_action", { action: expect.objectContaining({ command: "calculator" }) });
    await controls.activate({ id: "two", kind: "workflow", action: { type: "workflow", name: "Test", workflowId: "build" } });
    expect(invoke).toHaveBeenLastCalledWith("run_workflow", { workflowId: "build" });
    await controls.activate({ id: "three", kind: "terminal" });
    expect(invoke).toHaveBeenLastCalledWith("toggle_terminal_window");
  });

  it("opens immediately at the edge and allows travel from a corner to the dock", async () => {
    controls.hover(true, "native");
    controls.hover(true, "edge");
    await vi.advanceTimersByTimeAsync(0);
    expect(setExpanded.mock.calls).toEqual([[true]]);
    controls.hover(false, "native");
    await vi.advanceTimersByTimeAsync(600);
    controls.hover(true, "native");
    await vi.advanceTimersByTimeAsync(800);
    expect(setExpanded.mock.calls).toEqual([[true]]);
    controls.hover(false, "native");
    await vi.advanceTimersByTimeAsync(160);
    expect(setExpanded.mock.calls).toEqual([[true], [false]]);
  });

  it("collapses after leaving the edge without entering the dock", async () => {
    controls.hover(true, "edge");
    await vi.advanceTimersByTimeAsync(0);
    controls.hover(false, "native");
    await vi.advanceTimersByTimeAsync(750);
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

  it("resizes the live shelf and keeps it open when pinned", async () => {
    controls.hover(true, "native");
    await vi.advanceTimersByTimeAsync(180);
    await controls.resize(true, 303);
    expect(invoke).toHaveBeenLastCalledWith("set_island_expanded", { expanded: true, height: 303 });
    await controls.pin(true, 303);
    controls.hover(false, "native");
    await vi.advanceTimersByTimeAsync(300);
    expect(invoke).toHaveBeenCalledTimes(2);
    await controls.resize(true, 334);
    expect(invoke).toHaveBeenLastCalledWith("set_island_expanded", { expanded: true, height: 334 });
    await controls.pin(false);
    expect(invoke).toHaveBeenLastCalledWith("set_island_expanded", { expanded: false });
  });

  it("supersedes queued shelf changes when the user closes the island", async () => {
    await controls.resize(true);
    void controls.resize(true, 303);
    void controls.resize(true, 334);
    await controls.resize(false);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(setExpanded.mock.calls).toEqual([[true], [false]]);
  });

  it("discards delayed events after window teardown", async () => {
    controls.hover(true);
    controls.dispose();
    await vi.advanceTimersByTimeAsync(500);
    expect(invoke).not.toHaveBeenCalled();
  });
});
