import { describe, expect, it } from "vitest";
import { chooseDisplay, clock, displayLayout, type Display } from "./model";

const main: Display = {
  id: "1:retina", name: "内建显示器", primary: true, x: 0, y: 0,
  width: 2880, height: 1800, layoutWidth: 1440, layoutHeight: 900,
};
const external: Display = {
  id: "2:external", name: "外接显示器", primary: false, x: 1440, y: 0, width: 1920, height: 1080,
};

describe("screen recording targets", () => {
  it("prefers the primary only at initial selection, regardless of list order", () => {
    expect(chooseDisplay([external, main], undefined)).toBe(main);
    expect(chooseDisplay([external], undefined)).toBe(external);
    expect(chooseDisplay([], undefined)).toBeUndefined();
    expect(chooseDisplay([main, external], external.id)).toBe(external);
  });

  it("never transfers recording to a different display after a disconnect or ID reuse", () => {
    expect(chooseDisplay([main], external.id)).toBeUndefined();
    const replacement = { ...external, id: "2:replacement" };
    expect(chooseDisplay([main, replacement], external.id)).toBeUndefined();
  });

  it("keeps pixel labels separate from Retina layout dimensions", () => {
    const [a, b] = displayLayout([main, external]);
    expect(b.left - a.left - a.width).toBeCloseTo(5);
    expect((a.width + 5) / (b.width + 5)).toBeCloseTo(1440 / 1920);
    expect((a.height + 5) / (b.height + 5)).toBeCloseTo(900 / 1080);
    expect(a.top).toBeCloseTo(b.top);
    expect(main.width).toBe(2880);
  });

  it("preserves negative origins and vertical arrangements", () => {
    const [a, b] = displayLayout([main, { ...external, x: -250, y: -1080 }]);
    expect(b.left).toBeLessThan(a.left);
    expect(a.top - b.top - b.height).toBeCloseTo(5);
    expect(b.top).toBeGreaterThanOrEqual(0);
    expect(a.top + a.height).toBeLessThanOrEqual(112);
    expect(displayLayout([])).toEqual([]);
  });

  it("keeps a whole-second recording clock across hour boundaries", () => {
    expect(clock(-1)).toBe("00:00:00");
    expect(clock(59_999)).toBe("00:00:59");
    expect(clock(3_661_050)).toBe("01:01:01");
  });
});
