import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { connectConsole } from "./session";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

describe("lazy console lifecycle", () => {
  const term = { cols: 80, rows: 24, write: vi.fn(), focus: vi.fn() };
  const unlisten = vi.fn();
  const emit = (name: string, payload?: string) =>
    vi.mocked(listen).mock.calls.find(([key]) => key === name)![1]({ event: name, id: 1, payload });
  const calls = () => vi.mocked(invoke).mock.calls.map(([name]) => name);
  const next = () => vi.advanceTimersByTimeAsync(0);
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
    vi.mocked(listen).mockResolvedValue(unlisten);
    vi.mocked(invoke).mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it("subscribes before spawn, buffers fast typing and coalesces wakeups", async () => {
    let ready!: () => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise<void>(done => { ready = done; }));
    const session = connectConsole(term, "console-test");
    const input = session.input("你");
    emit("terminal-commands-ready");
    expect(calls()).toEqual([]);
    await next();
    expect(calls()).toEqual(["terminal_ready"]);
    emit("terminal-data-console-test", btoa("ok"));
    expect(term.write).toHaveBeenCalledWith(new Uint8Array([111, 107]));
    emit("terminal-commands-ready");
    emit("terminal-commands-ready");
    ready();
    await input;
    expect(calls()).toEqual(["terminal_ready", "terminal_ready", "terminal_write"]);
    expect(invoke).toHaveBeenLastCalledWith("terminal_write", { sessionId: "console-test", data: "5L2g" });
    emit("terminal-commands-ready");
    await next();
    expect(calls().at(-1)).toBe("terminal_ready");
    session.dispose();
    await next();
    expect(calls().at(-1)).toBe("terminal_kill");
    expect(unlisten).toHaveBeenCalledTimes(3);
  });

  it("does not run a disposed first mount or leave a late spawn running", async () => {
    connectConsole(term, "console-old").dispose();
    await next();
    expect(calls()).toEqual([]);
    let ready!: () => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise<void>(done => { ready = done; }));
    const current = connectConsole(term, "console-new");
    await next();
    current.dispose();
    expect(calls()).toEqual(["terminal_ready"]);
    ready();
    await next();
    expect(calls()).toEqual(["terminal_ready", "terminal_kill"]);
    expect(invoke).toHaveBeenLastCalledWith("terminal_kill", { sessionId: "console-new" });
  });

  it("supports manual retry after rejection and fresh shell after exit", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("failed");
    const session = connectConsole(term, "console-test");
    await next();
    expect(term.write).toHaveBeenCalledWith(expect.stringContaining("按回车重试"));
    await session.input("\r");
    await next();
    emit("terminal-exit-console-test");
    window.dispatchEvent(new Event("focus"));
    await next();
    expect(calls()).toEqual(["terminal_ready", "terminal_ready", "terminal_ready"]);
    session.dispose();
    await next();
  });
});
