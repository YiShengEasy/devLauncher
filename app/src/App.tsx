import { islandEditKey } from "./entry/islandPreferences";
import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "./i18n";
import { ContextMenu } from "@base-ui/react/context-menu";
import { Button, Input } from "@/components/ui/controls";
import { lazy, Suspense, useEffect, useState, useCallback, useRef, type CSSProperties } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import gsap from "gsap";
import { persistKeyboardEdit, useKeyboardStore } from "@/store/useKeyboardStore";
import { loadConfig, saveConfig } from "@/api/config";
import { loadActionImages } from "@/icons/actionImages";
import { KeyboardLandscape } from "@/components/keyboardScenes/KeyboardLandscape";
import { KeyboardPanel } from "@/components/KeyboardPanel";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { KeyboardHeader } from "@/components/KeyboardHeader";
import { isMacPlatform, launcherKey } from "@/platform/shortcuts";
import { hideMainWindowToTray, minimizeMainWindow } from "@/mainWindowControl";
import type { Action, BindingShortcut, KeyId, KeyboardConfig, ThemeConfig } from "@/types/actions";
import { AddIcon, DeleteIcon, RenameIcon } from "@/icons";
import { executeKeyboardAction } from "@/launcher/actionExecutor";
import { animateDialogEnter, animatePanelEnter } from "@/motion/presets";
import { useGsapContext } from "@/motion/useGsapContext";
import { useReducedMotion } from "@/motion/useReducedMotion";
import {
  dismissPermissionFeatureForSession,
  getPermissionHealthIssue,
  markPermissionFeatureUsed,
  openPermissionSettings,
  recordConfiguredPermissionFeatures,
  type PermissionHealthIssue,
} from "@/permissions/permissionHealth";
import { listInstalledPlugins } from "@/plugins/api";
import { pluginIconSrc } from "@/plugins/registry";
import "./index.css";

const SettingsPanel = lazy(() => import("@/components/SettingsPanel").then(m => ({ default: m.SettingsPanel })));
const BindingModal = lazy(() => import("@/components/BindingModal").then(m => ({ default: m.BindingModal })));

const KEYBOARD_RETURN_ANIMATION_KEY = "devlauncher:keyboard-return-animation";
const PET_ACTION_STATE_KEY = "devlauncher:pet-action-state";

function setPetActionState(action: "cozy" | "keyboardJump") {
  window.localStorage.setItem(PET_ACTION_STATE_KEY, action);
}

