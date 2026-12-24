import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { useKeyboardStore } from "@/store/useKeyboardStore";
import type { Action } from "@/types/actions";
import { appIconTarget, loadActionImages } from "./actionImages";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

it("uses the actual application's name or identifier for open commands", () => {
  const app = { type: "app", name: "Demo", target: "/usr/bin/open" } as const;
  expect(appIconTarget({ ...app, args: ["-a", "Calculator"] })).toBe("Calculator");
  expect(appIconTarget({ ...app, args: ["-g", "-b", "com.example.demo"] })).toBe("com.example.demo");
  expect(appIconTarget(app)).toBeUndefined();
});

it("batches originals, strips URL paths and reuses pending and cached results", async () => {
  const actions: Action[] = [
    { type: "url", name: "First", target: "https://example.org/docs?query=private" },
    { type: "url", name: "Second", target: "https://example.org/about" },
    { type: "url", name: "Saved", target: "https://saved.invalid/" },
    { type: "app", name: "Demo", target: "open", args: ["-a", "Demo"] },
    { type: "app", name: "Custom", target: "Custom", icon: "custom.png" },
  ];
  const calls = vi.mocked(invoke);
  calls.mockResolvedValueOnce({ Demo: "png" })
    .mockResolvedValueOnce({ "https://saved.invalid": "cache" })
    .mockResolvedValueOnce({ "https://example.org": "fresh" });
  loadActionImages(actions);
  loadActionImages(actions);
  await vi.waitFor(() => expect(useKeyboardStore.getState().favicons["https://example.org"]).toBe("fresh"));
  loadActionImages(actions);
  expect(calls.mock.calls).toEqual([
    ["extract_app_icons", { targets: ["Demo"] }],
    ["get_cached_favicons", { requests: [{ origin: "https://example.org" }, { origin: "https://saved.invalid" }] }],
    ["refresh_favicons", { requests: [{ origin: "https://example.org" }] }],
  ]);
});
