import { invoke } from "@tauri-apps/api/core";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRows, watchCodex, type CodexTask } from "./IslandCodex";
import { createIslandControls } from "./IslandEntryApp";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  Channel: class {},
}));

afterEach(() => vi.clearAllMocks());

const task: CodexTask = { id: "one", project: "Demo", state: "running", done: 2, total: 5 };
const waiting: CodexTask = { ...task, id: "two", state: "waiting", total: 0, done: 0 };

it("prioritizes actionable tasks and ignores late notifications on teardown", () => {
  const render = vi.fn();
  const dispose = watchCodex(render);
  const { onTasks } = vi.mocked(invoke).mock.calls[0][1] as { onTasks: { onmessage(tasks: CodexTask[]): void } };
  onTasks.onmessage([task, waiting]);
  expect(render).toHaveBeenCalledWith([waiting, task]);
  dispose();
  onTasks.onmessage([]);
  expect(render).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenLastCalledWith("stop_codex_activity");
});

it("renders one action per thread and only genuine progress", () => {
  const html = renderToStaticMarkup(<CodexRows tasks={[task, waiting]} open={vi.fn()} />);
  expect(html.match(/<button/g)).toHaveLength(2);
  expect(html.match(/<progress/g)).toHaveLength(1);
  expect(html).toContain("2/5");
  expect(html).toContain("等待审批");
});

it("keeps the island collapsed until hover and respects pinned file transfers and shelves", async () => {
  const controls = createIslandControls(vi.fn(), vi.fn());
  controls.taskCount(8);
  expect(invoke).not.toHaveBeenCalled();
  await controls.resize(true);
  expect(invoke).toHaveBeenLastCalledWith("set_island_expanded", { expanded: true, height: 272 });
  await controls.pin(true, 272);
  controls.taskCount(1);
  await controls.resize(true, 303);
  expect(invoke).toHaveBeenCalledTimes(2);
  await controls.pin(false);
  await controls.resize(true);
  expect(invoke).toHaveBeenLastCalledWith("set_island_expanded", { expanded: true, height: 168 });
  await controls.activate({ thread: "one" });
  expect(invoke).toHaveBeenCalledWith("open_codex_thread", { id: "one" });
  controls.dispose();
});

it("distinguishes threads from the same project and hides stale actions", () => {
  const html = renderToStaticMarkup(<CodexRows tasks={[
    { ...task, title: "优化会话加载", action: "edit" },
    { ...waiting, title: "恢复项目菜单", action: "command" },
    { ...task, id: "unlabelled-123456", project: "" },
  ]} open={vi.fn()} />);
  expect(html).toContain("<strong>优化会话加载</strong>");
  expect(html).toContain("Demo · 编辑文件");
  expect(html).toContain("<strong>恢复项目菜单</strong>");
  expect(html).toContain("会话 · 123456");
  expect(html).not.toContain("运行命令");
});
