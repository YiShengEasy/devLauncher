import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { normalizeConfig, toRawConfig } from "@/api/config";
import { persistKeyboardEdit, useKeyboardStore } from "./useKeyboardStore";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

afterEach(() => vi.resetAllMocks());

describe("desktop config saves", () => {
  const base = normalizeConfig({ pages: [], revision: 1 });
  const blue = { ...base, theme: { ...base.theme!, bgColor: "#112233" } };
  const green = { ...blue, theme: { ...blue.theme, bgColor: "#004422" } };

  it("preserves edit order and adopts the merged disk response", async () => {
    const committed = { ...green, schemaVersion: 2, revision: 4, pages: [{ name: "CLI page", keys: {} }] };
    vi.mocked(invoke)
      .mockResolvedValueOnce(toRawConfig({ ...blue, revision: 3 }))
      .mockResolvedValueOnce(toRawConfig(committed));
    const a = persistKeyboardEdit(base, blue);
    const b = persistKeyboardEdit(blue, green);
    expect(useKeyboardStore.getState().theme.bgColor).toBe("#004422");
    await Promise.all([a, b]);
    expect(invoke).toHaveBeenNthCalledWith(1, "save_config", { base: toRawConfig(base), config: toRawConfig(blue) });
    expect(invoke).toHaveBeenNthCalledWith(2, "save_config", { base: toRawConfig(blue), config: toRawConfig(green) });
    expect(useKeyboardStore.getState().config).toEqual(committed);
  });

  it("reloads the saved theme and surfaces a conflict to the caller", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("配置冲突")
      .mockResolvedValueOnce(toRawConfig({ ...green, revision: 3 }));
    await expect(persistKeyboardEdit(base, blue)).rejects.toBe("配置冲突");
    expect(invoke).toHaveBeenLastCalledWith("load_config");
    expect(useKeyboardStore.getState().theme.bgColor).toBe("#004422");
  });
});
