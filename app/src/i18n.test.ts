import { describe, expect, it } from "vitest";
import { resolveLocale } from "./i18n";
import { recentSearchFilter } from "./launcher/actionIndex";

describe("language preference", () => {
  it("prefers the saved language and falls back to the device", () => {
    expect(resolveLocale("en", "zh-CN")).toBe("en");
    expect(resolveLocale("zh", "en-US")).toBe("zh");
    expect(resolveLocale(null, "en-GB")).toBe("en");
    expect(resolveLocale("invalid", "zh-Hant")).toBe("zh");
  });
  it("keeps filter identifiers and user queries intact", () => {
    expect(recentSearchFilter("Recent projects MyApp")).toEqual({ filter: "最近项目", term: "MyApp" });
    expect(recentSearchFilter("Clipboard history: Hello")).toEqual({ filter: "剪贴记录", term: "Hello" });
    expect(recentSearchFilter("MyApp Clipboard history")).toBeUndefined();
  });
});

it("loads English for a new window without translating stored identifiers", async () => {
  const { vi } = await import("vitest");
  vi.resetModules();
  vi.stubGlobal("window", {
    navigator: { language: "zh-CN" },
    localStorage: { getItem: () => "en" },
  });
  try {
    const { t, locale } = await import("./i18n");
    expect(locale).toBe("en");
    expect(t("设置", "Settings")).toBe("Settings");
    vi.unstubAllGlobals();
    const { ACTION_TYPE_META, SYSTEM_PRESETS } = await import("./types/actions");
    expect(ACTION_TYPE_META.app.label).toBe("App");
    expect(Object.values(ACTION_TYPE_META).map(meta => meta.label).join(" ")).not.toMatch(/[一-龥]/);
    expect(SYSTEM_PRESETS.map(item => item.name).join(" ")).not.toMatch(/[一-龥]/);
    const { filterLabel } = await import("./launcher/actionIndex");
    expect(filterLabel("最近项目")).toBe("Recent projects");
    const { islandShortcuts } = await import("./entry/IslandEntryApp");
    expect(islandShortcuts[0]).toMatchObject({ label: "Search", command: "show_search_window" });
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
