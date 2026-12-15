import { describe, expect, it, vi } from "vitest";
import { subscribeTerminal } from "./terminalStream";

const { invoke, listeners } = vi.hoisted(() => ({
  invoke: vi.fn(), listeners: new Map<string, (event: { payload: { data: string; offset: number } }) => void>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, callback: (event: { payload: { data: string; offset: number } }) => void) => {
    listeners.set(name, callback);
    return () => listeners.delete(name);
  },
}));

describe("workbench terminal subscriptions", () => {
  it("merges pending bytes with snapshots, resolves gaps and detaches on tab change", async () => {
    const events: string[] = [];
    const active = vi.fn();
    const error = vi.fn();
    const send = (offset: number, data: string) =>
      listeners.get("terminal-data-v2-demo")!({ payload: { offset, data: btoa(data) } });
    invoke.mockResolvedValueOnce({ data: btoa("abc"), offset: 3, active: true })
      .mockResolvedValueOnce({ data: btoa("abcdefg"), offset: 7, active: true });
    const stop = subscribeTerminal("demo", bytes => events.push(new TextDecoder().decode(bytes)), active, error);
    send(2, "cd");
    await vi.waitFor(() => expect(events.join("")).toBe("abcd"));
    send(3, "d");
    send(6, "g");
    await vi.waitFor(() => expect(events.join("")).toBe("abcdefg"));
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(error).not.toHaveBeenCalled();
    stop();
    expect(listeners.size).toBe(0);
  });

  it("does not replay late snapshots into a newly selected service", async () => {
    let finish!: (data: unknown) => void;
    invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const receive = vi.fn();
    const stop = subscribeTerminal("late", receive, vi.fn(), vi.fn());
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("terminal_snapshot", { sessionId: "late" }));
    stop();
    finish({ data: btoa("old"), offset: 3, active: true });
    await Promise.resolve();
    expect(receive).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });
});
