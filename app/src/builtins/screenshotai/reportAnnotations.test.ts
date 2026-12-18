import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addScreenshot, loadScreenshots, PENDING_SCREENSHOT_EDIT_KEY, restoreCalloutGeometry, setPendingScreenshotEdit,
  storeCalloutGeometry, takePendingScreenshotEdit, updateScreenshot, type StoredScreenshotAnnotation,
} from "../screenshotStore";
import { describePosition, drawCalloutBox, reportAnnotation } from "./reportAnnotations";

vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn().mockResolvedValue(undefined) }));

const crop = { x: 100, y: 50, w: 800, h: 400 };
const callout = {
  rect: { x: 400, y: 250, w: -200, h: -100 },
  labelPos: { x: 300, y: 300 },
  lw: 3,
};
const annotation: StoredScreenshotAnnotation = {
  id: 2, label: "问题区域", kind: "boxCallout", color: "#ff3b30", burnedIn: false,
  ...storeCalloutGeometry(callout, crop)!,
};

afterEach(() => vi.unstubAllGlobals());

describe("editable report callouts", () => {
  it("keeps the rectangle, badge and stroke across the report, a note edit and a scaled editor", async () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
    vi.stubGlobal("window", { dispatchEvent: vi.fn() });
    const saved = await addScreenshot({ data: "base", width: 1600, height: 800, annotations: [annotation] });
    const report = reportAnnotation((await loadScreenshots())[0].annotations![0]);
    const edited = { ...report, label: "新说明", tone: "expected" as const, color: "#34c759" };
    await updateScreenshot(saved.id, { annotations: [edited] });
    setPendingScreenshotEdit((await loadScreenshots())[0]);
    expect(JSON.parse(values.get(PENDING_SCREENSHOT_EDIT_KEY)!)).toEqual({ id: saved.id });
    const pending = (await takePendingScreenshotEdit())!;
    expect(pending.data).toBe("base");
    expect(await takePendingScreenshotEdit()).toBeNull();
    expect(pending.annotations?.[0]).toEqual(edited);
    expect(report.kind).toBe("boxCallout");
    expect(describePosition(report)).toBe("框选区域约 (13%, 25%) 至 (38%, 50%)");
    const fitted = { x: 13, y: 71, w: 400, h: 201 };
    const restored = restoreCalloutGeometry(pending.annotations![0], fitted)!;
    expect(restored).toEqual({
      rect: { x: 63, y: 121.25, w: 100, h: 50.25 },
      labelPos: { x: 113, y: 196.625 },
      lw: 1.5,
    });
    expect(storeCalloutGeometry(restored, fitted)).toEqual(storeCalloutGeometry(callout, crop));
  });

  it("clips a surviving region to a tighter crop and brings an excluded badge inside", () => {
    const smaller = { x: 250, y: 200, w: 200, h: 80 };
    const next = storeCalloutGeometry(callout, smaller)!;
    expect(next.rect).toEqual({ x: 0, y: 0, w: 0.75, h: 0.625 });
    expect(restoreCalloutGeometry({ ...annotation, ...next }, smaller)).toEqual({
      rect: { x: 250, y: 200, w: 150, h: 50 }, labelPos: { x: 300, y: 264 }, lw: 3,
    });
    expect(storeCalloutGeometry(callout, { x: 290, y: 290, w: 20, h: 20 })).toBeNull();
    expect(storeCalloutGeometry(callout, { ...crop, w: 0 })).toBeNull();
  });

  it("keeps older point annotations and avoids inventing a box when bounds are missing", () => {
    for (const kind of [undefined, "marker", "boxCallout"] as const) {
      const older = reportAnnotation({ id: 1, kind, x: 0.2, y: 0.7, label: "旧图", tone: "focus" });
      expect(older.color).toBe("#ffcc00");
      expect(restoreCalloutGeometry(older, crop)).toBeNull();
      expect(describePosition(older)).toBe("坐标约 20%, 70%");
    }
    expect(restoreCalloutGeometry({ ...annotation, kind: "marker" }, crop)).toBeNull();
  });

  it("renders the saved target and connector in image coordinates for preview and clipboard", () => {
    const ctx = {
      save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), closePath: vi.fn(),
      roundRect: vi.fn(), stroke: vi.fn(), fill: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(),
    };
    drawCalloutBox(ctx as unknown as CanvasRenderingContext2D, reportAnnotation(annotation), 1600, 800);
    expect(ctx.roundRect).toHaveBeenCalledWith(200, 200, 400, 200, 6);
    expect(ctx.moveTo).toHaveBeenNthCalledWith(1, 400, 500);
    expect(ctx.lineTo).toHaveBeenNthCalledWith(1, 400, 400);
  });
});
