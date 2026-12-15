import { PhysicalPosition } from "@tauri-apps/api/dpi";
import { invoke } from "@tauri-apps/api/core";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIslandControls } from "./IslandEntryApp";
import { createFileTransfers, FileTransferPanel, modeAt, type FilePanel } from "./IslandEntryApp.files";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const position = (x: number, y = 48) => new PhysicalPosition(x, y);
const paths = ["/tmp/hello world.pdf", "/tmp/记录.md"];
const result = { ids: [1, 2], message: "已收录", errors: [], undo: "batch" };

describe("island file transfers", () => {
  const render = vi.fn<(panel: FilePanel | null) => void>();
  const pin = vi.fn<(active: boolean) => void>();
  let files: ReturnType<typeof createFileTransfers>;

  beforeEach(() => {
    vi.useFakeTimers();
    files = createFileTransfers(render, pin);
  });

  afterEach(() => {
    files.dispose();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it("archives direct compact and header drops and resolves expanded targets in macOS points", () => {
    expect(modeAt(position(78, 18), 92)).toBe("archive");
    expect(modeAt(position(355, 18), 490)).toBe("archive");
    for (const width of [360, 490]) {
      expect([1, 3, 5, 7].map(n => modeAt(position(width * n / 8), width)))
        .toEqual(["archive", "favorite", "project", "temporary"]);
    }
  });

  it.each([360, 490])("keeps the highlighted target and release hint in sync at %i px", async width => {
    await files.handle({ type: "enter", paths, position: position(40, 3) }, 92);
    const check = (label: string, hint: string) => {
      const panel = render.mock.calls.at(-1)?.[0];
      if (!panel) throw new Error("Expected a visible file panel");
      const html = renderToStaticMarkup(createElement(FileTransferPanel, { panel, transfers: files, open: vi.fn() }));
      expect(html.match(/data-selected="true"/g)).toHaveLength(1);
      expect(html.match(/data-selected="true">(.*?)<\/div>/)?.[1]).toContain(label);
      expect(html.match(/role="status"(.*?)<\/div>/)?.[1]).toContain(hint);
      expect(html).toContain("默认 · 复制分类");
    };
    check("智能归档", "松开以智能归档");
    await files.handle({ type: "over", position: position(width / 4, 24) }, width);
    check("常用文件", "松开以收藏原件");
    await files.handle({ type: "over", position: position(width / 2) }, width);
    check("项目资料", "松开后选择项目");
    await files.handle({ type: "over", position: position(width * 3 / 4) }, width);
    check("暂存区", "松开以暂存原件");
    await files.handle({ type: "over", position: position(width * 3 / 4, 23.9) }, width);
    check("智能归档", "松开以智能归档");
  });

  it("pins the island through native hover changes until drag cancellation", async () => {
    const expanded = vi.fn();
    const controls = createIslandControls(expanded, vi.fn());
    files = createFileTransfers(render, controls.pin);
    controls.hover(true, "native");
    await files.handle({ type: "enter", paths, position: position(40, 3) }, 92);
    await files.handle({ type: "over", position: position(470) }, 490);
    expect(render).toHaveBeenLastCalledWith({ type: "drag", count: 2, mode: "temporary" });
    controls.hover(false, "native");
    await controls.resize(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(expanded.mock.calls).toEqual([[true]]);
    await files.handle({ type: "leave" }, 490);
    await vi.advanceTimersByTimeAsync(400);
    expect(expanded.mock.calls).toEqual([[true], [false]]);
    expect(invoke).not.toHaveBeenCalledWith("hub_import", expect.anything());
    controls.dispose();
  });

  it.each([[10, "archive"], [200, "favorite"], [450, "temporary"]] as const)(
    "imports multiple files at x=%d as %s and undoes once",
    async (x, mode) => {
      vi.mocked(invoke).mockResolvedValueOnce(result);
      await files.handle({ type: "drop", paths, position: position(x) }, 490);
      expect(invoke).toHaveBeenCalledExactlyOnceWith("hub_import", { paths, mode, project: "" });
      await files.handle({ type: "leave" }, 490);
      expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ type: "result", undo: "batch" }));
      await Promise.all([files.undo(), files.undo()]);
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(invoke).toHaveBeenLastCalledWith("hub_undo", { token: "batch" });
      await vi.advanceTimersByTimeAsync(3000);
      expect(pin.mock.calls).toEqual([[true], [false]]);
    },
  );

  it("delays project import until an existing project is chosen", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ projects: ["SL"] }).mockResolvedValueOnce(result);
    await files.handle({ type: "drop", paths, position: position(300) }, 490);
    await files.select("unlisted");
    expect(invoke).toHaveBeenCalledExactlyOnceWith("hub_state");
    await files.select("SL");
    expect(invoke).toHaveBeenLastCalledWith("hub_import", { paths, mode: "project", project: "SL" });
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ view: "project:SL" }));
  });

  it("restores the undo action if a following drag leaves without dropping", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(result);
    await files.handle({ type: "drop", paths, position: position(30) }, 490);
    await files.handle({ type: "enter", paths, position: position(450) }, 490);
    await files.handle({ type: "leave" }, 490);
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ view: "archive", undo: "batch" }));
  });

  it("reports a second batch dropped onto a busy panel without importing it silently", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(result);
    const first = files.handle({ type: "drop", paths, position: position(200) }, 490);
    await files.handle({ type: "drop", paths, position: position(40) }, 490);
    await first;
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({
      view: "favorite", error: expect.stringContaining("另有 2 个文件未收录"),
    }));
  });

  it("keeps partial errors and undo visible, discards late results after teardown", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ ...result, errors: ["不可读"] });
    await files.handle({ type: "drop", paths, position: position(40) }, 490);
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ error: "不可读", undo: "batch" }));
    const pending = files.undo();
    files.dispose();
    await pending;
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ type: "saving" }));
  });
});
