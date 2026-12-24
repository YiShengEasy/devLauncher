import { BUILTIN_FEATURES, BUILTIN_GROUPS, catalogFeature, type BuiltinFeature } from "@/builtins/catalog";
import { t } from "@/i18n";
import { KEY_ROWS, type BindingShortcut, type KeyId, type KeyboardConfig, type Page } from "@/types/actions";

export const activePageKey = "devlauncher.keyboard.activePage";
export const savedBindingKey = "devlauncher.keyboard.savedRevision";

export function canBindTool(feature?: BuiltinFeature): feature is BuiltinFeature {
  return !!feature && BUILTIN_GROUPS.some(group => group.features.includes(feature));
}

export type Slot = { page: number; key: KeyId };
const keys = KEY_ROWS.flat();

export function toolSlots(config: KeyboardConfig, feature: BuiltinFeature): Slot[] {
  return config.pages.flatMap(({ keys: bindings }, page) => keys.flatMap(key => {
    const action = bindings[key]?.action;
    return action?.type === "builtin" && catalogFeature(action.feature) === feature ? [{ page, key }] : [];
  }));
}

export function newPageName(pages: Page[]) {
  if (!pages.length) return t("常用", "Favorites");
  let n = pages.length + 1;
  while (pages.some(page => page.name === t(`页面 ${n}`, `Page ${n}`))) n++;
  return t(`页面 ${n}`, `Page ${n}`);
}

// Commit a move as one edit against the original snapshot. save_config rejects
// changes to pages made in a different window since that snapshot was loaded.
export function bindTool(base: KeyboardConfig, feature: BuiltinFeature, from: Slot | undefined,
    to: Slot, shortcut: BindingShortcut): KeyboardConfig {
  const pages = [...base.pages];
  const source = from && pages[from.page]?.keys[from.key];
  if (!canBindTool(feature) || !keys.includes(to.key)
    || (from && (source?.action?.type !== "builtin" || catalogFeature(source.action.feature) !== feature))) {
    throw new Error(t("绑定已变更，请重新载入。", "Binding changed. Reload the keyboard."));
  }
  if (to.page === pages.length) pages.push({ name: newPageName(pages), keys: {} });
  if (from) {
    pages[from.page] = { ...pages[from.page], keys: { ...pages[from.page].keys } };
    delete pages[from.page].keys[from.key];
  }
  const page = pages[to.page];
  if (!page || page.keys[to.key]?.action) throw new Error(t("请选择空键。", "Choose an empty key."));
  const action = source?.action ?? { type: "builtin", name: BUILTIN_FEATURES[feature].name, feature };
  pages[to.page] = { ...page, keys: { ...page.keys, [to.key]: { action, shortcut } } };
  return { ...base, pages };
}
