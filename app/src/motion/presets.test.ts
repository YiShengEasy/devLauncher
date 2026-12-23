import { afterEach, expect, it, vi } from "vitest";
import gsap from "gsap";
import { animatePanelEnter, animateDialogEnter, animateListEnter } from "./presets";

vi.mock("gsap", () => ({
  default: { fromTo: vi.fn(), from: vi.fn(), utils: { toArray: (items: unknown[]) => items } },
}));
afterEach(() => vi.clearAllMocks());

it("leaves the first frame and focus targets alone with reduced motion", () => {
  animatePanelEnter({}, true);
  animateDialogEnter({}, true);
  animateListEnter([{}, {}], true);
  expect(gsap.from).not.toHaveBeenCalled();
  expect(gsap.fromTo).not.toHaveBeenCalled();
});

it("keeps hit boxes fixed and bounds the cost of large lists", () => {
  const rows = Array.from({ length: 500 }, (_, id) => ({ id }));
  animatePanelEnter({}, false);
  animateDialogEnter({}, false);
  animateListEnter(rows, false);
  for (const [, from, to] of vi.mocked(gsap.fromTo).mock.calls) {
    expect(from).toEqual({ opacity: expect.any(Number) });
    expect(from).not.toHaveProperty("opacity", 0);
    expect(to).not.toHaveProperty("transform");
    expect(to.duration).toBeLessThanOrEqual(.2);
  }
  expect(gsap.from).toHaveBeenCalledWith(rows.slice(0, 6), expect.objectContaining({ opacity: expect.any(Number) }));
});
