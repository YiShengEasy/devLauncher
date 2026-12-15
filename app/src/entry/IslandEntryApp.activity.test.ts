import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { activityLinks, watchActivity } from "./IslandEntryApp.activity";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const now = 1_800_000_000_000;
const active = { projectId: "device", name: "Device", running: true, startedAt: now };
const failed = { projectId: "cloud", name: "Cloud", running: false, startedAt: now - 6000, failedRunId: "run-7" };

describe("island activity", () => {
  const visibility = Object.assign(new EventTarget(), { hidden: false });
  const unlisten = vi.fn();
  let stop: (() => void) | undefined;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    visibility.hidden = false;
    vi.stubGlobal("document", visibility);
    vi.mocked(listen).mockResolvedValue(unlisten);
  });
  afterEach(async () => {
    stop?.();
    stop = undefined;
    await vi.advanceTimersByTimeAsync(0);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it("links the latest active project and latest failure separately and ignores stale failures", () => {
    const old = { ...failed, startedAt: now - 86_400_001 };
    expect(activityLinks([old, { ...active, running: false }])).toEqual([]);
    const links = activityLinks([old, { ...active, projectId: "older", startedAt: now - 500 }, failed, active]);
    expect(links.map(({ count, target }) => ({ count, target }))).toEqual([
      { count: 2, target: { projectId: "device" } },
      { count: 1, target: { projectId: "cloud", runId: "run-7" } },
    ]);
    expect(links[1].title).toContain(failed.name);
  });

  it("shows the current step ahead of service sessions and targets its exact run", () => {
    const progress = { step: 2, total: 4, waiting: true, runId: "launch-4", startedAt: now - 300 };
    const workflow = { ...active, projectId: "other", progress };
    const links = activityLinks([active, workflow, failed]);
    expect(links[0]).toMatchObject({
      label: "等待", position: " 2/4", count: 2,
      target: { projectId: "other", runId: "launch-4" },
    });
    expect(links[1].target).toEqual({ projectId: failed.projectId, runId: failed.failedRunId });
    const [job] = activityLinks([{ ...workflow, projectId: undefined }]);
    expect(job.target).toEqual({ section: "tasks", runId: "launch-4" });
    const [queued] = activityLinks([{ ...workflow, progress: { ...progress, step: 0, waiting: false } }]);
    expect(queued.label).toBe("排队");
    expect(queued.position).toBe("");
  });

  it("does not query when hidden, coalesces updates and stops checking when no sessions remain", async () => {
    const render = vi.fn();
    visibility.hidden = true;
    vi.mocked(invoke).mockResolvedValueOnce([active]).mockResolvedValueOnce([failed]).mockResolvedValue([]);
    stop = watchActivity(render);
    const notify = () => vi.mocked(listen).mock.calls[0][1]({ event: "project-run-summary", id: 1, payload: {} });
    notify();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(invoke).not.toHaveBeenCalled();
    visibility.hidden = false;
    visibility.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(render).toHaveBeenLastCalledWith(activityLinks([failed]));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(invoke).toHaveBeenCalledTimes(2);
    notify();
    notify();
    await vi.advanceTimersByTimeAsync(200);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(render).toHaveBeenLastCalledWith([]);
  });

  it("discards late responses and removes listeners on collapse or file drag", async () => {
    let resolve!: (rows: unknown) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const render = vi.fn();
    stop = watchActivity(render);
    stop();
    stop = undefined;
    resolve([active]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(render).not.toHaveBeenCalled();
    expect(unlisten).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledExactlyOnceWith("operations_island_activity");
  });

  it("leaves unrelated tools usable if the backend is unavailable", async () => {
    vi.mocked(invoke).mockRejectedValue(new Error("unsupported"));
    const render = vi.fn();
    stop = watchActivity(render);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(render).toHaveBeenCalledExactlyOnceWith([]);
    expect(invoke).toHaveBeenCalledOnce();
  });
});
