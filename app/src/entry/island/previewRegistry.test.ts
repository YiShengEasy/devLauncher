import { describe, expect, it } from "vitest";
import { defaultIslandPreferences as prefs } from "../islandPreferences";
import { canPinPreview, previewAvailable, previewFor, previewHeight, previews } from "./previewRegistry";

describe("island preview registry", () => {
  it("keeps launch on click for tools with auxiliary previews", () => {
    expect(prefs.items.map(item => previewFor(item.kind, true))).toEqual([
      undefined, "clips", "files", undefined, undefined, "tokens", "commands", "projects",
    ]);
    for (const kind of ["totp", "quickmemory", "operations", "codexremote"]) {
      const view = previewFor(kind, true)!;
      expect(previews[view].click).toBe("launch");
      expect(previewHeight(view)).toBe(303);
    }
    for (const kind of ["recent", "saved", "clipboard", "filehub"]) {
      expect(previews[previewFor(kind, true)!].click).toBe("shelf");
    }
    expect(previewHeight("files")).toBe(334);
    expect(previewFor("remotedesk", true)).toBeUndefined();
  });

  it("respects remote settings and distinguishes the header from the optional shortcut", () => {
    const remote = { ...prefs, items: [{ kind: "codexremote", id: "r" }] };
    expect(previewAvailable("devices", prefs, true)).toBe(true);
    expect(previewAvailable("devices", prefs)).toBe(false);
    expect(previewAvailable("devices", remote)).toBe(true);
    expect(previewAvailable("devices", { ...remote, remote: false }, true)).toBe(false);
    expect(previewFor("codexremote", false)).toBeUndefined();
    expect(previewAvailable("devices", { ...remote, remote: false })).toBe(false);
  });

  it("disallows pinning tokens and invalidates removed shortcuts", () => {
    expect(canPinPreview("tokens")).toBe(false);
    expect(canPinPreview("commands")).toBe(true);
    const empty = { ...prefs, items: [] };
    expect(previewAvailable("commands", empty)).toBe(false);
    expect(previewAvailable("tokens", empty)).toBe(false);
    expect(previewAvailable("saved", empty)).toBe(true);
  });
});
