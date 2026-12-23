import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { copyCommand, loadCommands } from "./commands";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const call = vi.mocked(invoke);
const custom = {
  id: "custom-example", category: "linux", title: "Example", value: "echo example",
  priority: true, kind: "command", tags: [], detail: "", createdAt: "", updatedAt: "",
};

describe("island command previews", () => {
  beforeEach(() => { call.mockReset(); });

  it("interleaves ordered categories, including shortcuts, and limits the preview", async () => {
    call.mockResolvedValueOnce({ order: { linux: ["linux-tail", "linux-tail", "linux-ls"] } });
    const cards = await loadCommands();
    expect(call).toHaveBeenCalledWith("load_quickmemory_data");
    expect(cards).toHaveLength(12);
    expect(new Set(cards.map(item => item.id)).size).toBe(12);
    expect(cards[0]).toMatchObject({ id: "linux-tail", category: "Linux / Shell", custom: false });
    expect(new Set(cards.slice(0, 5).map(item => item.category)).size).toBe(5);
    expect(cards.some(item => item.kind === "shortcut")).toBe(true);
  });

  it("puts user highlights ahead of frequent copies and omits orphaned or blank commands", async () => {
    call.mockResolvedValueOnce({
      customItems: [custom, { ...custom, id: "empty", value: " " }, { ...custom, id: "orphan", category: "gone" }],
      copyCounts: { "git-diff": 20, "linux-ls": 3 },
    });
    const cards = await loadCommands();
    expect(cards.slice(0, 3).map(item => item.id)).toEqual(["custom-example", "git-diff", "linux-ls"]);
    expect(cards[0]).toMatchObject({ custom: true, priority: true, title: "Example" });
    expect(cards.filter(item => item.custom)).toHaveLength(1);
  });

  it("copies custom text without history and counts only successes without writing a snapshot", async () => {
    const data = { customItems: [{ ...custom, priority: false }], order: { linux: ["linux-ls", custom.id] } };
    call.mockResolvedValueOnce(data).mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce(data).mockResolvedValueOnce(undefined).mockResolvedValueOnce(data);
    const item = (await loadCommands()).find(card => card.custom)!;
    await expect(copyCommand(item)).rejects.toThrow("busy");
    expect(call).toHaveBeenLastCalledWith("set_clipboard_text", { text: custom.value, suppressHistory: true });
    expect((await loadCommands())[0].id).toBe("linux-ls");
    await copyCommand(item);
    expect((await loadCommands())[0].id).toBe(custom.id);
    expect(call.mock.calls.map(([name]) => name)).toEqual([
      "load_quickmemory_data", "set_clipboard_text", "load_quickmemory_data",
      "set_clipboard_text", "load_quickmemory_data",
    ]);
  });

  it("propagates load failures so the panel can offer a retry", async () => {
    call.mockRejectedValueOnce(new Error("unavailable"));
    await expect(loadCommands()).rejects.toThrow("unavailable");
  });
});
