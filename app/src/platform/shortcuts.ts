export type GlobalShortcutId = "keyboard" | "clipboard" | "search" | "pet";

export type GlobalShortcutMap = Record<GlobalShortcutId, string>;

export function isMacPlatform(platform = globalThis.navigator?.platform ?? ""): boolean {
  return platform.toLowerCase().startsWith("mac");
}

export function isWindowsPlatform(platform = globalThis.navigator?.platform ?? ""): boolean {
  return platform.toLowerCase().startsWith("win");
}

export function getGlobalShortcuts(platform = navigator.platform): GlobalShortcutMap {
  if (isMacPlatform(platform)) {
    return {
      keyboard: "DoubleControl",
      clipboard: "Option+V",
      search: "Option+K",
      pet: "Option+P",
    };
  }

  return {
    keyboard: "Ctrl+Alt+J",
    clipboard: "Ctrl+Alt+V",
    search: "Ctrl+Alt+K",
    pet: "Ctrl+Alt+P",
  };
}

export function getGlobalShortcutLabels(platform = navigator.platform): GlobalShortcutMap {
  if (isMacPlatform(platform)) {
    return {
      keyboard: "双击 Ctrl / Option+J",
      clipboard: "Option+V",
      search: "Option+K",
      pet: "Option+P",
    };
  }

  return {
    ...getGlobalShortcuts(platform),
    keyboard: "双击 Ctrl / Ctrl+Alt+J",
  };
}

export function bindingModifier(platform = navigator.platform, macCtrlShortcuts = true): string {
  if (!isMacPlatform(platform)) return "Alt";
  return macCtrlShortcuts ? "Ctrl" : "⌘ ⌥";
}

export function keyIdToShortcut(keyId: string, platform = navigator.platform, macCtrlShortcuts = true): string {
  const normalizedKey = keyId.toUpperCase();
  const keyPart = /^\d$/.test(normalizedKey) ? `Digit${normalizedKey}` : `Key${normalizedKey}`;
  if (isMacPlatform(platform) && !macCtrlShortcuts) {
    return `CommandOrControl+Option+${keyPart}`;
  }
  return `${bindingModifier(platform, macCtrlShortcuts)}+${keyPart}`;
}

type LauncherPress = Pick<KeyboardEvent, "key" | "code" | "defaultPrevented" | "repeat" | "isComposing" | "metaKey" | "ctrlKey" | "altKey">;

// Keep the current layout's letter when available. During an input-source
// switch WebKit can report a non-Latin character or an unidentified key.
export function launcherKey(event: LauncherPress): string | undefined {
  if (event.defaultPrevented || event.repeat || event.isComposing ||
      event.metaKey || event.ctrlKey || event.altKey) return;
  if (/^[a-z0-9]$/i.test(event.key)) return event.key.toUpperCase();
  if (event.key !== "Unidentified" && !/^[^\x00-\x7f]$/.test(event.key)) return;
  return /^Key([A-Z])$/.exec(event.code)?.[1] ??
    /^Digit([0-9])$/.exec(event.code)?.[1];
}
