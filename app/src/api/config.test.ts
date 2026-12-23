import { describe, expect, it } from "vitest";
import type { Action, WorkflowDefinition } from "@/types/actions";
import { DEFAULT_THEME, PET_CUSTOM_ACTION_SLOT_COUNT } from "@/types/actions";
import { normalizeConfig, toRawConfig } from "./config";
import { useKeyboardStore } from "@/store/useKeyboardStore";

const clipboardAction: Action = {
  type: "builtin",
  name: "剪切板",
  feature: "clipboard",
};

const jsonAction: Action = {
  type: "builtin",
  name: "JSON",
  feature: "json",
};

const urlAction: Action = {
  type: "url",
  name: "Open Docs",
  target: "https://example.com",
};

const scriptAction: Action = {
  type: "script",
  name: "Echo",
  shell: "terminal",
  content: "echo hello",
};

const pluginAction: Action = {
  type: "plugin",
  name: "Open Hello WebView",
  pluginId: "devlauncher.examples.hello",
  actionId: "open",
};

const workflow: WorkflowDefinition = {
  id: "workflow-test",
  name: "Start project",
  description: "Start and wait",
  enabled: true,
  failurePolicy: "stop",
  schedule: { enabled: true, intervalMinutes: 30 },
  steps: [
    {
      id: "step-test",
      name: "Open docs",
      enabled: true,
      action: urlAction,
      condition: { type: "always" },
      completion: { type: "action_resolved" },
      delayMs: 0,
    },
  ],
  createdAt: "2026-07-18T00:00:00.000Z",
  updatedAt: "2026-07-18T00:00:00.000Z",
};

