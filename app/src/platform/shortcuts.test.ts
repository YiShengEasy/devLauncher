import { describe, expect, it, vi } from "vitest";
import {
  bindingModifier,
  getGlobalShortcutLabels,
  getGlobalShortcuts,
  isMacPlatform,
  isWindowsPlatform,
  keyIdToShortcut,
  launcherKey,
} from "./shortcuts";

describe("shortcut platform mapping", () => {
  it("detects Windows WebView2 and handles a missing browser platform", () => {
    expect(isWindowsPlatform("Win32")).toBe(true);
    expect(isWindowsPlatform("Win64")).toBe(true);
    expect(isWindowsPlatform("Windows")).toBe(true);
    expect(isWindowsPlatform("MacIntel")).toBe(false);
    expect(isWindowsPlatform("Linux x86_64")).toBe(false);
    vi.stubGlobal("navigator", undefined);
    try {
      expect(isWindowsPlatform()).toBe(false);
      expect(isMacPlatform()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("detects macOS-like platform strings", () => {
    expect(isMacPlatform("MacIntel")).toBe(true);
    expect(isMacPlatform("MacPPC")).toBe(true);
    expect(isMacPlatform("Win32")).toBe(false);
    expect(isMacPlatform("Linux x86_64")).toBe(false);
  });

  it("keeps Windows shortcut behavior unchanged", () => {
    expect(getGlobalShortcuts("Win32")).toEqual({
      keyboard: "Ctrl+Alt+J",
      clipboard: "Ctrl+Alt+V",
      search: "Ctrl+Alt+K",
      pet: "Ctrl+Alt+P",
    });
    expect(keyIdToShortcut("Q", "Win32")).toBe("Alt+KeyQ");
    expect(keyIdToShortcut("1", "Win32")).toBe("Alt+Digit1");
  });

  it("uses Control for macOS bindings and keeps Option entry shortcuts", () => {
    expect(getGlobalShortcuts("MacIntel")).toEqual({
      keyboard: "DoubleControl",
      clipboard: "Option+V",
      search: "Option+K",
      pet: "Option+P",
    });
    expect(keyIdToShortcut("Q", "MacIntel")).toBe("Ctrl+KeyQ");
    expect(keyIdToShortcut("1", "MacIntel")).toBe("Ctrl+Digit1");
  });

  it("uses two keys even for macOS fixed entry letters and allows opting out", () => {
    for (const key of ["J", "K", "p", "V"]) {
      expect(keyIdToShortcut(key, "MacIntel")).toBe(`Ctrl+Key${key.toUpperCase()}`);
    }
    expect(bindingModifier("MacIntel")).toBe("Ctrl");
    expect(bindingModifier("MacIntel", false)).toBe("⌘ ⌥");
    expect(keyIdToShortcut("q", "MacIntel", false)).toBe("CommandOrControl+Option+KeyQ");
    expect(keyIdToShortcut("5", "MacIntel", false)).toBe("CommandOrControl+Option+Digit5");
    expect(bindingModifier("Win32", false)).toBe("Alt");
  });

  it("returns readable labels for settings text", () => {
    expect(getGlobalShortcutLabels("MacIntel").keyboard).toBe("双击 Ctrl / Option+J");
    expect(getGlobalShortcutLabels("Win32").search).toBe("Ctrl+Alt+K");
    expect(getGlobalShortcutLabels("MacIntel").search).toBe("Option+K");
  });
});

describe("launcher key on focus changes", () => {
  const press = { key: "a", code: "KeyQ", defaultPrevented: false, repeat: false,
    isComposing: false, ctrlKey: false, metaKey: false, altKey: false };

  it("keeps layout letters and recovers unmapped keys by physical position", () => {
    expect(launcherKey(press)).toBe("A");
    expect(launcherKey({ ...press, key: "й" })).toBe("Q");
    expect(launcherKey({ ...press, key: "Unidentified", code: "Digit4" })).toBe("4");
  });

  it("does not consume IME input, global combinations or repeat events", () => {
    for (const key of ["Dead", "Process", "Tab", "!"]) {
      expect(launcherKey({ ...press, key })).toBeUndefined();
    }
    for (const flag of ["isComposing", "ctrlKey", "altKey", "metaKey", "repeat", "defaultPrevented"]) {
      expect(launcherKey({ ...press, [flag]: true })).toBeUndefined();
    }
  });
});
