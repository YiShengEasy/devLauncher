import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFavoriteImagePreview } from "./useFavoriteImagePreview";

describe("favorite image hover", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("skips short passes and cancels a pending preview on dismissal", () => {
    const display = vi.fn(async (_id: string | null) => {});
    const preview = createFavoriteImagePreview(display);
    preview.hover("one");
    vi.advanceTimersByTime(100);
    preview.hover("two");
    vi.advanceTimersByTime(100);
    expect(preview.dismiss()).toBe(false);
    vi.runAllTimers();
    expect(display).not.toHaveBeenCalled();
  });

  it("only displays the last hovered favorite and consumes Escape once", () => {
    const display = vi.fn(async (_id: string | null) => {});
    const preview = createFavoriteImagePreview(display);
    preview.hover("one");
    preview.hover("two");
    vi.runAllTimers();
    expect(preview.dismiss()).toBe(true);
    expect(preview.dismiss()).toBe(false);
    expect(display.mock.calls).toEqual([["two"], [null]]);
  });

  it("does not lose a newer preview when the previous image has been removed", async () => {
    let reject!: () => void;
    const display = vi.fn((id: string | null) => id === "old"
      ? new Promise<void>((_, fail) => { reject = fail; }) : Promise.resolve());
    const preview = createFavoriteImagePreview(display);
    preview.hover("old");
    vi.runAllTimers();
    preview.hover("new");
    vi.runAllTimers();
    reject();
    await Promise.resolve();
    expect(preview.dismiss()).toBe(true);
    expect(display.mock.calls).toEqual([["old"], [null], ["new"], [null]]);
  });
});
