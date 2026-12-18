import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { animatePetImage } from "./PetEntryApp";

const action = { frames: ["a", "b", "c"], frameMs: 140, loop: true };
const frame = () => {
  const write = vi.fn();
  const image = {
    getAttribute: () => "a",
    set src(url: string) { write(url); },
  };
  return { image, write };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function hide(hidden: boolean) {
  Object.assign(document, { hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

it("updates only the image for 428 ticks per minute and pauses completely while hidden", () => {
  const { image, write } = frame();
  const stop = animatePetImage(image, action, false);
  vi.advanceTimersByTime(60_000);
  expect(write).toHaveBeenCalledTimes(428);
  expect(write).toHaveBeenLastCalledWith("c");
  hide(true);
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(60_000);
  expect(write).toHaveBeenCalledTimes(428);
  hide(false);
  vi.advanceTimersByTime(140);
  expect(write).toHaveBeenLastCalledWith("a");
  stop?.();
  hide(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps reduced motion, hidden windows and completed actions idle", () => {
  const { image, write } = frame();
  animatePetImage(image, action, true);
  expect(vi.getTimerCount()).toBe(0);
  hide(true);
  const stop = animatePetImage(image, { ...action, loop: false }, false);
  expect(vi.getTimerCount()).toBe(0);
  hide(false);
  vi.advanceTimersByTime(1_000);
  expect(write.mock.calls).toEqual([["b"], ["c"]]);
  expect(vi.getTimerCount()).toBe(0);
  stop?.();
});
