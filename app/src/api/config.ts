import { invoke } from "@tauri-apps/api/core";
import type { KeyboardConfig, Action, PetConfig, ThemeConfig, WidgetConfig, WorkflowDefinition } from "@/types/actions";
import { DEFAULT_PET_CONFIG, DEFAULT_THEME, PET_CUSTOM_ACTION_SLOT_COUNT } from "@/types/actions";

// 从 Rust 序列化的 Page 结构，keys 是 Record<string, Action>
interface RawPage {
  name: string;
  keys: Record<string, Action>;
}

interface RawPetMenuConfig {
  customActions?: Array<Action | null>;
}

interface RawPetConfig {
  codex?: {
    enabled?: boolean;
  };
  menu?: RawPetMenuConfig;
}

interface RawConfig {
  pages: RawPage[];
  macCtrlShortcuts?: boolean;
  theme?: Partial<Omit<ThemeConfig, "iconSkin" | "keyboardSkin">> & { iconSkin?: string; keyboardSkin?: string };
  pet?: RawPetConfig;
  widget?: WidgetConfig;
  schemaVersion?: number;
  revision?: number;
  workflows?: WorkflowDefinition[];
}

export function normalizePetCustomActions(actions?: Array<Action | null>): Array<Action | null> {
  return Array.from({ length: PET_CUSTOM_ACTION_SLOT_COUNT }, (_, index) => actions?.[index] ?? null);
}

function normalizePetConfig(pet?: RawPetConfig): PetConfig {
  return {
    ...DEFAULT_PET_CONFIG,
    ...pet,
    codex: {
      enabled: false,
      ...pet?.codex,
    },
    menu: {
      customActions: normalizePetCustomActions(pet?.menu?.customActions),
    },
  };
}

export function normalizeTheme(theme?: RawConfig["theme"]): ThemeConfig {
  const opacity = theme?.keycapOpacity ?? DEFAULT_THEME.keycapOpacity;
  return {
    ...DEFAULT_THEME,
    ...theme,
    iconSkin: theme?.iconSkin === "classic" ? "classic" : DEFAULT_THEME.iconSkin,
    keyboardSkin: theme?.keyboardSkin === "silver" || theme?.keyboardSkin === "graphite"
      ? theme.keyboardSkin : DEFAULT_THEME.keyboardSkin,
    keycapOpacity: Number.isFinite(opacity)
      ? Math.max(35, Math.min(100, Math.round(opacity))) : DEFAULT_THEME.keycapOpacity,
  };
}

// 将 Rust 返回的原始 config 转换为前端 KeyboardConfig 格式
export function normalizeConfig(raw: RawConfig): KeyboardConfig {
  return {
    schemaVersion: raw.schemaVersion ?? 1,
    revision: raw.revision ?? 0,
    macCtrlShortcuts: raw.macCtrlShortcuts ?? true,
    pages: raw.pages.map((p) => ({
      name: p.name,
      keys: Object.fromEntries(
        Object.entries(p.keys).map(([k, action]) => [k, { action }])
      ),
    })),
    theme: normalizeTheme(raw.theme),
    pet: normalizePetConfig(raw.pet),
    widget: {
      shortcuts: raw.widget?.shortcuts ?? [],
    },
    workflows: raw.workflows ?? [],
  };
}

export function toRawConfig(config: KeyboardConfig): RawConfig {
  return {
    schemaVersion: Math.max(2, config.schemaVersion ?? 1),
    revision: config.revision ?? 0,
    macCtrlShortcuts: config.macCtrlShortcuts ?? true,
    pages: config.pages.map((p) => ({
      name: p.name,
      keys: Object.fromEntries(
        Object.entries(p.keys)
          .filter(([, v]) => v.action !== null)
          .map(([k, v]) => [k, v.action as Action])
      ),
    })),
    theme: config.theme,
    workflows: config.workflows ?? [],
    widget: {
      shortcuts: config.widget?.shortcuts ?? [],
    },
    pet: config.pet ? {
      ...config.pet,
      menu: {
        customActions: normalizePetCustomActions(config.pet.menu?.customActions),
      },
    } : normalizePetConfig(undefined),
  };
}

export async function loadConfig(): Promise<KeyboardConfig> {
  const raw = await invoke<RawConfig>("load_config");
  return normalizeConfig(raw);
}

// Keep rapid edits from one window in input order. Each carries its own edit baseline.
let pendingSave: Promise<void> = Promise.resolve();

export function saveConfig(base: KeyboardConfig, next: KeyboardConfig): Promise<KeyboardConfig> {
  const args = { base: toRawConfig(base), config: toRawConfig(next) };
  const saving = pendingSave.then(() => invoke<RawConfig>("save_config", args)).then(normalizeConfig);
  pendingSave = saving.then(() => {}, () => {});
  return saving;
}

export async function getConfigPath(): Promise<string> {
  return invoke<string>("get_config_path");
}
