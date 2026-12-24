import { loadConfig, saveConfig } from "@/api/config";
import { create } from "zustand";
import type { KeyboardConfig, Page, KeyId, Action, BindingShortcut, ThemeConfig } from "@/types/actions";
import { DEFAULT_THEME } from "@/types/actions";

interface KeyboardState {
  config: KeyboardConfig | null;
  activePageIndex: number;
  loading: boolean;
  error: string | null;
  appIcons: Record<string, string>; // app path → base64 PNG
  favicons: Record<string, string>;
  pluginIcons: Record<string, string>;
  showSettings: boolean;

  // Derived
  activePage: Page | null;
  theme: ThemeConfig;

  // Actions
  setConfig: (config: KeyboardConfig) => void;
  setActivePageIndex: (index: number) => void;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
  setAppIcons: (icons: Record<string, string>) => void;
  setPluginIcons: (icons: Record<string, string>) => void;
  bindKey: (pageIndex: number, keyId: KeyId, action: Action | null, shortcut?: BindingShortcut) => void;
  swapKeys: (pageIndex: number, fromKey: KeyId, toKey: KeyId) => void;
  addPage: (name: string) => void;
  renamePage: (index: number, name: string) => void;
  removePage: (index: number) => void;
  setFavicons: (icons: Record<string, string>) => void;
  setShowSettings: (show: boolean) => void;
  setTheme: (theme: Partial<ThemeConfig>) => void;
}

export const useKeyboardStore = create<KeyboardState>((set, get) => ({
  config: null,
  activePageIndex: 0,
  loading: false,
  error: null,
  appIcons: {},
  favicons: {},
  pluginIcons: {},
  showSettings: false,
  theme: DEFAULT_THEME,

  get activePage() {
    const { config, activePageIndex } = get();
    return config?.pages[activePageIndex] ?? null;
  },
  // theme is a direct property — do NOT use a getter here (Zustand Object.assign loses getters)

  setConfig: (config) => {
    const theme = { ...DEFAULT_THEME, ...config.theme };
    set({
      config: { ...config, theme },
      activePageIndex: 0,
      theme,
    });
  },
  setActivePageIndex: (index) => set({ activePageIndex: index }),
  setLoading: (loading) => set({ loading }),
  setError: (error) => set({ error }),
  setAppIcons: (icons) => set(state => ({ appIcons: { ...state.appIcons, ...icons } })),
  setPluginIcons: (icons) => set({ pluginIcons: icons }),
  setFavicons: (icons) => set((state) => ({ favicons: { ...state.favicons, ...icons } })),
  setShowSettings: (show) => set({ showSettings: show }),

  bindKey: (pageIndex, keyId, action, shortcut) =>
    set((state) => {
      if (!state.config) return state;
      const pages = [...state.config.pages];
      const page = { ...pages[pageIndex] };
      page.keys = { ...page.keys };
      if (action) {
        const pref = shortcut ?? page.keys[keyId]?.shortcut;
        page.keys[keyId] = pref ? { action, shortcut: pref } : { action };
      } else {
        delete page.keys[keyId];
      }
      pages[pageIndex] = page;
      return { config: { ...state.config, pages } };
    }),

  swapKeys: (pageIndex, fromKey, toKey) =>
    set((state) => {
      if (!state.config) return state;
      const pages = [...state.config.pages];
      const page = { ...pages[pageIndex] };
      const keys = { ...page.keys };
      const tmp = keys[fromKey];
      keys[fromKey] = keys[toKey] ?? { action: null };
      keys[toKey] = tmp ?? { action: null };
      page.keys = keys;
      pages[pageIndex] = page;
      return { config: { ...state.config, pages } };
    }),

  addPage: (name) =>
    set((state) => {
      if (!state.config) return state;
      const pages = [...state.config.pages, { name, keys: {} }];
      return { config: { ...state.config, pages }, activePageIndex: pages.length - 1 };
    }),

  renamePage: (index, name) =>
    set((state) => {
      if (!state.config) return state;
      const pages = [...state.config.pages];
      pages[index] = { ...pages[index], name };
      return { config: { ...state.config, pages } };
    }),

  removePage: (index) =>
    set((state) => {
      if (!state.config || state.config.pages.length <= 1) return state;
      const pages = state.config.pages.filter((_, i) => i !== index);
      const cur = state.activePageIndex;
      const newActive = cur >= pages.length ? pages.length - 1 : cur > index ? cur - 1 : cur === index ? Math.max(0, index - 1) : cur;
      return { config: { ...state.config, pages }, activePageIndex: newActive };
    }),

  setTheme: (partial) =>
    set((state) => {
      if (!state.config) return state;
      const current = state.config.theme ?? DEFAULT_THEME;
      const newTheme = { ...current, ...partial };
      return {
        // Update both the direct `theme` property (for selectors/re-renders)
        // AND config.theme (for persistence)
        theme: newTheme,
        config: {
          ...state.config,
          theme: newTheme,
        },
      };
    }),
}));

/** Keep the latest edit responsive while disk saves for this window finish in order. */
export async function persistKeyboardEdit(base: KeyboardConfig, next: KeyboardConfig) {
  const apply = (config: KeyboardConfig) => useKeyboardStore.setState((state) => ({
    config,
    theme: config.theme ?? state.theme,
    activePageIndex: Math.min(state.activePageIndex, Math.max(0, config.pages.length - 1)),
  }));
  apply(next);
  try {
    const saved = await saveConfig(base, next);
    if (useKeyboardStore.getState().config === next) apply(saved);
    return saved;
  } catch (error) {
    const current = await loadConfig();
    if (useKeyboardStore.getState().config === next) apply(current);
    throw error;
  }
}
