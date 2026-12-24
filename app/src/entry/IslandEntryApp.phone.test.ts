import { PhysicalPosition } from "@tauri-apps/api/dpi";
import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPhoneTargets, sendToPhone } from "@/launcher/SendToPhone";
import { createFileTransfers, phoneAt, type FilePanel } from "./IslandEntryApp.files";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@/launcher/SendToPhone", () => ({
  getPhoneTargets: vi.fn(), sendToPhone: vi.fn(), SendToPhone: () => null,
}));

const paths = ["/tmp/notes.txt"];
const position = new PhysicalPosition(100, 139);
const enter = { type: "enter", paths, position: new PhysicalPosition(30, 8) } as const;
const over = { type: "over", position } as const;
const drop = { type: "drop", paths, position } as const;
const devices = [{ id: "one", name: "iPhone" }, { id: "two", name: "iPhone" }];
const targets = { running: true, supported: true, receipts: true, devices };

describe("Isolated phone targets below the four standard island regions", () => {
  const render = vi.fn<(panel: FilePanel | null) => void>();
  const pin = vi.fn();
  const hit = vi.fn<typeof phoneAt>();
  let files: ReturnType<typeof createFileTransfers>;

  beforeEach(() => {
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    vi.stubGlobal("devicePixelRatio", 2);
    files = createFileTransfers(render, pin, hit);
    hit.mockReturnValue("two");
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "island_phone_candidate" ? true : cmd === "hub_import" ?
        { ids: [53], errors: [], undo: "undo-id", message: "" } : false);
    vi.mocked(getPhoneTargets).mockResolvedValue(targets);
    vi.mocked(sendToPhone).mockResolvedValue(undefined);
  });
  afterEach(() => {
    files.dispose();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it("requires actual DOM hit and visible selection with unscaled macOS coordinates", () => {
    const dataset = { islandPhone: "one", selected: "false" };
    const elementFromPoint = vi.fn(() => ({ closest: () => ({ dataset }) }));
    vi.stubGlobal("document", { elementFromPoint });
    expect(phoneAt(position, 112, false)).toBeUndefined();
    expect(phoneAt(new PhysicalPosition(100, 115), 640, false)).toBeUndefined();
    expect(elementFromPoint).not.toHaveBeenCalled();
    expect(phoneAt(position, 640, false)).toBe("one");
    expect(elementFromPoint).toHaveBeenCalledWith(100, 139);
    expect(phoneAt(position, 640, true)).toBeUndefined();
    dataset.selected = "true";
    expect(phoneAt(position, 640, true)).toBe("one");
  });

  it("sends the staged record to the exact highlighted ID only after release", async () => {
    await files.handle(enter, 112);
    expect(pin).toHaveBeenLastCalledWith(true, 168);
    await files.handle(over, 640);
    expect(sendToPhone).not.toHaveBeenCalled();
    expect(render.mock.lastCall?.[0]).toMatchObject({ phone: "two", mode: null });
    await files.handle(drop, 640);
    expect(invoke).toHaveBeenCalledWith("hub_import", { paths, mode: "temporary", project: "" });
    expect(getPhoneTargets).toHaveBeenCalledTimes(2);
    expect(sendToPhone).toHaveBeenCalledExactlyOnceWith(53, "two");
    expect(pin).toHaveBeenLastCalledWith(true, 116);
    expect(render.mock.lastCall?.[0]).toMatchObject({ message: expect.stringContaining("10") });
  });

  it.each(["gap", "different device", "unarmed", "changed file", "revoked", "busy", "expired service"])(
    "rejects %s without sending or staging", async reason => {
      await files.handle(enter, 112);
      if (reason !== "unarmed") await files.handle(over, 640);
      if (reason === "gap") hit.mockReturnValue(undefined);
      if (reason === "different device") hit.mockReturnValue("one");
      if (reason === "revoked") vi.mocked(getPhoneTargets).mockResolvedValue({ ...targets, devices: [] });
      if (reason === "expired service") vi.mocked(getPhoneTargets).mockResolvedValue({ ...targets, running: false });
      if (reason === "busy") vi.mocked(getPhoneTargets).mockResolvedValue({
        ...targets, devices: [{ ...devices[1], delivery: {
          fileId: 4, sent: 0, size: 200, ref: "pending", status: "waiting", expires: Date.now() + 3000,
        } }],
      });
      await files.handle(reason === "changed file" ? { ...drop, paths: ["/different"] } : drop, 640);
      expect(sendToPhone).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalledWith("hub_import", expect.anything());
    });

  it("ignores a delayed device list after cancellation", async () => {
    let resolve!: (result: typeof targets) => void;
    vi.mocked(getPhoneTargets).mockReturnValue(new Promise(done => { resolve = done; }));
    const pending = files.handle(enter, 112);
    await Promise.resolve();
    await files.handle({ type: "leave" }, 640);
    resolve(targets);
    await pending;
    expect(render.mock.lastCall?.[0]).toBe(null);
    expect(sendToPhone).not.toHaveBeenCalled();
  });

  it("leaves the original staging zone active after moving away from a phone", async () => {
    await files.handle(enter, 112);
    await files.handle(over, 640);
    await files.handle({ ...drop, position: new PhysicalPosition(570, 64) }, 640);
    expect(invoke).toHaveBeenCalledWith("hub_import", { paths, mode: "temporary", project: "" });
    expect(sendToPhone).not.toHaveBeenCalled();
  });

  it("does not request devices for an ineligible file", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(false);
    await files.handle(enter, 112);
    expect(getPhoneTargets).not.toHaveBeenCalled();
    expect(render.mock.lastCall?.[0]).toEqual({ type: "drag", count: 1, name: "notes.txt", mode: "archive" });
  });

  it("does not send on an ambiguous import result", async () => {
    await files.handle(enter, 112);
    await files.handle(over, 640);
    vi.mocked(invoke).mockResolvedValueOnce(true).mockResolvedValueOnce({ ids: [1, 2], errors: [] });
    await files.handle(drop, 640);
    expect(sendToPhone).not.toHaveBeenCalled();
    expect(render.mock.lastCall?.[0]).toMatchObject({ type: "result", error: expect.any(String) });
  });

  it("keeps undo for a staged file if the device rejects the offer", async () => {
    vi.mocked(sendToPhone).mockRejectedValueOnce(new Error("expired"));
    await files.handle(enter, 112);
    await files.handle(over, 640);
    await files.handle(drop, 640);
    expect(render.mock.lastCall?.[0]).toMatchObject({ type: "result", undo: "undo-id", error: expect.any(String) });
  });
});
