import { expect, it } from "vitest";
import { firstBindingHint, firstKeyboardPage } from "@/components/FirstKeyboard";
import { appOptions } from "@/components/InstalledApps";
import { normalizeConfig, toRawConfig } from "@/api/config";
import type { KeyboardConfig } from "@/types/actions";
import { bindTool, canBindTool, toolSlots } from "./keyBinding";

const local = { scope: "keyboard" } as const;
const Q = { page: 0, key: "Q" } as const;

it("shows and moves Codex bindings under Remote Office without changing the stored target", () => {
  const action = { type: "builtin", name: "我的会话", feature: "codexremote" } as const;
  const base = normalizeConfig({ pages: [{ name: "Tools", keys: { Q: action } }] });
  expect(toolSlots(base, "remotedesk")).toEqual([Q]);
  const moved = bindTool(base, "remotedesk", Q, { page: 0, key: "W" }, local);
  expect(toRawConfig(moved).pages[0].keys).toEqual({ W: action });
});

it("creates the first page with the tool, round trips scope and never mutates the base", () => {
  const base: KeyboardConfig = { pages: [], revision: 3 };
  const config = normalizeConfig(toRawConfig(bindTool(base, "screenshot", undefined, Q, local)));
  expect(base.pages).toHaveLength(0);
  expect(toolSlots(config, "screenshot")).toEqual([Q]);
  expect(config.pages[0].keys.Q?.shortcut).toEqual(local);
  expect(config.revision).toBe(3);
});

it("moves between pages without changing aliases or overwriting target keys", () => {
  const base = bindTool({ pages: [] }, "clipboard", undefined, Q, local);
  base.pages[0].keys.Q!.action!.name = "Personal";
  const dest = { page: 1, key: "R" } as const;
  const global = { scope: "global" } as const;
  const next = bindTool(base, "clipboard", Q, dest, global);
  expect(toolSlots(base, "clipboard")).toEqual([Q]);
  expect(toolSlots(next, "clipboard")).toEqual([dest]);
  expect(next.pages[1].keys.R).toMatchObject({ action: { name: "Personal" }, shortcut: global });
  expect(() => bindTool(next, "json", undefined, dest, local)).toThrow();
  expect(() => bindTool(base, "json", Q, dest, local)).toThrow();
  expect(bindTool(next, "clipboard", dest, dest, local).pages[1].keys.R?.shortcut).toEqual(local);
});

it("preserves other bindings for the same tool and keeps secondary views out", () => {
  const first = bindTool({ pages: [] }, "clipboard", undefined, Q, local);
  const second = bindTool(first, "clipboard", undefined, {page: 0, key: "W"}, local);
  const next = bindTool(second, "clipboard", Q, {page: 0, key: "E"}, local);
  expect(toolSlots(next, "clipboard").map(slot => slot.key)).toEqual(["W", "E"]);
  expect(canBindTool("screenshotai")).toBe(false);
  expect(canBindTool("webaccounts")).toBe(false);
});

it("only assigns opted-in local actions and never suggests running scripts", () => {
  const office = firstKeyboardPage("office", ["S"], true);
  expect(Object.keys(office.keys)).toEqual(["V", "F", "R"]);
  expect(firstKeyboardPage("office", [], false).keys.R).toBeUndefined();
  expect(firstKeyboardPage("blank", [], true).keys).toEqual({});
  const dev = firstKeyboardPage("developer", [], true);
  expect(Object.keys(dev.keys)).toEqual(["W", "T", "J", "M"]);
  for (const entry of [...Object.values(dev.keys), ...Object.values(office.keys)]) {
    expect(entry.shortcut).toEqual(local);
  }
  expect(firstBindingHint(office)).toContain("V");
  expect(firstBindingHint({name:"Test", keys:{Q:{action:{type:"script",name:"Deploy",shell:"terminal",content:"deploy"}}}})).not.toContain("Deploy");
});

it("disambiguates installed apps with matching names by path", () => {
  const options = appOptions(["/A", "/B"].map(dir => ({name:"Editor",path:dir+"/Editor.app"})));
  for (const option of options) expect(option.label).toContain(option.value);
});
