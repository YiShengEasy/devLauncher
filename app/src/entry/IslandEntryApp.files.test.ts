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
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    files = createFileTransfers(render, pin);
  });

  afterEach(() => {
    files.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it("archives direct compact and header drops and resolves expanded targets in macOS points", () => {
    expect(modeAt(position(595, 105), 640)).toBe("temporary");
    expect(modeAt(position(78, 18), 92)).toBe("archive");
    expect(modeAt(position(355, 18), 490)).toBe("archive");
    for (const width of [360, 490, 640]) {
      expect([1, 3, 5, 7].map(n => modeAt(position(width * n / 8), width)))
        .toEqual(["archive", "favorite", "project", "temporary"]);
    }
  });

  it.each([1, 1.25, 1.5, 2])("converts WebView2 pixels for all drag phases at %sx", async scale => {
    vi.stubGlobal("navigator", { platform: "Win32" });
    vi.stubGlobal("devicePixelRatio", scale);
    const batch = ["C:\\Docs\\first.pdf", "\\\\host\\docs\\second.png"];
    await files.handle({ type: "enter", paths: batch, position: position(280 * scale, 88 * scale) }, 640);
    expect(render.mock.lastCall?.[0]).toMatchObject({ mode: "favorite" });
    await files.handle({ type: "over", position: position(480 * scale, 88 * scale) }, 640);
    expect(render.mock.lastCall?.[0]).toMatchObject({ mode: "temporary" });
    vi.mocked(invoke).mockResolvedValueOnce(result);
    await files.handle({ type: "drop", paths: batch, position: position(480 * scale, 88 * scale) }, 640);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("hub_import", { paths: batch, mode: "temporary", project: "" });
    expect(render.mock.lastCall?.[0]).toMatchObject({ summary: "first.pdf  ·  second.png" });
  });

  it.each([
    ["C:\\repo\\.env.local", "C:\\repo"],
    ["C:\\.env", "C:\\"],
    ["\\\\server\\share\\.env.sample", "\\\\server\\share"],
    ["D:/nested/project/.ENV", "D:/nested/project"],
  ])("routes Windows environment files by containing directory only: %s", async (path, folder) => {
    vi.stubGlobal("navigator", { platform: "Win32" });
    await files.handle({ type: "enter", paths: [path], position: position(40) }, 640);
    expect(render.mock.lastCall?.[0]).toMatchObject({ folder: true });
    await files.handle({ type: "drop", paths: [path], position: position(40) }, 640);
    expect(invoke).not.toHaveBeenCalled();
    expect(render.mock.lastCall?.[0]).toMatchObject({ type: "result", folder });
  });

  it("only offers available Windows file and directory actions", async () => {
    vi.stubGlobal("navigator", { platform: "Win32" });
    const path = "C:\\private\\photo.png";
    vi.mocked(invoke).mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce({ ...result, ids: [42] });
    await files.handle({ type: "enter", paths: [path], position: position(40) }, 640);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("island_folder", { path });
    expect(render.mock.lastCall?.[0]).toMatchObject({ name: "photo.png" });
    await files.handle({ type: "drop", paths: [path], position: position(40) }, 640);
    const markup = () => renderToStaticMarkup(createElement(FileTransferPanel, {
      panel: render.mock.lastCall![0]!, transfers: files, open: vi.fn(),
    }));
    expect(markup()).toContain("复制文件");
    expect(markup()).toContain("复制图片文字");
    expect(markup()).not.toMatch(/预览|转 JPG|压缩为 JPG|发送到手机|private/);
    vi.mocked(invoke).mockResolvedValueOnce(true);
    await files.handle({ type: "drop", paths: ["C:\\project\\"], position: position(40) }, 640);
    expect(markup()).toContain("文件资源管理器");
    expect(markup()).not.toMatch(/Finder|VS Code|Cursor|终端/);
  });

  it.each([360, 490, 640])("keeps the highlighted target and release hint in sync at %i px", async width => {
    await files.handle({ type: "enter", paths, position: position(40, 3) }, 92);
    const check = (label: string, hint: string) => {
      const panel = render.mock.calls.at(-1)?.[0];
      if (!panel) throw new Error("Expected a visible file panel");
      const html = renderToStaticMarkup(createElement(FileTransferPanel, { panel, transfers: files, open: vi.fn() }));
      expect(html.match(/data-selected="true"/g)).toHaveLength(1);
      expect(html.match(/data-selected="true">(.*?)<\/div>/)?.[1]).toContain(label);
      expect(html.match(/role="status"(.*?)<\/div>/)?.[1]).toContain(hint);
      expect(html).toContain("自动识别 · 优先引用");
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

  it.each([[10, "reference"], [200, "favorite"], [450, "temporary"]] as const)(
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
    expect(invoke).toHaveBeenLastCalledWith("hub_import", { paths, mode: "reference", project: "SL" });
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ view: "project:SL" }));
  });

  it.each([[7, 168], [12, 220], [18, 272], [73, 272]])("keeps all %i projects reachable and restores the panel height on selection", async (count, height) => {
    const projects = Array.from({ length: count }, (_, i) => "Workspace " + (i + 1));
    vi.mocked(invoke).mockResolvedValueOnce({ projects }).mockResolvedValueOnce(result);
    await files.handle({ type: "drop", paths, position: position(300) }, 490);
    expect(pin).toHaveBeenLastCalledWith(true, height);
    const panel = render.mock.lastCall![0]!;
    const html = renderToStaticMarkup(createElement(FileTransferPanel, { panel, transfers: files, open: vi.fn() }));
    expect(html.match(/title="Workspace /g)).toHaveLength(count);
    expect(html.includes("下一组项目")).toBe(count > 18);
    const project = projects[count - 1];
    await files.select(project);
    expect(invoke).toHaveBeenLastCalledWith("hub_import", { paths, mode: "reference", project });
    expect(pin).toHaveBeenLastCalledWith(true, 116);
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

  it("routes .env files by directory without copying their contents", async () => {
    await files.handle({ type:"drop",paths:["/tmp/shop/.env.local"],position:position(30) },490);
    expect(invoke).not.toHaveBeenCalled();
    expect(render.mock.lastCall![0]).toMatchObject({type:"result",folder:"/tmp/shop"});
  });

  it("offers directory actions without importing or opening on drop", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(true);
    await files.handle({ type: "drop", paths: ["/tmp/project"], position: position(30) }, 490);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("island_folder", { path: "/tmp/project" });
    const panel = render.mock.lastCall![0]!;
    const html = renderToStaticMarkup(createElement(FileTransferPanel, { panel, transfers: files, open: vi.fn() }));
    expect(html).toContain("VS Code");
    expect(html).toContain("终端");
    expect(html).not.toContain("撤销");
  });

  it("keeps single-file import and undo, and waits for an explicit video action", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(false).mockResolvedValueOnce({ ...result, ids: [47] });
    await files.handle({ type: "drop", paths: ["/tmp/clip.MOV"], position: position(40) }, 490);
    const panel = render.mock.lastCall![0]!;
    expect(panel).toMatchObject({ file: { id: 47, name: "clip.MOV" }, undo: "batch" });
    const html = renderToStaticMarkup(createElement(FileTransferPanel, { panel, transfers: files, open: vi.fn() }));
    expect(html).toContain("视频抽帧");
    expect(html).toContain("撤销");
    expect(invoke).toHaveBeenCalledTimes(2);
    files.phoneOpen(true);
    await vi.advanceTimersByTimeAsync(9000);
    expect(render.mock.lastCall![0]).toBe(panel);
    files.phoneOpen(false);
    await vi.advanceTimersByTimeAsync(8100);
    expect(render.mock.lastCall![0]).toBe(null);
  });
});
