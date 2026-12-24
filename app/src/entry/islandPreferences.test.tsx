import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { IslandDock } from "./IslandDock";
import { defaultIslandPreferences, normalizeIslandPreferences, shortcutLabel, validIslandPath } from "./islandPreferences";

describe("island preferences", () => {
  it("preserves an intentionally empty toolbar and keeps both shelves", () => {
    const preferences = normalizeIslandPreferences({ items: [], remote: false, projects: false, codex: false });
    expect(preferences).toMatchObject({ items: [], remote: false, projects: false, codex: false });
    const html = renderToStaticMarkup(<IslandDock preferences={preferences} preview />);
    expect(Array.from(html.matchAll(/data-kind="([^"]+)"/g), match => match[1])).toEqual(["recent", "saved"]);
  });

  it("keeps one remote tile with the first custom label across saves", () => {
    const old = { id: "a", kind: "codexremote", label: "Phone" };
    const desktop = { id: "b", kind: "remotedesk" };
    const migrated = normalizeIslandPreferences({ items: [old, desktop] });
    expect(migrated.items).toEqual([{ ...old, kind: "remotedesk" }]);
    expect(normalizeIslandPreferences(migrated)).toEqual(migrated);
    expect(shortcutLabel(migrated.items[0])).toBe("Phone");
    const legacy = normalizeIslandPreferences({ items: [{ ...old, label: "Codex 远程访问" }] });
    expect(legacy.items.map(shortcutLabel)).toEqual(["远程办公"]);
    expect(normalizeIslandPreferences({ items: [desktop, old] }).items).toEqual([desktop]);
  });

  it("recovers invalid settings and clamps motion controls", () => {
    expect(normalizeIslandPreferences(null)).toEqual(defaultIslandPreferences);
    expect(normalizeIslandPreferences({items: [null, { kind: "unknown" }], wave: 999, delay: -1, remote: "false"}))
      .toEqual({ ...defaultIslandPreferences, wave: 150, delay: 0 });
  });

  it("retains order and custom labels without importing arbitrary commands or arguments", () => {
    const prefs = normalizeIslandPreferences({ items: [
      {id: "c", kind: "calculator", label: "Calc", command: "other"},
      {id: "c", kind: "clipboard"},
      {id: "a", kind: "app", action: { type: "app", name: "Notes", target: "/System/Applications/Notes.app", args: ["x"] }},
      {id: "b", kind: "folder", action: { type: "folder", name: "Docs", target: "/Docs", openWith: "custom" }},
      {id: "w", kind: "workflow", action: { type: "workflow", name: "Build", workflowId: "build" }},
      {id: "url", kind: "url", action: { type: "url", name: "Site", target: "https://example.com/" }},
      {id: "script", kind: "script", action: { type: "script", name: "Bad" }},
      {id: "bad", kind: "url", action: { type: "url", name: "Bad", target: "file:///tmp/example" }},
      {id: "wrong", kind: "app", action: { type: "url", name: "Site", target: "https://example.com/" }},
    ] });
    expect(prefs.items.map(shortcutLabel)).toEqual(["Calc", "Notes", "Docs", "Build", "Site"]);
    expect(prefs.items[0]).not.toHaveProperty("command");
    expect(prefs.items[1].action).not.toHaveProperty("args");
    expect(prefs.items[2].action).not.toHaveProperty("openWith");
    expect(normalizeIslandPreferences(JSON.parse(JSON.stringify(prefs)))).toEqual(prefs);
  });
});

it("accepts Windows executable and folder paths without command arguments", () => {
  vi.stubGlobal("navigator", {platform:"Win32"});
  try {
    const target = "C:\\Program Files\\Demo\\App.EXE";
    const app = {id:"editor", kind:"app", action:{type:"app", name:"Editor", target}};
    const prefs = normalizeIslandPreferences({items:[app, {id:"record",kind:"screenrecord"}]});
    expect(prefs.items).toEqual([app]);
    expect(validIslandPath("folder", "D:\\")).toBe(true);
    expect(validIslandPath("folder", "\\\\server\\share\\资料")).toBe(true);
    for (const path of ["C:app.exe", "app.exe", "/Demo.app", "C:\\app.exe -x", "C:\\app.cmd", "\\\\host\\share\\app.exe"]) {
      expect(validIslandPath("app", path)).toBe(false);
    }
  } finally { vi.unstubAllGlobals(); }
});
