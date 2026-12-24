import IslandSettings from "./IslandSettings";
import { nativeMessage } from "@/nativeMessage";
import { t, locale, setLocale } from "../i18n";
import { Check, Cloud, KeyRound, LayoutGrid, MonitorSmartphone, Palette, Puzzle, SquareMousePointer, ListChecks } from "lucide-react";
import { EnvironmentPanel } from "./EnvironmentPanel";
import "./settingsNav.css";
import { WebAccountHelp } from "@/builtins/webaccounts/Help";
import { Button, Input, Switch, isSelectPopupTarget } from "@/components/ui/controls";
import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { disable as disableAutostart, enable as enableAutostart, isEnabled as isAutostartEnabledApi } from "@tauri-apps/plugin-autostart";
import type { ComponentPropsWithoutRef, CSSProperties } from "react";
import { loadConfig } from "@/api/config";
import { THEME_CONFIG_CHANGED_EVENT } from "@/api/theme";
import {
  generateCloudSyncKey,
  getCloudSyncStatus,
  getLocalCloudSyncStatus,
  restoreLatestCloudSyncSnapshot,
  saveCloudSyncKey,
  uploadCloudSyncSnapshot,
  type CloudSyncSnapshotMeta,
} from "@/api/cloudSync";
import { ActionIcon } from "@/components/ActionIcon";
import { LauncherIcon } from "@/icons/LauncherIcon";
import { BindingModal } from "@/components/BindingModal";
import { CodexRemoteSettings } from "@/components/CodexRemoteSettings";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { MacWindowControls } from "@/components/MacWindowControls";
import { PluginCenter } from "@/components/PluginCenter";
import { writePetCodexEnabled } from "@/entry/petCodexStatus";
import { buildKeyboardActionRecords } from "@/launcher/actionIndex";
import { animateListEnter } from "@/motion/presets";
import { useGsapContext } from "@/motion/useGsapContext";
import { useReducedMotion } from "@/motion/useReducedMotion";
import { getGlobalShortcutLabels, isMacPlatform, isWindowsPlatform } from "@/platform/shortcuts";
import { persistKeyboardEdit, useKeyboardStore } from "@/store/useKeyboardStore";
import { ACTION_TYPE_META, DEFAULT_THEME, PET_CUSTOM_ACTION_SLOT_COUNT } from "@/types/actions";
import type { Action, KeyId, KeyMap, KeyboardConfig, ThemeConfig, UrlAction, WidgetShortcut } from "@/types/actions";

const PRESET_COLORS = [
  "#101622",
  "#17130f",
  "#10121f",
  "#121a2a",
  "#0f172a",
  "#1c1917",
  "#14532d",
  "#1e3a5f",
];

type VisualThemePreset = Pick<ThemeConfig, "bgColor" | "bgOpacity" | "blurRadius" | "borderColor" | "keyBgOpacity">;

const KEYBOARD_SKINS = [
  { id: "original", name: t("原版", "Original") },
  { id: "silver", name: t("实体键帽 · 雾银", "Silver") },
  { id: "graphite", name: t("实体键帽 · 石墨", "Graphite") },
] as const;

function resizeKeyboard(theme = DEFAULT_THEME) {
  return invoke("set_keyboard_scale", { scale: theme.keyboardScale, keyboardSkin: theme.keyboardSkin });
}

const ICON_SKINS = [
  { id: "minimal", name: t("简约", "Minimal") },
  { id: "classic", name: t("经典", "Classic") },
] as const;

const THEME_PRESETS: { name: string; theme: VisualThemePreset }[] = [
  {
    name: t("经典黑", "Classic black"),
    theme: {
      bgColor: DEFAULT_THEME.bgColor,
      bgOpacity: DEFAULT_THEME.bgOpacity,
      blurRadius: DEFAULT_THEME.blurRadius,
      borderColor: DEFAULT_THEME.borderColor,
      keyBgOpacity: DEFAULT_THEME.keyBgOpacity,
    },
  },
  {
    name: t("暖棕", "Warm brown"),
    theme: {
      bgColor: "#17130f",
      bgOpacity: 0.93,
      blurRadius: 22,
      borderColor: "#80695b85",
      keyBgOpacity: 0.052,
    },
  },
  {
    name: t("蓝紫", "Violet"),
    theme: {
      bgColor: "#101622",
      bgOpacity: 0.93,
      blurRadius: 24,
      borderColor: "#848eb28a",
      keyBgOpacity: 0.064,
    },
  },
];

const sections = {
  appearance: { title: t("外观设置", "Appearance"), label: t("外观", "Appearance"), icon: Palette },
  environment: { title: t("环境与权限", "Environment and permissions"), label: t("环境检查", "Environment"), icon: ListChecks },
  entries: { title: t("入口设置", "Launch options"), label: t("入口", "Launch"), icon: SquareMousePointer },
  widget: { title: t("桌面小组件", "Desktop widgets"), label: t("小组件", "Widgets"), icon: LayoutGrid },
  webaccounts: { title: t("网页账号", "Web accounts"), label: t("网页账号", "Web accounts"), icon: KeyRound, glyph: "webaccounts" },
  cloudSync: { title: t("云端同步", "Cloud sync"), label: t("云同步", "Cloud sync"), icon: Cloud },
  codexRemote: { title: t("Codex 远程访问", "Codex Remote"), label: t("Codex 远程访问", "Codex Remote"), icon: MonitorSmartphone, glyph: "codexremote" },
  plugins: { title: t("插件中心", "Plugin center"), label: t("插件", "Plugins"), icon: Puzzle, glyph: "plugin" },
} as const;
type SettingsSection = keyof typeof sections;

interface DesktopEntries {
  island: boolean;
  petOnStartup: boolean;
}

interface WebAccountEntry {
  id: string;
  pageIndex: number;
  keyId: KeyId;
  pageName: string;
  action: UrlAction;
  origin: string;
}

interface EditState {
  name: string;
  target: string;
  username: string;
  password: string;
  autofill: boolean;
  autoSubmit: boolean;
  usernameSelector: string;
  passwordSelector: string;
}

interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
  tone?: "danger" | "primary";
  onConfirm: () => void | Promise<void>;
}

const LABEL: CSSProperties = {
  fontSize: "var(--dl-font-size-sm)",
  color: "var(--dl-muted)",
  fontWeight: 500,
  marginBottom: 4,
};

const ROW: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  marginBottom: 12,
};

const panelStyle: CSSProperties = {
  border: "1px solid var(--dl-border)",
  borderRadius: 10,
  background: "var(--dl-panel)",
};

function getUrlOrigin(value: string): string | null {
  try {
    return new URL(value.trim()).origin;
  } catch {
    return null;
  }
}

function getWebAccountEntries(config: KeyboardConfig | null): WebAccountEntry[] {
  if (!config) return [];
  const entries: WebAccountEntry[] = [];

  config.pages.forEach((page, pageIndex) => {
    (Object.entries(page.keys) as [KeyId, KeyMap[KeyId]][]).forEach(([keyId, binding]) => {
      const action = binding?.action;
      if (action?.type !== "url") return;
      if (!action.username && !action.hasPassword && !action.autofill) return;
      entries.push({
        id: `${pageIndex}:${keyId}`,
        pageIndex,
        keyId,
        pageName: page.name,
        action,
        origin: getUrlOrigin(action.target) ?? "",
      });
    });
  });

  return entries;
}

function editStateFromAction(action: UrlAction): EditState {
  return {
    name: action.name,
    target: action.target,
    username: action.username ?? "",
    password: "",
    autofill: action.autofill ?? false,
    autoSubmit: action.autoSubmit ?? false,
    usernameSelector: action.usernameSelector ?? "",
    passwordSelector: action.passwordSelector ?? "",
  };
}

const KEYBOARD_SIZES = [
  { name: t("小", "Small"), scale: 85 },
  { name: t("标准", "Default"), scale: 100 },
  { name: t("大", "Large"), scale: 115 },
];

