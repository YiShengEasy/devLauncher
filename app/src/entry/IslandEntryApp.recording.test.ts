import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { recordingTime, watchRecording } from "./IslandEntryApp.recording";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

describe("island recording", () => {
  const visibility = Object.assign(new EventTarget(), { hidden: false });
  const render = vi.fn();
  const failed = vi.fn();
  const unlisten = vi.fn();
  let observer: ReturnType<typeof watchRecording>;

  beforeEach(() => {
    vi.useFakeTimers();
    visibility.hidden = false;
    vi.stubGlobal("document", visibility);
    vi.mocked(listen).mockResolvedValue(unlisten);
  });

  afterEach(async () => {
    observer?.dispose();
    await vi.advanceTimersByTimeAsync(0);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it("starts from the native timer, only advancing during capture", () => {
    const sample = { received: 2000, elapsedMs: 3599000 };
    expect(recordingTime({ ...sample, phase: "recording" }, 2000)).toBe("59:59");
    expect(recordingTime({ ...sample, phase: "recording" }, 3000)).toBe("01:00:00");
    expect(recordingTime({ ...sample, phase: "stopping" }, 3000)).toBe("59:59");
  });

  it("ignores a late initial query and keeps no hidden interval", async () => {
    let resolve!: (value: unknown) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    observer = watchRecording(render, failed);
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(listen).mock.calls[0][1]({ event: "screenrecord-status", id: 1,
      payload: { phase: "recording", elapsedMs: 12000, path: "private" } });
    resolve({ phase: "idle", elapsedMs: 0 });
    await vi.advanceTimersByTimeAsync(60000);
    expect(render).toHaveBeenCalledExactlyOnceWith({ phase: "recording", elapsedMs: 12000, received: expect.any(Number) });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("screenrecord_status");
  });

  it("never issues a second stop while saving and never rolls back a saved event", async () => {
    let resolve!: (value: unknown) => void;
    vi.mocked(invoke).mockResolvedValueOnce({ phase: "recording", elapsedMs: 12000 })
      .mockReturnValueOnce(new Promise(done => { resolve = done; }));
    observer = watchRecording(render, failed);
    await vi.advanceTimersByTimeAsync(0);
    const first = observer.stop();
    await observer.stop();
    vi.mocked(listen).mock.calls[0][1]({ event: "screenrecord-status", id: 1,
      payload: { phase: "saved", elapsedMs: 12000, path: "private" } });
    resolve({ phase: "stopping", elapsedMs: 12000 });
    await first;
    expect(render).toHaveBeenLastCalledWith({ phase: "saved", elapsedMs: 12000, received: expect.any(Number) });
    expect(vi.mocked(invoke).mock.calls.map(cmd => cmd[0])).toEqual(["screenrecord_status", "screenrecord_stop"]);
  });

  it("refreshes upon return, recovers a rejected stop and releases event subscriptions", async () => {
    visibility.hidden = true;
    vi.mocked(invoke).mockResolvedValueOnce({ phase: "recording", elapsedMs: 13000 })
      .mockRejectedValueOnce(new Error("failed")).mockResolvedValueOnce({ phase: "recording", elapsedMs: 14000 });
    observer = watchRecording(render, failed);
    await vi.advanceTimersByTimeAsync(60000);
    expect(invoke).not.toHaveBeenCalled();
    visibility.hidden = false;
    visibility.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    await observer.stop();
    expect(failed).toHaveBeenCalledOnce();
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "recording", elapsedMs: 14000 }));
    observer.dispose();
    visibility.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(unlisten).toHaveBeenCalledOnce();
  });
});
