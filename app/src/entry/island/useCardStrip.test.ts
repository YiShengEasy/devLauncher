import { expect, it } from "vitest";
import { groupTarget } from "./useCardStrip";

it("aligns arrows to the nearest card after free scrolling", () => {
  expect(groupTarget(28, 610, 206.5, 1)).toBe(619.5);
  expect(groupTarget(215, 610, 206.5, 1)).toBe(826);
  expect(groupTarget(215, 610, 206.5, -1)).toBe(0);
  expect(groupTarget(930, 610, 155, -1)).toBe(310);
});
