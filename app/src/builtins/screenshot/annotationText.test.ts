import { describe, expect, it } from "vitest";
import { layoutCallout, layoutText, wrapLines } from "./annotationText";
import type { Rect } from "./geometry";

const measure = (s: string) => Array.from(s).length * 10;
const ctx = { font: "initial", measureText: (s: string) => ({ width: measure(s) }) };
const crop = { x: 150, y: 90, w: 340, h: 130 };

function expectInside(rect: Rect, bounds = crop) {
  expect(rect.x).toBeGreaterThanOrEqual(bounds.x);
  expect(rect.y).toBeGreaterThanOrEqual(bounds.y);
  expect(rect.x + rect.w).toBeLessThanOrEqual(bounds.x + bounds.w);
  expect(rect.y + rect.h).toBeLessThanOrEqual(bounds.y + bounds.h);
}

describe("screenshot text layout", () => {
  it("wraps Chinese and long identifiers, preserving words, line breaks and graphemes", () => {
    expect(wrapLines("选区边缘自动换行", 30, measure)).toEqual(["选区边", "缘自动", "换行"]);
    expect(wrapLines("one two\nABCDEF", 40, measure)).toEqual(["one", "two", "ABCD", "EF"]);
    expect(wrapLines("拼e\u0301字", 20, measure)).toEqual(["拼", "e\u0301", "字"]);
    expect(wrapLines("甲👩‍💻乙", 20, measure)).toEqual(["甲", "👩‍💻", "乙"]);
  });

  it("keeps plain text at the click when possible and restores the canvas font", () => {
    const pos = { x: 182, y: 120 };
    expect(layoutText(ctx, pos, "说明", 18, crop)).toMatchObject({ ...pos, w: 20, h: 23 });
    expect(ctx.font).toBe("initial");
    expect(layoutText(ctx, pos, "", 18, crop, 220).w).toBe(220);
  });

  it("moves edge text left and up without changing or dropping its characters", () => {
    const text = "这段中文没有空格也要在选区内完整换行显示".repeat(3);
    const layout = layoutText(ctx, { x: 487, y: 215 }, text, 18, crop);
    expectInside(layout);
    expect(layout.lines.length).toBeGreaterThan(1);
    expect(layout.lines.join("")).toBe(text);
    expect(layout.x).toBeLessThan(487);
    expect(layout.y).toBeLessThan(215);
  });

  it("places a numbered note on the available side of its badge", () => {
    const start = layoutCallout(ctx, { x: 175, y: 91 }, 1, "说明", crop);
    const end = layoutCallout(ctx, { x: 468, y: 219 }, 10, "备注", crop, 180);
    expectInside(start);
    expectInside(end);
    expect(start.x).toBeGreaterThan(175 + 13);
    expect(end.x + end.w).toBeLessThan(468 - 17);
    expect(end.w).toBe(180);
  });

  it("fits a small crop and never relocates off-crop annotations into a reselected image", () => {
    const small = { x: 100, y: 80, w: 64, h: 32 };
    const note = layoutCallout(ctx, { x: 120, y: 108 }, 1, "内容较长的批注", small, 180);
    expectInside(note, small);
    expect(note.lines.join("")).toBe("内容较长的批注");
    expect(note.h).toBeGreaterThan(0);
    expect(layoutText(null, { x: 90, y: 80 }, "旧文字", 18, small)).toMatchObject({ w: 0, h: 0, lines: [] });
    expect(layoutCallout(ctx, { x: 100, y: 70 }, 1, "旧编号", small).lines).toEqual([]);
  });
});