// Drag locally so the window stays put and only the final value reaches disk.
function usePercentRange(current: number, onCommit: (value: number) => void) {
  const [draft, setDraft] = useState<number | null>(null);
  const dragging = useRef(false);
  const value = draft ?? current;

  function finish(input: HTMLInputElement) {
    if (!dragging.current) return;
    dragging.current = false;
    setDraft(null);
    if (input.valueAsNumber !== current) onCommit(input.valueAsNumber);
  }

  return {
    type: "range", step: 1, value, "aria-valuetext": value + "%",
    onPointerDown(event) {
      if (event.button !== 0) return;
      dragging.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onChange(event) {
      if (dragging.current) setDraft(event.currentTarget.valueAsNumber);
      else onCommit(event.currentTarget.valueAsNumber);
    },
    onPointerUp: event => finish(event.currentTarget),
    onBlur: event => finish(event.currentTarget),
    onPointerCancel() { dragging.current = false; setDraft(null); },
  } satisfies ComponentPropsWithoutRef<"input">;
}

function ThemePercent({ label, value, min, max, onChange }: {
  label: string; value: number; min: number; max: number; onChange: (value: number) => void;
}) {
  const range = usePercentRange(value, onChange);
  return (
    <label style={{ ...ROW, color: "var(--dl-muted)", fontSize: "var(--dl-font-size-sm)" }}>
      {label}
      <Input {...range} min={min} max={max} aria-label={label} style={{ flex: 1, minWidth: 60 }} />
      <span style={{ width: 40, fontVariantNumeric: "tabular-nums", textAlign: "right" }}>{range.value}%</span>
    </label>
  );
}

function KeyboardBackground({ theme, onChange, reducedMotion }: {
  theme: ThemeConfig; onChange: (partial: Partial<ThemeConfig>) => void; reducedMotion: boolean;
}) {
  const enabled = theme.keyboardScene === "ink";
  const title = t("键盘动态背景", "Animated keyboard background");
  return (
    <div role="group" aria-label={title} style={{ marginBottom: 16 }}>
      <div style={LABEL}>{title}</div>
      <div style={{ ...panelStyle, padding: 12 }}>
        <div className="ink-scene-option">
          <svg width="68" height="34" viewBox="0 0 68 34" aria-hidden="true" style={{ borderRadius: 5 }}>
            <rect width="68" height="34" fill={theme.keyboardSkin === "silver" ? "#f0ebdd" : "#1c3041"} />
            <circle cx="47" cy="10" r="5" fill="#df7355" />
            <g fill={theme.keyboardSkin === "silver" ? "#223e44" : "#c2d9e4"}>
              <path opacity=".32" d="M0 14 12 8 16 11 21 4 30 17 36 11 45 21 60 14 68 17V26H0Z" />
              <path opacity=".68" d="M0 15 8 10 12 17 16 16 26 23 36 25 0 24ZM38 28 54 22 59 17 61 19 68 10V28Z" />
              <path d="M0 22 8 23 12 26 21 28 0 29ZM24 29h10l-2 1h-6Zm3-1q1-3 4 0Z" />
            </g>
          </svg>
          <Switch label={t("水墨江山", "Ink Landscape")} checked={enabled}
            onCheckedChange={checked => onChange({ keyboardScene: checked ? "ink" : "off" })} />
        </div>
        {enabled && <div style={{ marginTop: 12 }}>
          <ThemePercent label={t("水墨浓度", "Ink opacity")} min={10} max={100} value={theme.sceneOpacity}
            onChange={sceneOpacity => onChange({ sceneOpacity })} />
          {reducedMotion ? (
            <p style={{ ...LABEL, margin: 0 }}>{t("系统已开启减少动态效果，背景以静态显示。", "Reduce Motion is on. The background stays still.")}</p>
          ) : <>
            <ThemePercent label={t("动画速度", "Animation speed")} min={25} max={150} value={theme.sceneSpeed}
              onChange={sceneSpeed => onChange({ sceneSpeed })} />
            <Switch label={t("飞鸟跟随鼠标，点击晕墨", "Birds follow the pointer and ink blooms on click")}
              checked={theme.sceneInteraction} onCheckedChange={sceneInteraction => onChange({ sceneInteraction })} />
          </>}
        </div>}
      </div>
    </div>
  );
}

function KeyboardSize({ scale, onChange }: { scale: number; onChange: (scale: number) => void }) {
  const range = usePercentRange(scale, onChange);
  const value = range.value;
  const [dimensions, setDimensions] = useState("");

  useEffect(() => {
    const update = () => setDimensions(window.innerWidth + " × " + window.innerHeight);
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  return (
    <div role="group" aria-label={t("键盘大小", "Keyboard size")} style={{ marginBottom: 16 }}>
      <div style={{ ...ROW, justifyContent: "space-between", marginBottom: 6 }}>
        <span style={{ ...LABEL, marginBottom: 0 }}>{t("键盘大小", "Keyboard size")}</span>
        <span style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)" }}>
          {t("当前", "Current")} {dimensions} {t("· 小屏幕自动适配", "· Fits smaller displays automatically")}
        </span>
      </div>
      <div style={{ ...ROW, flexWrap: "wrap", marginBottom: 0 }}>
        {KEYBOARD_SIZES.map(preset => (
          <Button key={preset.name} aria-pressed={value === preset.scale}
            variant={value === preset.scale ? "primary" : "secondary"}
            onClick={() => { if (preset.scale !== scale) onChange(preset.scale); }}
            style={{ minWidth: 58 }}>
            {preset.name}
          </Button>
        ))}
        <label style={{ ...ROW, flex: "1 1 190px", margin: "0 0 0 6px", color: "var(--dl-muted)", fontSize: "var(--dl-font-size-sm)" }}>
          {t("自定义", "Custom")}
          <Input {...range} min={80} max={130} aria-label={t("自定义键盘大小", "Custom keyboard size")} style={{ flex: 1, minWidth: 60 }} />
          <span style={{ width: 40, fontVariantNumeric: "tabular-nums", color: "var(--dl-text)", textAlign: "right" }}>{value}%</span>
        </label>
      </div>
    </div>
  );
}

export function SettingsPanel({
  onClose,
  showWindowPin = true,
  accountRequest = 0,
  initialSetup = false,
  islandEdit, onIslandEditHandled,
  shortcutIssue,
  retryShortcuts,
}: {
  onClose: () => void;
  showWindowPin?: boolean;
  accountRequest?: number;
  initialSetup?: boolean;
  islandEdit?: string;
  onIslandEditHandled?: () => void;
  shortcutIssue?: string;
  retryShortcuts?: () => void;
}) {
  const config = useKeyboardStore((s) => s.config);
  const theme = useKeyboardStore((s) => s.theme);
  const shortcutLabels = getGlobalShortcutLabels();
  const [activeSection, setActiveSection] = useState<SettingsSection>(
    islandEdit ? "entries" : accountRequest ? "webaccounts" : initialSetup && isMacPlatform() ? "environment" : "appearance",
  );
  useEffect(() => {
    if (islandEdit) setActiveSection("entries");
    else if (accountRequest) setActiveSection("webaccounts");
  }, [accountRequest, islandEdit]);
  const webAccounts = useMemo(() => getWebAccountEntries(config), [config]);
  const keyboardActions = useMemo(() => buildKeyboardActionRecords(config), [config]);
  const widgetShortcuts = config?.widget?.shortcuts ?? [];
  const [editingId, setEditingId] = useState<string | null>(null);
  const [petMenuEditIndex, setPetMenuEditIndex] = useState<number | null>(null);
  const editingEntry = webAccounts.find((entry) => entry.id === editingId) ?? webAccounts[0] ?? null;
  const [editState, setEditState] = useState<EditState | null>(null);
  const [status, setStatus] = useState("");
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const [cloudSyncBaseUrl, setCloudSyncBaseUrl] = useState("http://127.0.0.1:8787");
  const [cloudSyncKey, setCloudSyncKey] = useState("");
  const [cloudSyncMessage, setCloudSyncMessage] = useState("");
  const [cloudSyncLoading, setCloudSyncLoading] = useState<"status" | "generate" | "save" | "upload" | "restore" | null>(null);
  const [cloudSyncHasKey, setCloudSyncHasKey] = useState(false);
  const [cloudSyncLatest, setCloudSyncLatest] = useState<CloudSyncSnapshotMeta | null>(null);
  const [cloudSyncBackups, setCloudSyncBackups] = useState<string[]>([]);
  const [isAutostartEnabled, setIsAutostartEnabled] = useState(false);
  const [isAutostartLoading, setIsAutostartLoading] = useState(true);
  const [desktopEntries, setDesktopEntries] = useState<DesktopEntries | null>(null);
  const [savingEntry, setSavingEntry] = useState(false);
  const [entryError, setEntryError] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isSelectPopupTarget(event.target) || confirmRequest || petMenuEditIndex !== null) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [confirmRequest, onClose, petMenuEditIndex]);

  useGsapContext(contentRef, () => {
    const children = contentRef.current?.children;
    if (!children?.length) return;
    animateListEnter(Array.from(children), reducedMotion);
  }, [activeSection, reducedMotion]);

  useEffect(() => {
    let cancelled = false;

    invoke<DesktopEntries>("get_desktop_entries")
      .then((settings) => {
        if (!cancelled) setDesktopEntries(settings);
      })
      .catch((error) => {
        if (!cancelled) setEntryError(t(`读取桌面入口失败，${nativeMessage(error)}`, `Failed to load launch options: ${nativeMessage(error)}`));
      });

    isAutostartEnabledApi()
      .then((enabled) => {
        if (!cancelled) setIsAutostartEnabled(enabled);
      })
      .catch((error) => {
        if (!cancelled) setStatus(t(`读取开机自启动状态失败：${nativeMessage(error)}`, `Failed to read login status: ${nativeMessage(error)}`));
      })
      .finally(() => {
        if (!cancelled) setIsAutostartLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setCloudSyncLoading("status");
    getLocalCloudSyncStatus()
      .then((syncStatus) => {
        if (cancelled) return;
        setCloudSyncBaseUrl(syncStatus.baseUrl);
        setCloudSyncHasKey(syncStatus.hasSyncKey);
        setCloudSyncKey(syncStatus.syncKey ?? "");
        setCloudSyncLatest(syncStatus.latestSnapshot ?? null);
        setCloudSyncMessage(syncStatus.hasSyncKey ? t("已读取本机保存的同步密钥，可点击“刷新状态”检查服务器。", "Sync key loaded. Refresh status to check the server.") : t("尚未保存同步密钥。", "No sync key saved."));
      })
      .catch((error) => {
        if (!cancelled) setCloudSyncMessage(t(`读取同步状态失败：${nativeMessage(error)}`, `Failed to load sync status: ${nativeMessage(error)}`));
      })
      .finally(() => {
        if (!cancelled) setCloudSyncLoading(null);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const persistTheme = (partial: Partial<ThemeConfig>) => {
    const base = useKeyboardStore.getState().config;
    if (!base) return;
    const nextTheme = { ...theme, ...base.theme, ...partial };
    void persistKeyboardEdit(base, { ...base, theme: nextTheme })
      .then(async (saved) => {
        if (partial.keyboardScale !== undefined || partial.keyboardSkin !== undefined) {
          await resizeKeyboard(saved.theme);
        }
        await emit(THEME_CONFIG_CHANGED_EVENT, saved.theme);
      })
      .catch((error) => setStatus(nativeMessage(error)));
  };

  const petMenuActions = useMemo(
    () => Array.from(
      { length: PET_CUSTOM_ACTION_SLOT_COUNT },
      (_, index) => config?.pet?.menu?.customActions?.[index] ?? null,
    ),
    [config],
  );

  async function persistPetMenuAction(index: number, action: Action | null) {
    if (!config) return;

    const nextActions = Array.from(
      { length: PET_CUSTOM_ACTION_SLOT_COUNT },
      (_, slotIndex) => slotIndex === index ? action : petMenuActions[slotIndex],
    );

    const nextConfig: KeyboardConfig = {
      ...config,
      pet: {
        ...config.pet,
        codex: {
          enabled: Boolean(config.pet?.codex?.enabled),
        },
        menu: {
          customActions: nextActions,
        },
      },
    };

    await persistKeyboardEdit(config, nextConfig);
    await emit("pet-menu-config-changed", nextActions);
    setStatus(action ? t("宠物菜单已更新。", "Pet menu updated.") : t("宠物菜单绑定已清空。", "Pet shortcut cleared."));
  }

  async function persistWidgetShortcuts(shortcuts: WidgetShortcut[]) {
    if (!config) return;
    await persistKeyboardEdit(config, {
      ...config,
      widget: { shortcuts },
    });
    setStatus(t("小组件快捷入口已更新，桌面可能需要约一分钟刷新。", "Widget shortcuts updated. Allow a minute for the desktop to refresh."));
  }

  function toggleWidgetShortcut(pageIndex: number, keyId: KeyId) {
    const existingIndex = widgetShortcuts.findIndex(
      (shortcut) => shortcut.pageIndex === pageIndex && shortcut.keyId === keyId,
    );
    const next = existingIndex >= 0
      ? widgetShortcuts.filter((_, index) => index !== existingIndex)
      : [...widgetShortcuts, { pageIndex, keyId }];
    void persistWidgetShortcuts(next).catch((error) => setStatus(nativeMessage(error)));
  }

  function moveWidgetShortcut(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= widgetShortcuts.length) return;
    const next = [...widgetShortcuts];
    [next[index], next[target]] = [next[target], next[index]];
    void persistWidgetShortcuts(next).catch((error) => setStatus(nativeMessage(error)));
  }

  async function updateDesktopEntry(entry: keyof DesktopEntries, enabled: boolean) {
    setSavingEntry(true);
    setEntryError("");
    try {
      setDesktopEntries(await invoke<DesktopEntries>("set_desktop_entry", { entry, enabled }));
    } catch (error) {
      setEntryError(t(`更改桌面入口失败，${nativeMessage(error)}`, `Failed to change launch options: ${nativeMessage(error)}`));
    } finally {
      setSavingEntry(false);
    }
  }

  async function updateMacCtrlShortcuts(macCtrlShortcuts: boolean) {
    if (!config) return;
    setSavingEntry(true);
    setEntryError("");
    try {
      await persistKeyboardEdit(config, { ...config, macCtrlShortcuts });
    } catch (error) {
      setEntryError(t(`保存后台快捷键失败，${nativeMessage(error)}`, `Failed to save background shortcuts: ${nativeMessage(error)}`));
    } finally {
      setSavingEntry(false);
    }
  }

  function entrySwitch(entry: keyof DesktopEntries, label: string) {
    return <Switch label={label} checked={desktopEntries?.[entry] ?? false}
      disabled={!desktopEntries || savingEntry} onCheckedChange={enabled => void updateDesktopEntry(entry, enabled)} />;
  }

  const setPetCodexEnabled = async (enabled: boolean) => {
    if (!config) return;
    const next: KeyboardConfig = {
      ...config,
      pet: {
        ...config.pet,
        codex: {
          ...config.pet?.codex,
          enabled,
        },
        menu: {
          customActions: petMenuActions,
        },
      },
    };
    await persistKeyboardEdit(config, next);
    writePetCodexEnabled(enabled);
    setStatus(enabled ? t("Codex 联动已开启。未检测到状态事件时，宠物会显示未连接。", "Codex enabled. The pet appears offline until it receives an event.") : t("Codex 联动已关闭。", "Codex disabled."));
  };

  const setAutostartEnabled = async (enabled: boolean) => {
    setIsAutostartLoading(true);
    try {
      if (enabled) {
        await enableAutostart();
      } else {
        await disableAutostart();
      }
      const nextEnabled = await isAutostartEnabledApi();
      setIsAutostartEnabled(nextEnabled);
      setStatus(nextEnabled ? t("开机自启动已开启。", "Launch at login enabled.") : t("开机自启动已关闭。", "Launch at login disabled."));
    } catch (error) {
      setStatus(t(`开机自启动设置失败：${nativeMessage(error)}`, `Failed to change login settings: ${nativeMessage(error)}`));
    } finally {
      setIsAutostartLoading(false);
    }
  };

  const refreshCloudSyncStatus = async () => {
    setCloudSyncLoading("status");
    try {
      const syncStatus = await getCloudSyncStatus();
      setCloudSyncBaseUrl(syncStatus.baseUrl);
      setCloudSyncHasKey(syncStatus.hasSyncKey);
      setCloudSyncKey(syncStatus.syncKey ?? "");
      setCloudSyncLatest(syncStatus.latestSnapshot ?? null);
      setCloudSyncMessage(syncStatus.hasSyncKey ? t("云端同步状态已刷新。", "Sync status refreshed.") : t("尚未保存同步密钥。", "No sync key saved."));
    } catch (error) {
      setCloudSyncMessage(t(`读取同步状态失败：${nativeMessage(error)}`, `Failed to load sync status: ${nativeMessage(error)}`));
    } finally {
      setCloudSyncLoading(null);
    }
  };

  const saveCloudSyncConnection = async () => {
    setCloudSyncLoading("save");
    setCloudSyncBackups([]);
    try {
      const syncStatus = await saveCloudSyncKey(cloudSyncKey, cloudSyncBaseUrl);
      setCloudSyncBaseUrl(syncStatus.baseUrl);
      setCloudSyncHasKey(syncStatus.hasSyncKey);
      setCloudSyncKey(syncStatus.syncKey ?? cloudSyncKey);
      setCloudSyncLatest(syncStatus.latestSnapshot ?? null);
      setCloudSyncMessage(t("同步密钥已保存到本机凭据存储，并会持续显示在输入框中，便于复制到新设备。", "Sync key saved in local credential storage. It stays visible for copying to another device."));
    } catch (error) {
      setCloudSyncMessage(t(`保存同步密钥失败：${nativeMessage(error)}`, `Failed to save sync key: ${nativeMessage(error)}`));
    } finally {
      setCloudSyncLoading(null);
    }
  };

  const generateCloudSyncConnection = async () => {
    setCloudSyncLoading("generate");
    setCloudSyncBackups([]);
    try {
      const generated = await generateCloudSyncKey(cloudSyncBaseUrl, "primary");
      setCloudSyncBaseUrl(generated.status.baseUrl);
      setCloudSyncHasKey(generated.status.hasSyncKey);
      setCloudSyncLatest(generated.status.latestSnapshot ?? null);
      setCloudSyncKey(generated.syncKey);
      setCloudSyncMessage(t("已生成并保存同步密钥。密钥会持续显示在输入框中，可复制到新设备恢复。", "Sync key generated and saved. Copy the visible key to restore on another device."));
    } catch (error) {
      setCloudSyncMessage(t(`生成同步密钥失败：${nativeMessage(error)}`, `Failed to generate sync key: ${nativeMessage(error)}`));
    } finally {
      setCloudSyncLoading(null);
    }
  };

  const uploadCloudSync = async () => {
    if (!cloudSyncHasKey) {
      setCloudSyncMessage(t("请先输入同步密钥并点击“保存密钥”。", "Enter your sync key and select Save key first."));
      return;
    }

    setCloudSyncLoading("upload");
    setCloudSyncBackups([]);
    try {
      const snapshot = await uploadCloudSyncSnapshot();
      setCloudSyncLatest(snapshot);
      setCloudSyncHasKey(true);
      setCloudSyncMessage(t(`已上传云端快照：${new Date(snapshot.createdAt).toLocaleString(locale)}`, `Snapshot uploaded at ${new Date(snapshot.createdAt).toLocaleString(locale)}`));
    } catch (error) {
      setCloudSyncMessage(t(`上传失败：${nativeMessage(error)}`, `Upload failed: ${nativeMessage(error)}`));
    } finally {
      setCloudSyncLoading(null);
    }
  };

  const performCloudSyncRestore = async () => {
    if (!cloudSyncHasKey) {
      setCloudSyncMessage(t("请先输入同步密钥并点击“保存密钥”。", "Enter your sync key and select Save key first."));
      return;
    }

    setCloudSyncLoading("restore");
    try {
      const result = await restoreLatestCloudSyncSnapshot();
      const restoredConfig = await loadConfig();
      useKeyboardStore.setState((state) => ({
        config: restoredConfig,
        theme: restoredConfig.theme ?? state.theme,
      }));
      void emit(THEME_CONFIG_CHANGED_EVENT, useKeyboardStore.getState().theme).catch(error => setStatus(nativeMessage(error)));
      void resizeKeyboard(restoredConfig.theme).catch(error => setStatus(nativeMessage(error)));
      setCloudSyncLatest(result.snapshot);
      setCloudSyncBackups(result.backupPaths);
      const tokens = result.snapshot.totpCount;
      setCloudSyncMessage(tokens == null
        ? t("配置已恢复。旧快照不含令牌，已保留本机令牌。", "Settings restored. Local tokens kept because this snapshot predates token support.")
        : t(`配置已恢复，当前共有 ${tokens} 个令牌。`, `Settings restored. Tokens: ${tokens}.`));
    } catch (error) {
      setCloudSyncMessage(t(`恢复失败：${nativeMessage(error)}`, `Restore failed: ${nativeMessage(error)}`));
    } finally {
      setCloudSyncLoading(null);
      setConfirmRequest(null);
    }
  };

  const restoreCloudSync = () => {
    if (!cloudSyncHasKey) {
      setCloudSyncMessage(t("请先输入同步密钥并点击“保存密钥”。", "Enter your sync key and select Save key first."));
      return;
    }
    setConfirmRequest({
      title: t("从云端恢复配置", "Restore from cloud"),
      message: t("恢复前会自动备份本机配置。快照中的令牌列表会覆盖本机令牌，包括空列表。旧快照未包含令牌时保留本机令牌。网页与 SSH 密码仍需在本机录入。", "Your settings will be backed up first. The snapshot replaces local tokens even if its list is empty. Older snapshots without token data preserve local tokens. Re-enter web and SSH passwords locally."),
      confirmLabel: t("开始恢复", "Restore"),
      tone: "primary",
      onConfirm: performCloudSyncRestore,
    });
  };

  const beginEdit = (entry: WebAccountEntry) => {
    setEditingId(entry.id);
    setEditState(editStateFromAction(entry.action));
    setStatus("");
  };

  const updateEntry = async (entry: WebAccountEntry, nextState: EditState) => {
    if (!config) return;
    const origin = getUrlOrigin(nextState.target);
    if (!origin) {
      setStatus(t("请输入有效网址。", "Enter a valid URL."));
      return;
    }

    const username = nextState.username.trim();
    const oldOrigin = getUrlOrigin(entry.action.target);
    const keyChanged = oldOrigin !== origin || (entry.action.username ?? "") !== username;
    const willHavePassword = Boolean(entry.action.hasPassword || nextState.password);

    if (willHavePassword && !username) {
      setStatus(t("保存密码需要账号名。", "Enter an account to save a password."));
      return;
    }

    if (keyChanged && entry.action.hasPassword && !nextState.password) {
      setStatus(t("修改网址或账号时，请重新输入密码。", "Re-enter the password after changing the URL or account."));
      return;
    }

    if (nextState.password) {
      try {
        await invoke("save_web_password", {
          origin,
          username,
          password: nextState.password,
        });
        if (keyChanged && oldOrigin && entry.action.username) {
          await invoke("delete_web_password", {
            origin: oldOrigin,
            username: entry.action.username,
          }).catch(() => {});
        }
      } catch (error) {
        setStatus(nativeMessage(error));
        return;
      }
    }

    const nextAction: UrlAction = {
      type: "url",
      name: nextState.name.trim() || nextState.target.trim(),
      target: nextState.target.trim(),
      ...(username ? { username } : {}),
      ...(willHavePassword ? { hasPassword: true } : {}),
      ...(nextState.autofill ? { autofill: true } : {}),
      ...(nextState.autoSubmit ? { autoSubmit: true } : {}),
      ...(nextState.usernameSelector.trim() ? { usernameSelector: nextState.usernameSelector.trim() } : {}),
      ...(nextState.passwordSelector.trim() ? { passwordSelector: nextState.passwordSelector.trim() } : {}),
    };

    const pages = [...config.pages];
    const page = { ...pages[entry.pageIndex], keys: { ...pages[entry.pageIndex].keys } };
    page.keys[entry.keyId] = { action: nextAction };
    pages[entry.pageIndex] = page;
    await persistKeyboardEdit(config, { ...config, pages });
    setEditState({ ...nextState, password: "" });
    setStatus(t("已保存。", "Saved."));
  };

  const performClearPassword = async (entry: WebAccountEntry) => {
    if (!config || !entry.origin || !entry.action.username) return;

    try {
      await invoke("delete_web_password", {
        origin: entry.origin,
        username: entry.action.username,
      });
    } catch (error) {
      setStatus(t(`清除密码失败：${nativeMessage(error)}`, `Failed to clear password: ${nativeMessage(error)}`));
      setConfirmRequest(null);
      return;
    }

    const nextAction: UrlAction = { ...entry.action };
    delete nextAction.hasPassword;
    const pages = [...config.pages];
    const page = { ...pages[entry.pageIndex], keys: { ...pages[entry.pageIndex].keys } };
    page.keys[entry.keyId] = { action: nextAction };
    pages[entry.pageIndex] = page;
    await persistKeyboardEdit(config, { ...config, pages });
    setStatus(t("密码已清除。", "Password cleared."));
    setConfirmRequest(null);
  };

  const clearPassword = (entry: WebAccountEntry) => {
    setConfirmRequest({
      title: t("清除网页密码", "Clear web password"),
      message: t(`将从系统凭据库中删除“${entry.action.name}”保存的密码，网址绑定仍会保留。`, `Delete the saved password for “${entry.action.name}” from system credentials? The URL binding will remain.`),
      confirmLabel: t("清除密码", "Clear password"),
      onConfirm: () => performClearPassword(entry),
    });
  };

  const performRemoveBinding = async (entry: WebAccountEntry) => {
    if (!config) return;

    if (entry.action.hasPassword && entry.origin && entry.action.username) {
      try {
        await invoke("delete_web_password", {
          origin: entry.origin,
          username: entry.action.username,
        });
      } catch (error) {
        setStatus(t(`删除网页密码失败：${nativeMessage(error)}`, `Failed to delete web password: ${nativeMessage(error)}`));
        setConfirmRequest(null);
        return;
      }
    }

    const pages = [...config.pages];
    const page = { ...pages[entry.pageIndex], keys: { ...pages[entry.pageIndex].keys } };
    page.keys[entry.keyId] = { action: null };
    pages[entry.pageIndex] = page;
    await persistKeyboardEdit(config, { ...config, pages });
    setEditingId(null);
    setEditState(null);
    setStatus(t("绑定已移除。", "Binding removed."));
    setConfirmRequest(null);
  };

  const removeBinding = (entry: WebAccountEntry) => {
    setConfirmRequest({
      title: t("移除网页账号绑定", "Remove web account binding"),
      message: t(`将移除“${entry.action.name}”的按键绑定，并删除关联的已保存密码。`, `Remove the key binding for “${entry.action.name}” and delete its saved password?`),
      confirmLabel: t("移除绑定", "Remove binding"),
      onConfirm: () => performRemoveBinding(entry),
    });
  };

  useEffect(() => {
    if (!editingEntry || editState) return;
    setEditingId(editingEntry.id);
    setEditState(editStateFromAction(editingEntry.action));
    setStatus("");
  }, [editState, editingEntry]);

  return (
    <>
    <div
      ref={rootRef}
      className="settings-panel motion-panel"
      style={{
        width: "100%",
        height: "100%",
        display: "grid",
        gridTemplateColumns: "156px minmax(0, 1fr)",
        overflow: "hidden",
        boxSizing: "border-box",
      }}
    >
      <aside className="dl-settings-nav" aria-label={t("设置分类", "Settings categories")}>
        <h2>{t("设置", "Settings")}</h2>
        {(Object.keys(sections) as SettingsSection[]).map(id => {
          if (id === "environment" && !isMacPlatform()) return null;
          const section = sections[id];
          const { label, icon: Icon } = section;
          return (
            <Button variant="ghost" key={id} aria-pressed={activeSection === id}
              onClick={() => setActiveSection(id)}>
              {theme.iconSkin === "minimal" && "glyph" in section
                ? <LauncherIcon kind={section.glyph} size={16} skin={theme.iconSkin} />
                : <Icon size={16} aria-hidden="true" />}{label}
            </Button>
          );
        })}
      </aside>

      <main style={{ minHeight: 0, display: "flex", flexDirection: "column" }}>
        <header
          style={{
            height: 44,
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "0 14px",
            borderBottom: "1px solid var(--dl-border)",
          }}
        >
          <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 800, color: "var(--dl-text)" }}>
            {sections[activeSection].title}
          </div>
          <MacWindowControls onClose={onClose} closeTitle={t("关闭设置", "Close settings")} showPin={showWindowPin} />
        </header>

        <div ref={contentRef} className="motion-scroll-area" style={{ padding: 14, minHeight: 0 }}>
          {activeSection === "environment" ? (
            <EnvironmentPanel onConfigureRemote={() => setActiveSection("codexRemote")} />
          ) : activeSection === "appearance" ? (
            <>
              {status && <div role="status">{status}</div>}
              <div style={LABEL}>{t("界面语言", "Language")}</div>
              <div role="group" aria-label={t("界面语言", "Language")} style={ROW}>
                {(["zh", "en"] as const).map(language => (
                  <Button key={language} type="button" aria-pressed={locale === language}
                    onClick={() => setLocale(language)}
                    style={{ flex: 1, background: locale === language ? "var(--dl-highlight)" : undefined }}>
                    {language === "zh" ? "简体中文" : "English"}
                    <Check size={14} aria-hidden="true" style={{ visibility: locale === language ? "visible" : "hidden" }} />
                  </Button>
                ))}
              </div>
              <p style={{ color: "var(--dl-muted)", fontSize: "var(--dl-caption)", marginBottom: 16 }}>
                {t("切换后主窗口会刷新，其他工具重新打开后生效。", "Switching reloads this window. Reopen other tools to apply.")}
              </p>
              <div style={LABEL}>{t("键盘皮肤", "Keyboard skin")}</div>
              <div className="keyboard-skin-picker" role="group" aria-label={t("键盘皮肤", "Keyboard skin")}>
                {KEYBOARD_SKINS.map(({ id, name }) => {
                  const selected = theme.keyboardSkin === id;
                  return (
                    <Button key={id} aria-pressed={selected}
                      onClick={() => { if (!selected) persistTheme({ keyboardSkin: id }); }}>
                      <span className="keyboard-skin-sample" data-skin={id} aria-hidden="true">A</span>
                      {name}
                      {selected && <Check size={16} color="var(--dl-focus)" aria-hidden="true" />}
                    </Button>
                  );
                })}
              </div>
              {theme.keyboardSkin !== "original" && (
                <ThemePercent label={t("面板不透明度", "Panel opacity")} min={35} max={100}
                  value={theme.keycapOpacity} onChange={keycapOpacity => persistTheme({ keycapOpacity })} />
              )}
              <KeyboardBackground theme={theme} onChange={persistTheme} reducedMotion={reducedMotion} />
              <KeyboardSize scale={theme.keyboardScale} onChange={keyboardScale => persistTheme({ keyboardScale })}/>
              <div style={LABEL}>{t("图标皮肤", "Icon style")}</div>
              <div role="group" aria-label={t("图标皮肤", "Icon style")} style={{ ...ROW, flexWrap: "wrap" }}>
                {ICON_SKINS.map(({ id, name }) => {
                  const selected = theme.iconSkin === id;
                  return (
                    <Button key={id} aria-pressed={selected}
                      onClick={() => { if (!selected) persistTheme({ iconSkin: id }); }}
                      style={{
                        flex: "1 1 212px", justifyContent: "space-between", paddingBlock: 7,
                        borderColor: selected ? "var(--dl-focus)" : undefined,
                        background: selected ? "var(--dl-highlight)" : undefined,
                        filter: "none", transform: "none",
                      }}>
                      {name}
                      <span aria-hidden="true" style={{ display: "flex", alignItems: "center", gap: 5 }}>
                        {(["app", "folder", "url"] as const).map(kind => (
                          <LauncherIcon key={kind} skin={id} kind={kind} size={22} />
                        ))}
                        <Check size={16} color="var(--dl-focus)" style={{ visibility: selected ? "visible" : "hidden" }} />
                      </span>
                    </Button>
                  );
                })}
              </div>
              {theme.keyboardSkin === "original" && <>
              <div style={LABEL}>{t("预设主题", "Presets")}</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 14 }}>
                {THEME_PRESETS.map((preset) => (
                  <Button key={preset.name} onClick={() => persistTheme(preset.theme)}>
                    {preset.name}
                  </Button>
                ))}
              </div>

              <div style={LABEL}>{t("背景色", "Background color")}</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 14 }}>
                {PRESET_COLORS.map((color) => (
                  <Button variant="plain" aria-pressed={theme.bgColor === color}
                    key={color}
                    onClick={() => persistTheme({ bgColor: color })}
                    style={{
                      width: 24,
                      height: 24,
                      borderRadius: 6,
                      background: color,
                      border: theme.bgColor === color ? "2px solid var(--dl-focus)" : "1px solid var(--dl-border)",
                      cursor: "pointer",
                    }}
                    aria-label={t(`背景色 ${color}`, `Background color ${color}`)}
                  />
                ))}
                <label
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: 6,
                    border: "1px dashed var(--dl-border)",
                    cursor: "pointer",
                    position: "relative",
                    overflow: "hidden",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <span style={{ fontSize: "var(--dl-font-size-sm)", color: "var(--dl-muted)" }}>+</span>
                  <Input aria-label={t("自定义背景色", "Custom background color")}
                    type="color"
                    value={theme.bgColor}
                    onChange={(event) => persistTheme({ bgColor: event.target.value })}
                    style={{ position: "absolute", opacity: 0, width: "100%", height: "100%" }}
                  />
                </label>
              </div>

              <div style={LABEL}>{t("背景透明度", "Background opacity")}</div>
              <div style={ROW}>
                <Input aria-label={t("背景透明度", "Background opacity")} type="range" min={0.1} max={1} step={0.02} value={theme.bgOpacity} onChange={(event) => persistTheme({ bgOpacity: parseFloat(event.target.value) })} style={{ flex: 1 }} />
                <span style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", width: 34, textAlign: "right", fontFamily: "var(--dl-mono)" }}>{Math.round(theme.bgOpacity * 100)}%</span>
              </div>

              <div style={LABEL}>{t("模糊强度", "Blur")}</div>
              <div style={ROW}>
                <Input aria-label={t("模糊强度", "Blur")} type="range" min={0} max={60} step={2} value={theme.blurRadius} onChange={(event) => persistTheme({ blurRadius: parseFloat(event.target.value) })} style={{ flex: 1 }} />
                <span style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", width: 34, textAlign: "right", fontFamily: "var(--dl-mono)" }}>{theme.blurRadius}px</span>
              </div>

              <div style={LABEL}>{t("边框色", "Border color")}</div>
              <div style={{ ...ROW, marginBottom: 14 }}>
                <Input aria-label={t("边框色", "Border color")} type="color" value={theme.borderColor.slice(0, 7)} onChange={(event) => persistTheme({ borderColor: event.target.value + "1a" })} style={{ width: 24, height: 24, borderRadius: 6 }} />
                <span style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", fontFamily: "var(--dl-mono)" }}>{theme.borderColor.slice(0, 7)}</span>
              </div>

              <div style={LABEL}>{t("空键背景透明度", "Empty key opacity")}</div>
              <div style={ROW}>
                <Input aria-label={t("空键背景透明度", "Empty key opacity")} type="range" min={0} max={0.3} step={0.01} value={theme.keyBgOpacity} onChange={(event) => persistTheme({ keyBgOpacity: parseFloat(event.target.value) })} style={{ flex: 1 }} />
                <span style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", width: 34, textAlign: "right", fontFamily: "var(--dl-mono)" }}>{Math.round(theme.keyBgOpacity * 100)}%</span>
              </div>

              </>}
              <div style={LABEL}>{t("按键图标文字", "Key labels")}</div>
              <div style={{ ...ROW, justifyContent: "space-between", marginBottom: 2 }}>
                <Switch label={t("显示图标下方的名称", "Show names under icons")} checked={theme.showKeyLabels}
                  onCheckedChange={showKeyLabels => persistTheme({ showKeyLabels })} />
              </div>
            </>
          ) : activeSection === "widget" ? (
            <section className="motion-list" style={{ padding: 2 }}>
              <h2 style={{ margin: "0 0 8px", fontSize: "var(--dl-title)" }}>{t("小组件快捷入口", "Widget shortcuts")}</h2>
              <div style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", lineHeight: 1.65, marginBottom: 12 }}>
                {t("从虚拟键盘已有绑定中任意选择。小、中、大尺寸分别最多显示 4、8、16 个；超出部分仍会保存，可通过调整顺序决定优先显示。", "Choose keyboard bindings. Small, medium and large widgets show up to 4, 8 and 16 shortcuts. Extra shortcuts are saved. Reorder them to choose which appear first.")}
              </div>

              <div style={{ ...panelStyle, padding: 12, marginBottom: 12 }}>
                <div style={{ fontSize: "var(--dl-font-size-sm)", fontWeight: 800, color: "var(--dl-text)", marginBottom: 8 }}>
                  {t("已选择 ·", "Selected ·")} {widgetShortcuts.length}
                </div>
                {widgetShortcuts.length === 0 ? (
                  <div style={{ padding: "12px 4px", fontSize: "var(--dl-caption)", color: "var(--dl-muted)" }}>
                    {t("尚未选择。请从下方绑定列表添加。", "Add a binding below to get started.")}
                  </div>
                ) : (
                  <div style={{ display: "grid", gap: 7 }}>
                    {widgetShortcuts.map((shortcut, index) => {
                      const record = keyboardActions.find(
                        (item) => item.id === `keyboard:${shortcut.pageIndex}:${shortcut.keyId}`,
                      );
                      if (!record?.action) return null;
                      return (
                        <div
                          key={`${shortcut.pageIndex}:${shortcut.keyId}`}
                          style={{
                            display: "grid",
                            gridTemplateColumns: "32px minmax(0, 1fr) auto",
                            alignItems: "center",
                            gap: 9,
                            padding: "7px 8px",
                            borderRadius: 8,
                            border: "1px solid var(--dl-border)",
                            background: "var(--dl-highlight)",
                          }}
                        >
                          <ActionIcon action={record.action} size={28} />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: "var(--dl-caption)", fontWeight: 800, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {record.title}
                            </div>
                            <div style={{ marginTop: 3, fontSize: "var(--dl-caption)", color: "var(--dl-muted)" }}>
                              {record.subtitle}
                            </div>
                          </div>
                          <div style={{ display: "flex", gap: 5 }}>
                            <Button density="compact" type="button" aria-label={t("上移", "Move up")} disabled={index === 0} onClick={() => moveWidgetShortcut(index, -1)}>↑</Button>
                            <Button density="compact" type="button" aria-label={t("下移", "Move down")} disabled={index === widgetShortcuts.length - 1} onClick={() => moveWidgetShortcut(index, 1)}>↓</Button>
                            <Button density="compact" variant="danger" type="button" onClick={() => toggleWidgetShortcut(shortcut.pageIndex, shortcut.keyId)}>{t("移除", "Remove")}</Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div style={{ ...panelStyle, padding: 12 }}>
                <div style={{ fontSize: "var(--dl-font-size-sm)", fontWeight: 800, color: "var(--dl-text)", marginBottom: 8 }}>
                  {t("虚拟键盘绑定", "Keyboard bindings")}
                </div>
                {keyboardActions.length === 0 ? (
                  <div style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)" }}>{t("当前没有可添加的绑定。", "No bindings available.")}</div>
                ) : (
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 7 }}>
                    {keyboardActions.map((record) => {
                      if (!record.action || record.keyId === undefined) return null;
                      const pageIndex = Number(record.id.split(":")[1]);
                      const selected = widgetShortcuts.some(
                        (shortcut) => shortcut.pageIndex === pageIndex && shortcut.keyId === record.keyId,
                      );
                      return (
                        <Button variant="plain" aria-pressed={selected}
                          key={record.id}
                          type="button"
                          onClick={() => toggleWidgetShortcut(pageIndex, record.keyId!)}
                          style={{
                            minWidth: 0,
                            padding: 8,
                            borderRadius: 8,
                            border: selected ? "1px solid var(--dl-focus)" : "1px solid var(--dl-border)",
                            background: selected ? "var(--dl-highlight)" : "var(--dl-panel)",
                            color: "var(--dl-text)",
                            display: "grid",
                            gridTemplateColumns: "30px minmax(0, 1fr) auto",
                            alignItems: "center",
                            gap: 8,
                            textAlign: "left",
                            cursor: "pointer",
                          }}
                        >
                          <ActionIcon action={record.action} size={28} />
                          <span style={{ minWidth: 0 }}>
                            <span style={{ display: "block", fontSize: "var(--dl-caption)", fontWeight: 800, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{record.title}</span>
                            <span style={{ display: "block", marginTop: 3, fontSize: "var(--dl-caption)", color: "var(--dl-muted)" }}>{record.subtitle}</span>
                          </span>
                          <span style={{ fontSize: 15, color: selected ? "var(--dl-focus)" : "var(--dl-muted)" }}>{selected ? "✓" : "+"}</span>
                        </Button>
                      );
                    })}
                  </div>
                )}
              </div>
              {status && (
                <div style={{ marginTop: 10, color: status.toLowerCase().includes(t("失败", "failed")) ? "var(--dl-danger)" : "var(--dl-success)", fontSize: "var(--dl-caption)" }}>
                  {status}
                </div>
              )}
            </section>
          ) : activeSection === "entries" ? (
            <section className="motion-list" style={{ padding: 2 }}>
              <h2 style={{ margin: "0 0 12px", fontSize: "var(--dl-title)" }}>{t("入口", "Launch")}</h2>
              <div style={{ ...panelStyle, padding: 12, marginBottom: 12 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                  <div>
                    <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 700 }}>{t("开机自启动", "Launch at login")}</div>
                    <div style={{ fontSize: "var(--dl-font-size-sm)", color: "var(--dl-muted)", marginTop: 6 }}>
                      {t("登录系统后自动启动 DevLauncher，随时用快捷键打开虚拟键盘和搜索。", "Start DevLauncher at login to access the keyboard and search with shortcuts.")}
                    </div>
                  </div>
                  <Switch label={isAutostartLoading ? t("读取中", "Loading") : t("随系统启动", "Launch at login")} checked={isAutostartEnabled}
                    disabled={isAutostartLoading} onCheckedChange={setAutostartEnabled} />
                </div>
                <div style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", marginTop: 8, lineHeight: 1.6 }}>
                  {t("macOS 使用 LaunchAgent 登录项；Windows/Linux 由 Tauri 自启动插件按平台处理。", "macOS uses a LaunchAgent. Windows and Linux use Tauri’s autostart plugin.")}
                </div>
              </div>
              <div style={{ ...panelStyle, padding: 12, marginBottom: 12 }}>
                <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 700 }}>{t("虚拟键盘与搜索", "Keyboard and search")}</div>
                <div style={{ fontSize: "var(--dl-font-size-sm)", color: "var(--dl-muted)", marginTop: 6 }}>
                  {shortcutLabels.keyboard} {t("打开虚拟键盘。按", "opens the keyboard. Press")} {shortcutLabels.search} {t("搜索工具、按键绑定和最近动作。", "to search tools, bindings and recent actions.")}
                </div>
                {shortcutIssue && (
                  <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 10 }}>
                    <span role="alert" style={{ flex: 1, color: "var(--dl-danger)", fontSize: "var(--dl-font-size-sm)" }}>
                      {shortcutIssue}
                    </span>
                    <Button type="button" density="compact" onClick={retryShortcuts}>{t("重新注册", "Register again")}</Button>
                  </div>
                )}
                {isMacPlatform() && <>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 12 }}>
                    <strong>{t("默认后台组合键", "Default background shortcut")}</strong>
                    <div role="group" aria-label={t("默认后台组合键", "Default background shortcut")} style={{ display: "flex", gap: 5 }}>
                      {[true, false].map(ctrl => {
                        const selected = (config?.macCtrlShortcuts ?? false) === ctrl;
                        return <Button key={String(ctrl)} density="compact" variant={selected ? "primary" : "secondary"}
                          aria-pressed={selected} disabled={!config || savingEntry}
                          onClick={() => { if (!selected) void updateMacCtrlShortcuts(ctrl); }}>
                          {ctrl ? "Ctrl" : "⌘ ⌥"} + {t("按键", "Key")}
                        </Button>;
                      })}
                    </div>
                  </div>
                  <div style={{ fontSize: "var(--dl-font-size-sm)", color: "var(--dl-muted)", marginTop: 6, lineHeight: 1.6 }}>
                    {t("双击 Ctrl 唤出后，直接按字母或数字。右键编辑按键，可单独设置全局或指定应用快捷键。",
                       "Double-tap Ctrl, then press a letter or number. Right-click a key to set a global or app-specific shortcut.")}
                    {config?.macCtrlShortcuts && <div>{t("全局 Ctrl 组合键可能占用终端的 Ctrl + C 等操作。",
                      "Global Ctrl shortcuts may override terminal commands such as Ctrl + C.")}</div>}
                  </div>
                </>}
              </div>
              {entryError && <div role="alert" style={{ color: "var(--dl-danger)", fontSize: "var(--dl-font-size-sm)", marginBottom: 12 }}>{entryError}</div>}
              {(isMacPlatform() || isWindowsPlatform()) && (
                <div style={{ ...panelStyle, padding: 12, marginBottom: 12 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                    <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 700 }}>{t("灵动岛", "Dynamic Island")}</div>
                    {entrySwitch("island", t("显示灵动岛", "Show Dynamic Island"))}
                  </div>
                  <div style={{ fontSize: "var(--dl-font-size-sm)", color: "var(--dl-muted)", lineHeight: 1.6, marginTop: 6 }}>
                    {isWindowsPlatform()
                      ? t("将鼠标移至主屏幕顶边正中，或悬停在胶囊上展开快捷工具。单击胶囊打开虚拟键盘。",
                          "Move to the top center of the main display or hover over the pill to expand tools. Click the pill to open the keyboard.")
                      : t("将鼠标移至主屏幕顶边正中展开快捷工具。单击键盘图标打开虚拟键盘。",
                          "Move to the top center of the main display to expand tools. Click the keyboard icon to open the keyboard.")}
                  </div>
                  <IslandSettings workflows={config?.workflows ?? []} editId={islandEdit}
                    onEditHandled={onIslandEditHandled ?? (() => {})} />
                </div>
              )}
              <div style={{ ...panelStyle, padding: 12 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                  <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 700, marginRight: "auto" }}>{t("桌面宠物", "Desktop pet")}</div>
                  {entrySwitch("petOnStartup", t("启动时显示桌宠", "Show pet at launch"))}
                  <Switch label={t("Codex 联动", "Connect Codex")} checked={Boolean(config?.pet?.codex?.enabled)} disabled={!config}
                    onCheckedChange={enabled => setPetCodexEnabled(enabled).catch(error => setStatus(nativeMessage(error)))} />
                </div>
                <div style={{ fontSize: "var(--dl-font-size-sm)", color: "var(--dl-muted)", marginTop: 6 }}>
                  {t("按", "Press")} {shortcutLabels.pet} {t("临时显示或隐藏桌宠。拖动可调整位置，单击展开菜单。", "to toggle the pet. Drag to move or click to open its menu.")}
                </div>
                <div style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", marginTop: 8, lineHeight: 1.6 }}>
                  {t("开启 Codex 联动后，桌宠会在显示期间接收任务状态。", "The pet receives Codex task updates while visible.")}
                </div>
                <div style={{ marginTop: 14, borderTop: "1px solid var(--dl-border)", paddingTop: 12 }}>
                  <div style={{ fontSize: "var(--dl-font-size-sm)", fontWeight: 800, color: "var(--dl-text)", marginBottom: 8 }}>
                    {t("菜单快捷入口", "Menu shortcuts")}
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }}>
                    {petMenuActions.map((action, index) => (
                      <Button variant="plain"
                        key={index}
                        type="button"
                        onClick={() => setPetMenuEditIndex(index)}
                        disabled={!config}
                        title={action ? `${action.name} / ${ACTION_TYPE_META[action.type].label}` : t(`添加宠物菜单 ${index + 1}`, `Add pet shortcut ${index + 1}`)}
                        style={{
                          minHeight: 72,
                          borderRadius: 9,
                          border: action ? "1px solid var(--dl-border)" : "1px dashed var(--dl-border)",
                          background: action ? "var(--dl-highlight)" : "var(--dl-panel)",
                          color: "var(--dl-text)",
                          display: "flex",
                          flexDirection: "column",
                          alignItems: "center",
                          justifyContent: "center",
                          gap: 5,
                          cursor: config ? "pointer" : "default",
                          overflow: "hidden",
                        }}
                      >
                        {action ? (
                          <>
                            <ActionIcon action={action} size={24} />
                            <span style={{ fontSize: "var(--dl-caption)", fontWeight: 800, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {action.name}
                            </span>
                            <span style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)" }}>
                              {ACTION_TYPE_META[action.type].label}
                            </span>
                          </>
                        ) : (
                          <>
                            <span style={{ fontSize: 18, lineHeight: 1 }}>+</span>
                            <span style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)" }}>{t("添加", "Add")}</span>
                          </>
                        )}
                      </Button>
                    ))}
                  </div>
                  <div style={{ marginTop: 8, fontSize: "var(--dl-caption)", color: "var(--dl-muted)", lineHeight: 1.6 }}>
                    {t("宠物菜单固定保留键盘模式；这里最多添加 3 个自定义入口。", "Keyboard mode stays in the menu. Add up to three custom shortcuts.")}
                  </div>
                </div>
                {status && (
                  <div style={{ marginTop: 8, color: (locale === "zh" ? status.includes("已") : /^(Saved|Password cleared|Binding removed|Pet |Launch at login |Codex )/.test(status)) ? "var(--dl-success)" : "var(--dl-danger)", fontSize: "var(--dl-caption)" }}>
                    {status}
                  </div>
                )}
              </div>
            </section>
	          ) : activeSection === "cloudSync" ? (
	            <section className="motion-list" style={{ padding: 2 }}>
	              <h2 style={{ margin: "0 0 12px", fontSize: "var(--dl-title)" }}>{t("云端同步", "Cloud sync")}</h2>
	              <div style={{ ...panelStyle, padding: 12, marginBottom: 12 }}>
	                <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 700 }}>{t("同步密钥", "Sync key")}</div>
	                <div style={{ fontSize: "var(--dl-font-size-sm)", color: "var(--dl-muted)", marginTop: 6, lineHeight: 1.6 }}>
	                  {t("用同步密钥连接你的私有同步服务。网页和 SSH 密码、私钥及本地文件内容不会上传。", "Use your sync key to connect to your private server. Web and SSH passwords, private keys and local file contents stay on this device.")}
	                </div>
	                <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: 10, marginTop: 12 }}>
	                  <div>
	                    <div style={LABEL}>{t("服务地址", "Server URL")}</div>
	                    <Input aria-label={t("服务地址", "Server URL")} className="w-full"
	                      value={cloudSyncBaseUrl}
	                      onChange={(event) => setCloudSyncBaseUrl(event.target.value)}
	                      placeholder="http://127.0.0.1:8787"
	                    />
	                  </div>
	                  <div>
	                    <div style={LABEL}>{t("同步密钥", "Sync key")}</div>
	                    <Input aria-label={t("同步密钥", "Sync key")} className="w-full"
	                      type="text"
	                      value={cloudSyncKey}
	                      onChange={(event) => setCloudSyncKey(event.target.value)}
	                      placeholder={t("输入或生成 dlsk_...", "Enter or generate dlsk_…")}
	                      autoComplete="off"
	                      spellCheck={false}
	                    />
	                  </div>
	                </div>
	                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
	                  <Button variant="primary"
	                    type="button"
	                    onClick={generateCloudSyncConnection}
	                    disabled={cloudSyncLoading !== null}
	                  >
	                    {cloudSyncLoading === "generate" ? t("生成中", "Generating") : t("生成并保存密钥", "Generate and save key")}
	                  </Button>
	                  <Button
	                    type="button"
	                    onClick={saveCloudSyncConnection}
	                    disabled={cloudSyncLoading !== null || !cloudSyncKey.trim()}
	                  >
	                    {cloudSyncLoading === "save" ? t("保存中", "Saving") : t("保存密钥", "Save key")}
	                  </Button>
	                  <Button
	                    type="button"
	                    onClick={refreshCloudSyncStatus}
	                    disabled={cloudSyncLoading !== null}
	                  >
	                    {cloudSyncLoading === "status" ? t("刷新中", "Refreshing") : t("刷新状态", "Refresh status")}
	                  </Button>
	                </div>
	              </div>

	              <div style={{ ...panelStyle, padding: 12, marginBottom: 12 }}>
	                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
	                  <div>
	                    <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 700 }}>{t("配置快照", "Settings snapshot")}</div>
	                    <div style={{ fontSize: "var(--dl-font-size-sm)", color: "var(--dl-muted)", marginTop: 6, lineHeight: 1.6 }}>
	                      {t("上传键盘配置、快捷记忆和令牌（含密钥）。恢复时会先备份本机文件再覆盖。", "Upload keyboard settings, quick notes and tokens including secrets. Restoring backs up local files before replacing them.")}
	                    </div>
	                  </div>
	                  <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
	                    <Button variant="primary"
	                      type="button"
	                      onClick={uploadCloudSync}
	                      disabled={cloudSyncLoading !== null}
	                    >
	                      {cloudSyncLoading === "upload" ? t("上传中", "Uploading") : t("上传当前配置", "Upload settings")}
	                    </Button>
	                    <Button variant="danger"
	                      type="button"
	                      onClick={restoreCloudSync}
	                      disabled={cloudSyncLoading !== null}
	                    >
	                      {cloudSyncLoading === "restore" ? t("恢复中", "Restoring") : t("从云端恢复", "Restore from cloud")}
	                    </Button>
	                  </div>
	                </div>
	                <div style={{ marginTop: 12, fontSize: "var(--dl-caption)", color: "var(--dl-muted)", lineHeight: 1.7 }}>
	                  {cloudSyncLatest ? (
	                    <>
	                      {t("最近快照：", "Latest snapshot: ")}{new Date(cloudSyncLatest.createdAt).toLocaleString(locale)}
	                      {cloudSyncLatest.deviceName ? ` / ${cloudSyncLatest.deviceName}` : ""}
	                      {cloudSyncLatest.appVersion ? ` / v${cloudSyncLatest.appVersion}` : ""}
	                      {cloudSyncLatest.totpCount != null ? t(` / ${cloudSyncLatest.totpCount} 个令牌`, ` / ${cloudSyncLatest.totpCount} tokens`) : t(" / 未包含令牌", " / No tokens")}
	                    </>
	                  ) : (
	                    t("暂无云端快照。", "No cloud snapshots yet.")
	                  )}
	                </div>
	                {cloudSyncBackups.length > 0 && (
	                  <div style={{ marginTop: 8, fontSize: "var(--dl-caption)", color: "var(--dl-muted)", lineHeight: 1.7 }}>
	                    {t("本机备份：", "Local backups: ")}{cloudSyncBackups.join(" / ")}
	                  </div>
	                )}
	              </div>

	              <div style={{ fontSize: "var(--dl-caption)", color: cloudSyncMessage.toLowerCase().includes(t("失败", "failed")) ? "var(--dl-danger)" : "var(--dl-success)", lineHeight: 1.7 }}>
	                {cloudSyncMessage}
	              </div>
	            </section>
	          ) : activeSection === "codexRemote" ? (
	            <CodexRemoteSettings />
	          ) : activeSection === "plugins" ? (
	            <PluginCenter />
          ) : (
            webAccounts.length === 0 ? (
              <section className="dl-account-empty">
                <h2>{t("尚未绑定网页账号", "No web accounts linked")}</h2>
                <p>{t("右键点击虚拟键盘上的按键，选择「网址」并启用 Chrome 自动填入。保存后就能在这里管理账号。", "Right-click a key, select URL and turn on Chrome autofill. Save to manage your account here.")}</p>
                <WebAccountHelp />
              </section>
            ) : <div style={{ display: "grid", gridTemplateColumns: "minmax(190px, 0.9fr) minmax(280px, 1.1fr)", gap: 12, minHeight: 0 }}>
              <section style={{ border: "1px solid var(--dl-border)", borderRadius: 10, overflow: "hidden", minHeight: 0 }}>
                <div style={{ padding: "9px 10px", borderBottom: "1px solid var(--dl-border)", color: "var(--dl-text)", fontSize: "var(--dl-font-size-sm)", fontWeight: 800 }}>
                  {t("已绑定账号", "Linked accounts")}
                </div>
                <WebAccountHelp />
                <div className="motion-list motion-scroll-area" style={{ maxHeight: 420 }}>
                  {webAccounts.map((entry) => (
                    <Button variant="plain" aria-pressed={editingEntry?.id === entry.id}
                      key={entry.id}
                      onClick={() => beginEdit(entry)}
                      style={{
                        width: "100%",
                        padding: 10,
                        border: "none",
                        borderBottom: "1px solid var(--dl-border)",
                        background: editingEntry?.id === entry.id ? "var(--dl-highlight)" : "transparent",
                        color: "var(--dl-text)",
                        cursor: "pointer",
                        textAlign: "left",
                      }}
                    >
                      <div style={{ fontSize: "var(--dl-font-size-sm)", fontWeight: 800, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{entry.action.name}</div>
                      <div style={{ marginTop: 5, fontSize: "var(--dl-caption)", color: "var(--dl-muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {entry.pageName} / {entry.keyId} / {entry.action.username || t("未设置账号", "No account set")}
                      </div>
                    </Button>
                  ))}
                </div>
              </section>

              <section className="motion-scroll-area" style={{ border: "1px solid var(--dl-border)", borderRadius: 10, padding: 12, minHeight: 0 }}>
                {!editingEntry || !editState ? (
                  <div style={{ color: "var(--dl-muted)", fontSize: "var(--dl-font-size-sm)" }}>{t("选择左侧账号进行管理。", "Select an account on the left.")}</div>
                ) : (
                  <>
                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 10 }}>
                      <div>
                        <div style={{ fontSize: "var(--dl-font-size-sm)", color: "var(--dl-text)", fontWeight: 800 }}>{editingEntry.pageName} / {editingEntry.keyId}</div>
                        <div style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", marginTop: 4 }}>{editingEntry.origin || t("无有效 origin", "Invalid origin")}</div>
                      </div>
                      <Button variant="danger" onClick={() => removeBinding(editingEntry)}>{t("移除", "Remove")}</Button>
                    </div>

                    <div style={LABEL}>{t("名称", "Name")}</div>
                    <Input aria-label={t("名称", "Name")} className="w-full" style={{ marginBottom: 10 }} value={editState.name} onChange={(event) => setEditState({ ...editState, name: event.target.value })} />
                    <div style={LABEL}>{t("网址", "URL")}</div>
                    <Input aria-label={t("网址", "URL")} className="w-full" style={{ marginBottom: 10 }} value={editState.target} onChange={(event) => setEditState({ ...editState, target: event.target.value })} />
                    <div style={LABEL}>{t("账号", "Account")}</div>
                    <Input aria-label={t("账号", "Account")} className="w-full" style={{ marginBottom: 10 }} value={editState.username} onChange={(event) => setEditState({ ...editState, username: event.target.value })} />
                    <div style={LABEL}>{t("重设密码", "Reset password")}</div>
                    <Input aria-label={t("重设密码", "Reset password")} className="w-full"
                      style={{ marginBottom: 10 }}
                      type="password"
                      value={editState.password}
                      placeholder={editingEntry.action.hasPassword ? t("已保存，留空不修改", "Saved. Leave blank to keep.") : t("输入后保存到系统凭据", "Save in system credentials")}
                      onChange={(event) => setEditState({ ...editState, password: event.target.value })}
                    />

                    <label style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--dl-muted)", fontSize: "var(--dl-font-size-sm)", marginBottom: 8 }}>
                      <Input type="checkbox" checked={editState.autofill} onChange={(event) => setEditState({ ...editState, autofill: event.target.checked })} />
                      {t("启用 Chrome 自动填入", "Enable Chrome autofill")}
                    </label>
                    <label style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--dl-muted)", fontSize: "var(--dl-font-size-sm)", marginBottom: 10 }}>
                      <Input type="checkbox" checked={editState.autoSubmit} onChange={(event) => setEditState({ ...editState, autoSubmit: event.target.checked })} />
                      {t("填入后自动提交", "Submit after autofill")}
                    </label>

                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                      <div>
                        <div style={LABEL}>{t("账号选择器", "Account selector")}</div>
                        <Input aria-label={t("账号选择器", "Account selector")} className="w-full" value={editState.usernameSelector} onChange={(event) => setEditState({ ...editState, usernameSelector: event.target.value })} placeholder={t("可选", "Optional")} />
                      </div>
                      <div>
                        <div style={LABEL}>{t("密码选择器", "Password selector")}</div>
                        <Input aria-label={t("密码选择器", "Password selector")} className="w-full" value={editState.passwordSelector} onChange={(event) => setEditState({ ...editState, passwordSelector: event.target.value })} placeholder={t("可选", "Optional")} />
                      </div>
                    </div>

                    <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
                      {editingEntry.action.hasPassword && <Button variant="danger" onClick={() => clearPassword(editingEntry)}>{t("清除密码", "Clear password")}</Button>}
                      <Button variant="primary" onClick={() => updateEntry(editingEntry, editState)}>{t("保存", "Save")}</Button>
                    </div>
                    {status && (
                      <div style={{ marginTop: 10, color: (locale === "zh" ? status.includes("已") : /^(Saved|Password cleared|Binding removed|Pet |Launch at login |Codex )/.test(status)) ? "var(--dl-success)" : "var(--dl-danger)", fontSize: "var(--dl-caption)" }}>
                        {status}
                      </div>
                    )}
                  </>
                )}
              </section>
            </div>
          )}
        </div>
      </main>
    </div>
    {petMenuEditIndex !== null && (
      <BindingModal
        keyId={`pet-menu-${petMenuEditIndex + 1}`}
        bindingLabel={t(`宠物菜单 ${petMenuEditIndex + 1}`, `Pet shortcut ${petMenuEditIndex + 1}`)}
        initialAction={petMenuActions[petMenuEditIndex]}
        onClose={() => setPetMenuEditIndex(null)}
        onSave={(action) => {
          const index = petMenuEditIndex;
          if (index === null) return;
          setPetMenuEditIndex(null);
          void persistPetMenuAction(index, action).catch((error) => setStatus(nativeMessage(error)));
        }}
        onClear={() => {
          const index = petMenuEditIndex;
          if (index === null) return;
          setPetMenuEditIndex(null);
          void persistPetMenuAction(index, null).catch((error) => setStatus(nativeMessage(error)));
        }}
      />
    )}
    {confirmRequest && (
      <ConfirmDialog
        title={confirmRequest.title}
        message={confirmRequest.message}
        confirmLabel={confirmRequest.confirmLabel}
        tone={confirmRequest.tone}
        onConfirm={confirmRequest.onConfirm}
        onCancel={() => setConfirmRequest(null)}
      />
    )}
    </>
  );
}