describe("config normalization", () => {
  it("moves shortcut preferences with actions and removes them on unbind", () => {
    const shortcut = { scope: "app", app: "Editor", modifier: "cmdOption" } as const;
    const config = normalizeConfig({ pages: [{
      name: "Tools", keys: { A: clipboardAction, B: jsonAction }, shortcuts: { A: shortcut, C: shortcut },
    }] });
    const store = useKeyboardStore.getState();
    store.setConfig(config);
    const page = () => toRawConfig(useKeyboardStore.getState().config!).pages[0];
    expect(config.macCtrlShortcuts).toBe(true);
    expect(page().shortcuts).toEqual({ A: shortcut });
    store.swapKeys(0, "A", "B");
    expect(page().shortcuts).toEqual({ B: shortcut });
    expect(page().keys.B).toEqual(clipboardAction);
    store.bindKey(0, "B", jsonAction);
    expect(page().shortcuts).toEqual({ B: shortcut });
    store.bindKey(0, "B", null);
    expect(page()).toEqual({ name: "Tools", keys: { A: jsonAction } });
    store.bindKey(0, "B", clipboardAction, { scope: "keyboard" });
    expect(page().shortcuts).toEqual({ B: { scope: "keyboard" } });
  });

  it("defaults old theme configs to minimal icons with key labels", () => {
    const config = normalizeConfig({
      pages: [],
      theme: {
        bgColor: "#111827",
      },
    });

    expect(config.theme).toEqual({
      ...DEFAULT_THEME,
      bgColor: "#111827",
      showKeyLabels: true,
      iconSkin: "minimal",
      keyboardSkin: "original",
      keycapOpacity: 88,
      keyboardScale: 100,
    });
  });

  it("falls back to minimal for unknown icon skins", () => {
    const config = normalizeConfig({ pages: [], theme: { iconSkin: "unknown" } });
    expect(config.theme?.iconSkin).toBe("minimal");
  });

  it.each(["original", "silver", "graphite"])("preserves %s independently of icons and glass settings", keyboardSkin => {
    const theme = { keyboardSkin, keycapOpacity: 75, bgColor: "#152031", bgOpacity: 0.7, iconSkin: "classic" };
    const config = normalizeConfig({ pages: [], theme });
    expect(normalizeConfig(toRawConfig(config)).theme).toMatchObject(theme);
  });

  it("keeps the original keyboard for unknown skins", () => {
    expect(normalizeConfig({ pages: [], theme: { keyboardSkin: "unknown" } }).theme?.keyboardSkin).toBe("original");
  });

  it("keeps ink and interaction settings across skin changes and toggling the background off", () => {
    const ink = { keyboardScene: "ink", sceneOpacity: 79, sceneSpeed: 120, sceneInteraction: false };
    const config = normalizeConfig({ pages: [], theme: { ...ink, keyboardSkin: "silver" } });
    const reloaded = normalizeConfig(toRawConfig(config));
    expect(reloaded.theme).toMatchObject({ ...ink, keyboardSkin: "silver" });
    const off = normalizeConfig(toRawConfig({
      ...reloaded, theme: { ...reloaded.theme!, keyboardScene: "off", keyboardSkin: "graphite" },
    }));
    expect(off.theme).toMatchObject({ ...ink, keyboardScene: "off", keyboardSkin: "graphite" });
  });

  it("defaults to a static keyboard and bounds scene settings", () => {
    expect(normalizeConfig({ pages: [] }).theme?.keyboardScene).toBe("off");
    const theme = { keyboardScene: "unknown", sceneOpacity: -1, sceneSpeed: 999 };
    expect(normalizeConfig({ pages: [], theme }).theme).toMatchObject({
      keyboardScene: "off", sceneOpacity: 10, sceneSpeed: 150, sceneInteraction: true,
    });
  });

  it.each([[0, 35], [101, 100], [85.6, 86], [NaN, 88]])("normalizes keycap opacity %s to %s", (value, expected) => {
    expect(normalizeConfig({ pages: [], theme: { keycapOpacity: value } }).theme?.keycapOpacity).toBe(expected);
  });

  it.each(["classic", "minimal"])("preserves keyboard size and %s icons across theme changes and reloading", iconSkin => {
    const config = normalizeConfig({
      pages: [{ name: "开发", keys: { Q: clipboardAction } }],
      theme: { keyboardScale: 107, showKeyLabels: false, iconSkin },
    });
    const raw = toRawConfig({ ...config, theme: { ...config.theme!, bgColor: "#17130f" } });
    const reloaded = normalizeConfig(raw);
    expect(reloaded.theme).toMatchObject({ keyboardScale: 107, showKeyLabels: false, iconSkin, bgColor: "#17130f" });
    expect(reloaded.pages).toEqual(config.pages);
  });

  it("defaults to Ctrl and preserves the legacy shortcut preference on save", () => {
    const config = normalizeConfig({ pages: [] });
    expect(config.macCtrlShortcuts).toBe(true);
    expect(normalizeConfig(toRawConfig({ ...config, macCtrlShortcuts: false })).macCtrlShortcuts).toBe(false);
  });

  it("adds an empty pet menu for old configs", () => {
    const config = normalizeConfig({ pages: [], pet: { codex: { enabled: true } } });

    expect(config.pet?.codex.enabled).toBe(true);
    expect(config.pet?.menu.customActions).toEqual([null, null, null]);
    expect(config.schemaVersion).toBe(1);
    expect(config.revision).toBe(0);
    expect(config.workflows).toEqual([]);
  });

  it("pads short pet custom action arrays to three slots", () => {
    const config = normalizeConfig({
      pages: [],
      pet: {
        codex: { enabled: false },
        menu: { customActions: [clipboardAction] },
      },
    });

    expect(config.pet?.menu.customActions).toEqual([clipboardAction, null, null]);
  });

  it("caps pet custom action arrays to three slots when saving", () => {
    const raw = toRawConfig({
      pages: [],
      theme: undefined,
      pet: {
        codex: { enabled: false },
        menu: { customActions: [clipboardAction, jsonAction, urlAction, scriptAction] },
      },
    });

    expect(raw.pet?.menu?.customActions).toHaveLength(PET_CUSTOM_ACTION_SLOT_COUNT);
    expect(raw.pet?.menu?.customActions).toEqual([clipboardAction, jsonAction, urlAction]);
  });

  it("preserves plugin actions when loading and saving config", () => {
    const config = normalizeConfig({
      pages: [
        {
          name: "默认",
          keys: {
            Q: pluginAction,
          },
        },
      ],
      pet: {
        menu: {
          customActions: [pluginAction],
        },
      },
    });

    const page = config.pages[0]!;
    const binding = page.keys.Q!;
    expect(binding.action).toEqual(pluginAction);
    expect(config.pet?.menu.customActions[0]).toEqual(pluginAction);

    const raw = toRawConfig(config);
    const rawPage = raw.pages[0]!;
    const rawAction = rawPage.keys.Q!;
    expect(rawAction).toEqual(pluginAction);
    expect(raw.pet?.menu?.customActions?.[0]).toEqual(pluginAction);
  });

  it("round-trips workflows and workflow keyboard bindings", () => {
    const workflowAction: Action = {
      type: "workflow",
      name: workflow.name,
      workflowId: workflow.id,
    };
    const config = normalizeConfig({
      schemaVersion: 2,
      revision: 4,
      workflows: [workflow],
      pages: [{ name: "默认", keys: { D: workflowAction } }],
    });

    expect(config.workflows).toEqual([workflow]);
    expect(config.pages[0]?.keys.D?.action).toEqual(workflowAction);

    const raw = toRawConfig(config);
    expect(raw.schemaVersion).toBe(2);
    expect(raw.revision).toBe(4);
    expect(raw.workflows).toEqual([workflow]);
    expect(raw.pages[0]?.keys.D).toEqual(workflowAction);
  });
});