// Hex to rgba helper
function hexToRgba(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

function launcherShellBackground(theme: ThemeConfig): string {
  const bgColor = theme.bgColor.toLowerCase();
  const borderColor = theme.borderColor.toLowerCase();
  const isWarm = bgColor === "#17130f";
  const isAurora = borderColor.startsWith("#848eb2");

  if (isWarm) {
    return [
      "linear-gradient(90deg, rgba(255,232,198,0.011) 1px, transparent 1px) 0 0 / 39px 39px",
      "linear-gradient(0deg, rgba(255,232,198,0.008) 1px, transparent 1px) 0 0 / 39px 39px",
      "radial-gradient(circle at 98% 29%, rgba(132,63,62,0.18), transparent 18%)",
      "radial-gradient(circle at 18% 4%, rgba(98,68,40,0.22), transparent 30%)",
      "radial-gradient(circle at 8% 96%, rgba(105,61,50,0.45), transparent 24%)",
      hexToRgba(theme.bgColor, theme.bgOpacity),
    ].join(", ");
  }

  if (isAurora) {
    return [
      "linear-gradient(90deg, rgba(255,255,255,0.012) 1px, transparent 1px) 0 0 / 39px 39px",
      "linear-gradient(0deg, rgba(255,255,255,0.008) 1px, transparent 1px) 0 0 / 39px 39px",
      "radial-gradient(circle at 88% 13%, rgba(205,89,84,0.24), transparent 22%)",
      "radial-gradient(circle at 66% 8%, rgba(94,73,178,0.28), transparent 30%)",
      "radial-gradient(circle at 11% 96%, rgba(116,58,128,0.42), transparent 28%)",
      hexToRgba(theme.bgColor, theme.bgOpacity),
    ].join(", ");
  }

  return [
    "linear-gradient(90deg, rgba(255,255,255,0.012) 1px, transparent 1px) 0 0 / 39px 39px",
    "linear-gradient(0deg, rgba(255,255,255,0.008) 1px, transparent 1px) 0 0 / 39px 39px",
    "radial-gradient(circle at 98% 29%, rgba(160,70,70,0.18), transparent 18%)",
    "radial-gradient(circle at 18% 4%, rgba(43,55,131,0.22), transparent 30%)",
    "radial-gradient(circle at 8% 96%, rgba(113,58,77,0.47), transparent 24%)",
    hexToRgba(theme.bgColor, theme.bgOpacity),
  ].join(", ");
}

export default function App() {
  const {
    config, activePageIndex,
    loading, error,
    setConfig, setLoading, setError, setActivePageIndex,
    addPage, renamePage, removePage,
    showSettings, setShowSettings, theme,
  } = useKeyboardStore();

  const bindingBase = useRef<{ config: KeyboardConfig; pageIndex: number } | null>(null);
  const [islandEdit, setIslandEdit] = useState<string>();
  const clearIslandEdit = useCallback(() => setIslandEdit(undefined), []);
  useEffect(() => {
    function edit(event: StorageEvent) {
      if (event.key !== islandEditKey || !event.newValue) return;
      setIslandEdit(event.newValue);
      setAccountRequest(0);
      setSetupRequested(false);
      setShowSettings(true);
    }
    window.addEventListener("storage", edit);
    return () => window.removeEventListener("storage", edit);
  }, [setShowSettings]);
  const [bindingKey, setBindingKey] = useState<KeyId | null>(null);
  const [permissionIssue, setPermissionIssue] = useState<PermissionHealthIssue | null>(null);
  // Tab editing state
  const [editingTabIndex, setEditingTabIndex] = useState<number | null>(null);
  const [editingName, setEditingName] = useState("");
  const [confirmRequest, setConfirmRequest] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    onConfirm: () => void;
  } | null>(null);
  const [notice, setNotice] = useState<{ message: string; tone: "error" | "success" } | null>(null);
  const [shortcutIssue, setShortcutIssue] = useState("");
  const [shortcutRetry, setShortcutRetry] = useState(0);
  const pagesRef = useRef<HTMLElement>(null);
  const rootPanelRef = useRef<HTMLDivElement>(null);
  const [accountRequest, setAccountRequest] = useState(0);
  const [setupRequested, setSetupRequested] = useState(false);
  const settingsDialogRef = useRef<HTMLDivElement>(null);

  const reducedMotion = useReducedMotion();
  const noticeTimerRef = useRef<number | null>(null);

  const showNotice = useCallback((message: string, tone: "error" | "success" = "error") => {
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    setNotice({ message, tone });
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice(null);
      noticeTimerRef.current = null;
    }, 4200);
  }, []);

  useEffect(() => () => {
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
  }, []);

  const resetKeyboardPanelVisualState = useCallback(() => {
    const panel = rootPanelRef.current;
    if (panel) {
      gsap.killTweensOf(panel, "opacity");
      gsap.set(panel, { clearProps: "opacity" });
    }
  }, []);

  const playKeyboardReturnTimeline = useCallback(() => {
    if (rootPanelRef.current) animatePanelEnter(rootPanelRef.current, reducedMotion);
  }, [reducedMotion]);

  useGsapContext(rootPanelRef, () => {
    if (!rootPanelRef.current) return;
    animatePanelEnter(rootPanelRef.current, reducedMotion);
  }, [reducedMotion]);

  useEffect(() => {
    const handleWindowFocus = () => {
      if (document.hidden) return;
      const shouldAnimateReturn = window.localStorage.getItem(KEYBOARD_RETURN_ANIMATION_KEY) === "1";
      if (shouldAnimateReturn) {
        window.localStorage.removeItem(KEYBOARD_RETURN_ANIMATION_KEY);
      }

      resetKeyboardPanelVisualState();
      if (shouldAnimateReturn && rootPanelRef.current) {
        playKeyboardReturnTimeline();
      }
    };

    window.addEventListener("focus", handleWindowFocus);
    document.addEventListener("visibilitychange", handleWindowFocus);
    return () => {
      window.removeEventListener("focus", handleWindowFocus);
      document.removeEventListener("visibilitychange", handleWindowFocus);
    };
  }, [playKeyboardReturnTimeline, resetKeyboardPanelVisualState]);

  useGsapContext(settingsDialogRef, () => {
    if (!showSettings || !settingsDialogRef.current) return;
    animateDialogEnter(settingsDialogRef.current, reducedMotion);
  }, [showSettings, reducedMotion]);

  const refreshPluginIcons = useCallback(async () => {
    try {
      const plugins = await listInstalledPlugins();
      const icons = Object.fromEntries(
        plugins
          .filter((plugin) => plugin.enabled)
          .map((plugin) => [plugin.id, pluginIconSrc(plugin.iconPath)])
          .filter((entry): entry is [string, string] => Boolean(entry[1])),
      );
      useKeyboardStore.getState().setPluginIcons(icons);
    } catch (e) {
      console.warn("[DevLauncher] listInstalledPlugins failed:", e);
      useKeyboardStore.getState().setPluginIcons({});
    }
  }, []);

  // Load config on mount
  useEffect(() => {
    async function init() {
      setLoading(true);
      setError(null);
      try {
        const cfg = await loadConfig();
        setConfig(cfg);
      } catch (e) {
        setError(nativeMessage(e));
      } finally {
        setLoading(false);
      }
    }
    init();
  }, []);

  // Project Tasks saves workflows from a separate Tauri window. Refresh the
  // in-memory config before the user binds a key, otherwise a later binding
  // save could overwrite the workflow that was just discovered.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    listen("projecttasks-workflow-saved", async () => {
      try {
        const nextConfig = await loadConfig();
        const current = useKeyboardStore.getState();
        useKeyboardStore.setState({ config: nextConfig, theme: nextConfig.theme ?? current.theme });
        showNotice(tr("已同步项目任务工作流", "Project tasks synced"), "success");
      } catch (error) {
        showNotice(tr(`同步项目任务失败：${nativeMessage(error)}`, `Could not sync project tasks: ${nativeMessage(error)}`));
      }
    }).then((dispose) => {
      unlisten = dispose;
    }).catch(console.error);
    return () => {
      unlisten?.();
    };
  }, [showNotice]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    listen("workflow-config-saved", async () => {
      try {
        const nextConfig = await loadConfig();
        const current = useKeyboardStore.getState();
        useKeyboardStore.setState({ config: nextConfig, theme: nextConfig.theme ?? current.theme });
        showNotice(tr("工作流配置已同步", "Workflows synced"), "success");
      } catch (error) {
        showNotice(tr(`同步工作流失败：${nativeMessage(error)}`, `Could not sync workflows: ${nativeMessage(error)}`));
      }
    }).then((dispose) => {
      unlisten = dispose;
    }).catch(console.error);
    return () => {
      unlisten?.();
    };
  }, [showNotice]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    refreshPluginIcons();
    listen("plugins-changed", () => {
      refreshPluginIcons();
    }).then((fn) => {
      unlisten = fn;
    }).catch(console.error);
    return () => {
      unlisten?.();
    };
  }, [refreshPluginIcons]);

  useEffect(() => {
    if (!config) return;
    const actions = config.pages.flatMap(page => Object.values(page.keys).map(binding => binding.action));
    loadActionImages([...actions, ...(config.pet?.menu.customActions ?? [])]);
  }, [config]);

  useEffect(() => {
    recordConfiguredPermissionFeatures(config);
    let cancelled = false;
    const timer = window.setTimeout(() => {
      getPermissionHealthIssue()
        .then((issue) => {
          if (!cancelled) setPermissionIssue(issue);
        })
        .catch((err) => {
          console.warn("permission health check failed", err);
        });
    }, 900);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [config]);

  const refreshPermissionIssue = useCallback(async () => {
    try {
      setPermissionIssue(await getPermissionHealthIssue());
    } catch (err) {
      console.warn("permission health refresh failed", err);
    }
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    const open = (accounts: boolean) => {
      setSetupRequested(false);
      if (accounts) setAccountRequest(previous => previous + 1);
      else setAccountRequest(0);
      setShowSettings(true);
    };
    if (new URLSearchParams(location.search).get("view") === "webaccounts") open(true);
    listen<string | null>("open-settings", ({ payload }) => {
      open(payload === "webaccounts");
    }).then((fn) => {
      unlisten = fn;
    }).catch(console.error);
    return () => {
      unlisten?.();
    };
  }, [setShowSettings]);
  // Extract app icons from .exe files.

  // Execute action on key click
  const handleKeyClick = useCallback(async (keyId: KeyId) => {
    const page = config?.pages[activePageIndex];
    const action = page?.keys[keyId]?.action;
    if (!action) return;

    const capture = action.type === "builtin" && (action.feature === "screenshot" || action.feature === "screenrecord");
    try {
      if (capture) {
        markPermissionFeatureUsed("screenshot");
      }
      await executeKeyboardAction(action, { invoke });
      if (capture) {
        void refreshPermissionIssue();
      }
    } catch (e) {
      console.error("action execution failed:", e);
      if (capture) {
        void refreshPermissionIssue();
        showNotice(tr(`${action.feature === "screenrecord" ? "录屏" : "截图"}失败：${nativeMessage(e)}`, `${action.feature === "screenrecord" ? "录屏" : "截图"} failed: ${nativeMessage(e)}`));
      } else {
        showNotice(tr(`执行失败：${nativeMessage(e)}`, `Execution failed: ${nativeMessage(e)}`));
      }
    }
  }, [config, activePageIndex, refreshPermissionIssue, showNotice]);

  useEffect(() => {
    // A physical key press only changes the key surface, without rendering the grid again.
    const pressed = new Map<string, HTMLElement>();
    const release = (event: KeyboardEvent) => {
      pressed.get(event.code)?.removeAttribute("data-pressed");
      pressed.delete(event.code);
    };
    const clear = () => {
      pressed.forEach(key => key.removeAttribute("data-pressed"));
      pressed.clear();
    };
    const handler = (event: KeyboardEvent) => {
      if (showSettings || bindingKey || confirmRequest) return;
      const keyId = launcherKey(event) as KeyId | undefined;
      if (!keyId) return;

      const target = event.target as HTMLElement | null;
      if (
        target?.isContentEditable
        || target?.closest("input, textarea, select, .dl-select, .dl-select-portal, [role=menu], [contenteditable='true']")
      ) return;

      const state = useKeyboardStore.getState();
      if (state.theme.keyboardSkin !== "original" || state.theme.keyboardScene === "ink") {
        const key = rootPanelRef.current?.querySelector<HTMLElement>(`.keyboard-key[data-key="${keyId}"]`);
        if (key) {
          if (!event.repeat && state.theme.keyboardScene === "ink") key.dispatchEvent(new Event("keyboard-ink", { bubbles: true }));
          key.dataset.pressed = "true";
          pressed.set(event.code, key);
        }
      }
      const action = state.config?.pages[state.activePageIndex]?.keys[keyId]?.action;
      if (!action) return;

      event.preventDefault();
      void handleKeyClick(keyId);
    };

    window.addEventListener("keydown", handler);
    window.addEventListener("keyup", release);
    window.addEventListener("blur", clear);
    return () => {
      clear();
      window.removeEventListener("keydown", handler);
      window.removeEventListener("keyup", release);
      window.removeEventListener("blur", clear);
    };
  }, [bindingKey, confirmRequest, handleKeyClick, showSettings]);

  useEffect(() => {
    const focusKeyboardPanel = () => {
      if (showSettings || bindingKey || confirmRequest) return;
      const activeElement = document.activeElement as HTMLElement | null;
      if (activeElement?.closest("input, textarea, select, .dl-select, .dl-select-portal, [role=menu], [contenteditable='true']")) return;
      // A queued frame can run after the next hide or after an editor opens.
      if (!document.hidden && document.hasFocus()) {
        rootPanelRef.current?.focus({ preventScroll: true });
      }
    };

    window.addEventListener("focus", focusKeyboardPanel);
    document.addEventListener("visibilitychange", focusKeyboardPanel);
    focusKeyboardPanel();
    return () => {
      window.removeEventListener("focus", focusKeyboardPanel);
      document.removeEventListener("visibilitychange", focusKeyboardPanel);
    };
  }, [bindingKey, confirmRequest, showSettings]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.repeat || e.defaultPrevented || showSettings || bindingKey || confirmRequest) return;
      if (document.activeElement?.closest(".dl-select, .dl-select-portal, dialog, [role=dialog], [role=menu]")) return;
      const tag = (document.activeElement?.tagName ?? "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      const state = useKeyboardStore.getState();
      if (!state.config || state.config.pages.length < 2) return;
      e.preventDefault();
      const count = state.config.pages.length;
      const next = e.shiftKey
        ? (state.activePageIndex - 1 + count) % count
        : (state.activePageIndex + 1) % count;
      state.setActivePageIndex(next);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [showSettings, bindingKey, confirmRequest]);

  useEffect(() => {
    if (!config) return;
    let cancelled = false;

    const setup = async () => {
      const unavailableShortcuts = await invoke<string[]>("sync_global_binding_shortcuts", {
        pageIndex: activePageIndex,
      });
      if (cancelled) return;
      const issue = unavailableShortcuts.length
        ? tr(`${unavailableShortcuts.join("、")} 注册失败，可能被系统或其他应用占用。`, `Could not register ${unavailableShortcuts.join("、")}. Another app or the system may be using it.`)
        : "";
      setShortcutIssue(issue);
      if (issue) showNotice(issue);
    };

    setup().catch((error) => {
      if (cancelled) return;
      const issue = tr(`快捷键注册失败，${nativeMessage(error)}`, `Shortcut registration failed: ${nativeMessage(error)}`);
      setShortcutIssue(issue);
      showNotice(issue);
    });
    return () => {
      cancelled = true;
    };
  }, [config, activePageIndex, showNotice, shortcutRetry]);

  const persistPageEdit = useCallback(async (edit: () => void) => {
    const base = useKeyboardStore.getState().config;
    if (!base) return;
    edit();
    const next = useKeyboardStore.getState().config;
    if (next) await persistKeyboardEdit(base, next);
  }, []);

  useEffect(() => {
    const selected = pagesRef.current?.querySelector<HTMLButtonElement>('.keyboard-page button[aria-pressed="true"]');
    // Tab is handled by the launcher, so the browser won't move focus off the old page.
    if (document.activeElement?.matches(".keyboard-page button:focus-visible")) {
      selected?.focus({ preventScroll: true });
    }
    selected?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activePageIndex, config?.pages.length, theme.keyboardSkin, theme.keyboardScale]);

  // Save binding
  const persistBinding = useCallback(async (action: Action | null, shortcut?: BindingShortcut) => {
    if (!bindingKey) return;
    try {
      if (!bindingBase.current) return;
      const { config: latestConfig, pageIndex } = bindingBase.current;
      const page = latestConfig.pages[pageIndex];
      if (!page) throw new Error(tr("当前键盘页面不存在", "Keyboard page missing"));
      const pages = latestConfig.pages.map((item, index) => index === pageIndex
        ? {
            ...item,
            keys: {
              ...item.keys,
              [bindingKey]: { action, shortcut: action ? shortcut ?? page.keys[bindingKey]?.shortcut : undefined },
            },
          }
        : item);
      const nextConfig = {
        ...latestConfig,
        revision: (latestConfig.revision ?? 0) + 1,
        pages,
      };
      const saved = await saveConfig(latestConfig, nextConfig);
      useKeyboardStore.setState({ config: saved, theme: saved.theme });
      setBindingKey(null);
    } catch (error) {
      showNotice(tr(`保存绑定失败：${nativeMessage(error)}`, `Could not save binding: ${nativeMessage(error)}`));
    }
  }, [bindingKey, activePageIndex, showNotice]);

  const handleBindingSave = useCallback((action: Action, shortcut?: BindingShortcut) => {
    void persistBinding(action, shortcut);
  }, [persistBinding]);

  // Clear binding
  const handleBindingClear = useCallback(() => {
    void persistBinding(null);
  }, [persistBinding]);

  const activePage = config?.pages[activePageIndex];
  const keycap = theme.keyboardSkin !== "original" ? theme.keyboardSkin : undefined;

  return (
    <div className="keyboard-stage" data-skin={theme.keyboardSkin}>
      <div
        ref={rootPanelRef}
        tabIndex={-1}
        className="glass entry-mode-shell keyboard-shell"
        data-keycap={keycap}
        style={keycap ? { "--keycap-opacity": theme.keycapOpacity / 100 } as CSSProperties : {
          display: "flex", flexDirection: "column",
          overflow: "hidden",
          backgroundColor: hexToRgba(theme.bgColor, theme.bgOpacity),
          background: launcherShellBackground(theme),
          backdropFilter: `blur(${theme.blurRadius}px) saturate(180%)`,
          WebkitBackdropFilter: `blur(${theme.blurRadius}px) saturate(180%)`,
          border: `1px solid ${theme.borderColor}`,
          boxShadow: "var(--theme-window-shadow, 0 2px 8px rgba(0,0,0,0.10))",
          position: "relative",
          outline: "none",
        }}
      >
        {theme.keyboardScene === "ink" && <KeyboardLandscape theme={theme} />}
        <KeyboardHeader
          onWorkbench={() => void invoke("show_operations_window").catch(error => showNotice(nativeMessage(error)))}
          onSearch={() => void invoke("show_search_window").catch(error => showNotice(nativeMessage(error)))}
          onSettings={() => { setAccountRequest(0); setSetupRequested(false); setShowSettings(true); }}
          onClose={() => {
            setPetActionState("cozy");
            hideMainWindowToTray().catch(console.error);
          }}
          onMinimize={() => {
            setPetActionState("cozy");
            minimizeMainWindow().catch(console.error);
          }}
        />
        {config && config.pages.length > 0 && (
          <nav ref={pagesRef} className="keyboard-pages" aria-label={tr("键盘分页", "Keyboard pages")}>
            {config.pages.map((page, i) => {
              const isActive = i === activePageIndex;
              const isEditing = editingTabIndex === i;
              return (
                <ContextMenu.Root key={i}>
                  {isEditing ? (
                    <Input density="plain"
                      autoFocus
                      value={editingName}
                      onChange={e => setEditingName(e.target.value)}
                      onBlur={() => {
                        const n = editingName.trim();
                        if (n) void persistPageEdit(() => renamePage(i, n)).catch((e) => showNotice(nativeMessage(e)));
                        setEditingTabIndex(null);
                      }}
                      onKeyDown={e => {
                        if (e.key === "Enter") e.currentTarget.blur();
                        if (e.key === "Escape") { setEditingTabIndex(null); }
                        e.stopPropagation();
                      }}
                      aria-label={tr("页面名称", "Page name")}
                      style={{ width: Math.min(240, Math.max(96, editingName.length * 14 + 30)) }}
                    />
                  ) : (
                    <ContextMenu.Trigger className="keyboard-page">
                      <Button variant="plain" aria-pressed={isActive} title={page.name}
                        onClick={event => {
                          if (event.detail > 0) rootPanelRef.current?.focus({ preventScroll: true });
                          setActivePageIndex(i);
                        }}
                        onDoubleClick={() => { setEditingTabIndex(i); setEditingName(page.name); }}>
                        {page.name}
                      </Button>
                    </ContextMenu.Trigger>
                  )}
                  <ContextMenu.Portal>
                    <ContextMenu.Positioner className="dl-positioner" collisionPadding={8}>
                      <ContextMenu.Popup className="dl-popup keyboard-page-menu" aria-label={tr("页面操作", "Page actions")}>
                        <ContextMenu.Item onClick={() => { setEditingTabIndex(i); setEditingName(page.name); }}>
                          <RenameIcon size={15} decorative/>{tr("重命名", "Rename")}
                        </ContextMenu.Item>
                        {config.pages.length > 1 && <ContextMenu.Item className="keyboard-remove" onClick={() => setConfirmRequest({
                          title: tr("删除页面", "Delete page"),
                          message: tr(`将删除“${page.name}”及其中的全部按键绑定。此操作无法撤销。`, `Permanently delete “${page.name}” and all its key bindings?`),
                          confirmLabel: tr("删除页面", "Delete page"),
                          onConfirm: () => {
                            void persistPageEdit(() => removePage(i))
                              .then(() => showNotice(tr("页面已删除。", "Page deleted."), "success"))
                              .catch((e) => showNotice(nativeMessage(e)));
                            setConfirmRequest(null);
                          },
                        })}>
                          <DeleteIcon size={15} decorative/>{tr("删除页面", "Delete page")}
                        </ContextMenu.Item>}
                      </ContextMenu.Popup>
                    </ContextMenu.Positioner>
                  </ContextMenu.Portal>
                </ContextMenu.Root>
              );
            })}

            {/* Add page button */}
            <Button variant="plain"
              onClick={() => {
                const name = tr(`页面 ${config.pages.length + 1}`, `Page ${config.pages.length + 1}`);
                void persistPageEdit(() => addPage(name)).catch((e) => showNotice(nativeMessage(e)));
              }}
              className="keyboard-add"
              title={tr("添加页面", "Add page")}
              aria-label={tr("添加页面", "Add page")}
            >
              <AddIcon size={17} decorative />
            </Button>
          </nav>
        )}

        {/* Keyboard area */}
        <div className="keyboard-content">
          {permissionIssue && (
            <div className="keyboard-warning"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                padding: "10px 12px",
                borderRadius: 10,
                border: "1px solid rgba(251,191,36,0.26)",
                background: keycap === "silver" ? "#66512f" : "rgba(120,73,15,0.18)",
                color: "rgba(255,244,210,0.92)",
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12, fontWeight: 800 }}>{permissionIssue.title}</div>
                <div style={{ marginTop: 4, fontSize: 11, lineHeight: 1.45, color: "rgba(255,244,210,0.68)" }}>
                  {permissionIssue.description}
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                <Button variant="plain"
                  onClick={() => {
                    void openPermissionSettings(permissionIssue.permission);
                  }}
                  style={{
                    border: "1px solid rgba(251,191,36,0.34)",
                    background: "rgba(251,191,36,0.16)",
                    color: "rgba(255,244,210,0.96)",
                    borderRadius: 8,
                    padding: "6px 9px",
                    fontSize: 11,
                    fontWeight: 800,
                    cursor: "pointer",
                  }}
                >
                  {tr("去修复", "Fix")}
                </Button>
                <Button variant="plain"
                  onClick={() => void refreshPermissionIssue()}
                  style={{
                    border: "1px solid rgba(255,255,255,0.14)",
                    background: "rgba(255,255,255,0.08)",
                    color: "rgba(255,255,255,0.76)",
                    borderRadius: 8,
                    padding: "6px 9px",
                    fontSize: 11,
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  {tr("重新检测", "Check again")}
                </Button>
                <Button variant="plain"
                  onClick={() => {
                    dismissPermissionFeatureForSession(permissionIssue.feature);
                    setPermissionIssue(null);
                  }}
                  style={{
                    border: "1px solid rgba(255,255,255,0.1)",
                    background: "transparent",
                    color: "rgba(255,255,255,0.5)",
                    borderRadius: 8,
                    padding: "6px 9px",
                    fontSize: 11,
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  {tr("稍后", "Later")}
                </Button>
              </div>
            </div>
          )}
          {loading ? (
            <div style={{ textAlign: "center", color: "rgba(255,255,255,0.3)", padding: "40px 0", fontSize: 13 }}>
              {"Loading..."}
            </div>
          ) : error ? (
            <div style={{ textAlign: "center", color: "rgba(248,113,113,0.86)", padding: "32px 24px", fontSize: 13, lineHeight: 1.7 }}>
              <div style={{ fontWeight: 700, marginBottom: 6 }}>{"Load config failed"}</div>
              <div style={{ color: "rgba(255,255,255,0.48)", wordBreak: "break-word" }}>{error}</div>
              <div style={{ color: "rgba(255,255,255,0.34)", marginTop: 8 }}>
                {"DevLauncher main window needs the Tauri desktop runtime. Opening localhost directly only shows the frontend shell."}
              </div>
            </div>
          ) : !config ? (
            <div style={{ textAlign: "center", color: "rgba(255,255,255,0.3)", padding: "40px 0", fontSize: 13 }}>
              {"No config"}
            </div>
          ) : config.pages.length === 0 ? (
            <div className="keyboard-welcome">
              <img src="/devlauncher-icon.png" alt="" width={52} height={52} />
              <h2>{tr("创建你的第一个键盘", "Create your first keyboard")}</h2>
              <p>{tr("创建后，点击空键就能绑定应用、文件或常用工具。", "Click an empty key to bind an app, file or tool.")}</p>
              <div>
                <Button variant="primary" onClick={() => void persistPageEdit(() => addPage(tr("常用", "Favorites"))).catch(e => showNotice(nativeMessage(e)))}>
                  {tr("创建键盘", "Create keyboard")}
                </Button>
                {isMacPlatform() && <Button onClick={() => {
                  setAccountRequest(0);
                  setSetupRequested(true);
                  setShowSettings(true);
                }}>{tr("检查环境与权限", "Check setup and permissions")}</Button>}
              </div>
            </div>
          ) : (
            <KeyboardPanel key={activePageIndex}
              keys={activePage?.keys ?? {}}
              onKeyClick={handleKeyClick}
              onSaveError={showNotice}
              onKeyBind={(keyId) => {
                if (!config) return;
                bindingBase.current = { config, pageIndex: activePageIndex };
                setBindingKey(keyId);
              }}
            />
          )}
        </div>

      </div>

      {/* Settings modal */}
      {showSettings && (
        <div
          className="theme-modal-backdrop"
          style={{
            position: "fixed", inset: 0,
            zIndex: 1000,
            display: "flex", alignItems: "center", justifyContent: "center",
            pointerEvents: "auto",
          }}
          onClick={() => setShowSettings(false)}
        >
          <div
            ref={settingsDialogRef}
            className="motion-dialog theme-dialog-surface"
            onClick={(e) => e.stopPropagation()}
            style={{
              width: 760, maxWidth: "92vw", height: "min(640px, 90vh)", maxHeight: "90vh",
              borderRadius: 14,
              display: "flex", flexDirection: "column",
              overflow: "hidden",
              pointerEvents: "auto",
            }}
          >
            <Suspense fallback={<span role="status">{tr("正在打开设置…", "Opening settings…")}</span>}>
              <SettingsPanel islandEdit={islandEdit} onIslandEditHandled={clearIslandEdit} accountRequest={accountRequest} initialSetup={setupRequested} onClose={() => setShowSettings(false)}
                shortcutIssue={shortcutIssue} retryShortcuts={() => setShortcutRetry(n => n + 1)} />
            </Suspense>
          </div>
        </div>
      )}

      {/* Binding modal */}
      {bindingKey && (
        <Suspense fallback={null}>
          <BindingModal
            keyId={bindingKey}
            initialAction={activePage?.keys[bindingKey]?.action}
            initialShortcut={activePage?.keys[bindingKey]?.shortcut}
            macCtrlShortcuts={config?.macCtrlShortcuts}
            workflows={config?.workflows ?? []}
            onClose={() => setBindingKey(null)}
            onSave={handleBindingSave}
            onClear={handleBindingClear}
          />
        </Suspense>
      )}
      {confirmRequest && (
        <ConfirmDialog
          title={confirmRequest.title}
          message={confirmRequest.message}
          confirmLabel={confirmRequest.confirmLabel}
          onConfirm={confirmRequest.onConfirm}
          onCancel={() => setConfirmRequest(null)}
        />
      )}
      {notice && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: "fixed",
            left: "50%",
            bottom: 22,
            zIndex: 2500,
            maxWidth: "min(520px, calc(100vw - 32px))",
            transform: "translateX(-50%)",
            padding: "9px 13px",
            borderRadius: 8,
            border: notice.tone === "error"
              ? "1px solid rgba(248,113,113,0.36)"
              : "1px solid rgba(74,222,128,0.34)",
            background: "var(--dl-surface)",
            boxShadow: "0 3px 12px #0002",
            color: notice.tone === "error" ? "var(--dl-danger)" : "var(--dl-success)",
            fontSize: 12,
            lineHeight: 1.5,
            textAlign: "center",
          }}
        >
          {notice.message}
        </div>
      )}
    </div>
  );
}
