import { describe, expect, it } from "vitest";
import { annotationBounds, constrainDrawing, hitAnnotation, moveAnnotation, type Ann } from "./annotationEditing";

const crop = { x: 20, y: 40, w: 280, h: 160 };
const stroke = { color: "#ff3b30", lw: 2 };
const box = { x: 80, y: 80, w: 140, h: 80 };
const rect: Ann = { t: "rect", rect: box, ...stroke };
const ellipse: Ann = { t: "ellipse", rect: box, ...stroke };
const arrow: Ann = { t: "arrow", p1: { x: 50, y: 120 }, p2: { x: 250, y: 120 }, ...stroke };
const pencil: Ann = {
  t: "pencil", pts: [{ x: 60, y: 70 }, { x: 120, y: 110 }, { x: 180, y: 70 }], ...stroke,
};

describe("annotation hit testing", () => {
  it("prefers visible strokes over later empty interiors and uses draw order for two strokes", () => {
    const center = { x: 150, y: 120 };
    expect(hitAnnotation(center, [arrow, rect, ellipse], crop, null, true)).toBe(0);
    expect(hitAnnotation(center, [rect, ellipse], crop, null)).toBe(-1);
    expect(hitAnnotation(center, [rect, ellipse], crop, null, true)).toBe(1);
    const crossing = { x: 80, y: 120 };
    expect(hitAnnotation(crossing, [arrow, rect], crop, null)).toBe(1);
    expect(hitAnnotation(crossing, [rect, arrow], crop, null)).toBe(1);
    expect(hitAnnotation(center, [arrow, { t: "mosaic", rect: box }], crop, null)).toBe(1);
  });

  it("tests actual line segments and ellipse edges rather than rectangular envelopes", () => {
    expect(hitAnnotation({ x: 150, y: 90 }, [pencil], crop, null)).toBe(0);
    expect(hitAnnotation({ x: 120, y: 70 }, [pencil], crop, null, true)).toBe(-1);
    expect(hitAnnotation({ x: 275, y: 120 }, [arrow], crop, null)).toBe(-1);
    expect(hitAnnotation({ x: 150, y: 82 }, [ellipse], crop, null)).toBe(0);
    expect(hitAnnotation({ x: 81, y: 81 }, [ellipse], crop, null, true)).toBe(-1);
  });

  it("hits shifted text and notes inside the crop but ignores hidden content", () => {
    const text: Ann = { t: "text", pos: { x: 295, y: 196 }, text: "中文", fs: 18, color: "red" };
    const marker: Ann = { t: "marker", pos: { x: 274, y: 175 }, label: 1, color: "red", note: "说明" };
    expect(hitAnnotation({ x: 264, y: 180 }, [text], crop, null)).toBe(0);
    expect(hitAnnotation({ x: 220, y: 175 }, [marker], crop, null)).toBe(0);
    expect(hitAnnotation({ x: 301, y: 190 }, [text], crop, null)).toBe(-1);
    expect(hitAnnotation({ x: 299, y: 190 }, [{ ...text, pos: { x: 301, y: 190 } }], crop, null)).toBe(-1);
  });
});

describe("moving annotations", () => {
  it("clamps every point together, preserving the undo snapshot and origin", () => {
    const originals = structuredClone([arrow, pencil]);
    const delta = { x: -500, y: 500 };
    expect(moveAnnotation(arrow, delta, crop, null)).toEqual({
      ...arrow, p1: { x: 20, y: 200 }, p2: { x: 220, y: 200 },
    });
    const moved = moveAnnotation(pencil, delta, crop, null);
    expect(moved).toEqual({
      ...pencil, pts: [{ x: 20, y: 160 }, { x: 80, y: 200 }, { x: 140, y: 160 }],
    });
    expect(moveAnnotation(moved, delta, crop, null)).toBe(moved);
    expect([arrow, pencil]).toEqual(originals);
  });

  it("keeps the badge and box together at a crop edge", () => {
    const callout: Ann = { t: "boxCallout", rect: box, labelPos: { x: 150, y: 180 }, label: 2, ...stroke };
    const original = structuredClone(callout);
    expect(moveAnnotation(callout, { x: 240, y: 80 }, crop, null)).toEqual({
      ...callout, rect: { x: 160, y: 87, w: 140, h: 80 }, labelPos: { x: 230, y: 187 },
    });
    expect(callout).toEqual(original);
  });

  it("lets a reverse-drawn shape return to a resized crop without drifting further out", () => {
    const mosaic: Ann = { t: "mosaic", rect: { x: 75, y: 150, w: -70, h: -40 } };
    expect(annotationBounds(mosaic, crop, null)).toEqual({ x: 5, y: 110, w: 70, h: 40 });
    expect(moveAnnotation(mosaic, { x: -10, y: 0 }, crop, null)).toBe(mosaic);
    const moved = moveAnnotation(mosaic, { x: 35, y: -100 }, crop, null);
    expect(annotationBounds(moved, crop, null)).toEqual({ x: 40, y: 40, w: 70, h: 40 });
  });
});

describe("Shift drawing", () => {
  const start = { x: 150, y: 120 };
  it("keeps a square or circle in the drag quadrant and leaves free strokes unchanged", () => {
    const end = { x: 65, y: 160 };
    for (const tool of ["rect", "ellipse"] as const) {
      expect(constrainDrawing(tool, start, end, crop)).toEqual({ x: 110, y: 160 });
    }
    expect(constrainDrawing("pencil", start, end, crop)).toEqual(end);
  });

  it("snaps arrows to axes and diagonals without overshooting the nearer edge", () => {
    expect(constrainDrawing("arrow", start, { x: 70, y: 118 }, crop)).toEqual({ x: 70, y: 120 });
    expect(constrainDrawing("arrow", start, { x: 148, y: 55 }, crop)).toEqual({ x: 150, y: 55 });
    expect(constrainDrawing("arrow", start, { x: 210, y: 80 }, crop)).toEqual({ x: 200, y: 70 });
    expect(constrainDrawing("arrow", start, { x: 285, y: 195 }, crop)).toEqual({ x: 230, y: 200 });
  });
});
