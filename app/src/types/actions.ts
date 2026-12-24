// -----------------------------------------------
// Action 类型系统 - V1 核心抽象
// -----------------------------------------------

import { t } from "../i18n";
import { BUILTIN_FEATURES, catalogFeature, type BoundFeature } from "@/builtins/catalog";
import { legacyRemoteNames } from "@/builtins/remotedesk/manifest";
export { BUILTIN_FEATURES, type BuiltinFeature } from "@/builtins/catalog";

export type ActionType = "app" | "folder" | "file" | "url" | "ssh" | "script" | "system" | "builtin" | "plugin" | "workflow" | "project_task" | "capability";

interface ActionBase {
  type: ActionType;
  name: string;
  icon?: string;
}

export interface AppAction extends ActionBase {
  type: "app";
  target: string;
  args?: string[];
}

export type FolderOpenWith = "explorer" | "vscode" | "cursor" | "custom";

export interface FolderAction extends ActionBase {
  type: "folder";
  target: string;
  openWith?: FolderOpenWith;
  customOpener?: string;
  customOpenerArgs?: string;
}

export interface FileAction extends ActionBase {
  type: "file";
  target: string;
}

export interface UrlAction extends ActionBase {
  type: "url";
  target: string;
  username?: string;
  /** Password is stored in the OS credential store, not here. */
  hasPassword?: boolean;
  /** Open in Google Chrome and let the DevLauncher Chrome extension fill matching login forms. */
  autofill?: boolean;
  /** Submit after filling. Disabled by default for safety. */
  autoSubmit?: boolean;
  /** Optional CSS selector override for unusual login pages. */
  usernameSelector?: string;
  /** Optional CSS selector override for unusual login pages. */
  passwordSelector?: string;
}

export type SshTerminal = "auto" | "wt" | "cmd" | "powershell" | "gitbash" | "terminal";

export interface SshAction extends ActionBase {
  type: "ssh";
  host: string;
  user: string;
  port?: number;
  identity?: string;
  /** Password is stored in the OS credential store, not here. */
  hasPassword?: boolean;
  /** Preferred terminal for launching the SSH session. */
  terminal?: SshTerminal;
}

export interface ScriptAction extends ActionBase {
  type: "script";
  shell: "powershell" | "cmd" | "bat" | "wsl" | "terminal";
  content: string;
  file?: string;
}

export type SystemCommand =
  | "lock" | "sleep" | "calculator" | "notepad"
  | "explorer" | "taskmanager" | "shutdown" | "restart";

export interface SystemAction extends ActionBase {
  type: "system";
  command: SystemCommand;
}

export interface BuiltinAction extends ActionBase {
  type: "builtin";
  feature: BoundFeature;
}

export interface PluginAction extends ActionBase {
  type: "plugin";
  pluginId: string;
  actionId: string;
}

export interface WorkflowAction extends ActionBase {
  type: "workflow";
  workflowId: string;
}

export interface ProjectTaskAction extends ActionBase {
  type: "project_task";
  projectId: string;
  provider: "runme" | "package" | string;
  sourceKey: string;
  file: string;
  taskName: string;
}

export type CapabilityValue = string | number | boolean | string[];
export type CapabilityFieldType = "string" | "number" | "boolean" | "string_array";

export interface WorkflowCapabilityField {
  key: string;
  title: string;
  description: string;
  fieldType: CapabilityFieldType;
  required: boolean;
  secret: boolean;
  defaultValue?: CapabilityValue;
}

export interface WorkflowCapabilityDescriptor {
  id: string;
  version: number;
  title: string;
  description: string;
  category: "data" | "system" | "productivity" | "media" | "network";
  executionMode: "sync" | "background" | "interactive";
  platforms: WorkflowPlatform[];
  inputs: WorkflowCapabilityField[];
  outputs: WorkflowCapabilityField[];
  permissions: string[];
}

export interface WorkflowCapabilityArtifact {
  id: string;
  name: string;
  artifactType: string;
  mediaType?: string;
  path?: string;
}

export interface WorkflowCapabilityAction extends ActionBase {
  type: "capability";
  capabilityId: string;
  inputs: Record<string, CapabilityValue>;
}

// -----------------------------------------------
// Clipboard Entry
// -----------------------------------------------

export type ClipboardEntry =
  | { kind: "files"; id: string; paths: string[] }
  | { kind: "text"; id: string; content: string }
  | { kind: "image"; id: string; data: string; width: number; height: number };

export type ClipboardFavorite = ClipboardEntry & { note?: string };

export const SYSTEM_PRESETS: { command: SystemCommand; name: string; emoji: string }[] = [
  { command: "calculator", name: t("计算器", "Calculator"), emoji: "🔢" },
  { command: "notepad",    name: t("记事本", "Text editor"), emoji: "📝" },
  { command: "explorer",   name: t("文件管理器", "File manager"), emoji: "📂" },
  { command: "taskmanager",name: t("任务管理器", "Task manager"), emoji: "📊" },
  { command: "lock",       name: t("锁屏", "Lock screen"), emoji: "🔒" },
  { command: "sleep",      name: t("睡眠", "Sleep"), emoji: "💤" },
  { command: "shutdown",   name: t("关机", "Shut down"), emoji: "⏻" },
  { command: "restart",    name: t("重启", "Restart"), emoji: "🔄" },
];

export type Action =
  | AppAction
  | FolderAction
  | FileAction
  | UrlAction
  | SshAction
  | ScriptAction
  | SystemAction
  | BuiltinAction
  | PluginAction
  | WorkflowAction
  | ProjectTaskAction
  | WorkflowCapabilityAction;

// Keep saved names untouched so the editor still compares against the original revision.
export function actionDisplayName(action: Action): string {
  return action.type === "builtin" && catalogFeature(action.feature) === "remotedesk" && legacyRemoteNames.includes(action.name)
    ? BUILTIN_FEATURES.remotedesk.name : action.name;
}

export type WorkflowFailurePolicy = "stop" | "continue";

export type WorkflowPlatform = "macos" | "windows" | "linux";

export interface WorkflowRetryPolicy {
  maxAttempts: number;
  delayMs: number;
}

export type StepCondition =
  | { type: "always" }
  | { type: "previous_success" }
  | { type: "previous_failed" }
  | { type: "platform"; platform: WorkflowPlatform }
  | { type: "path_exists"; path: string }
  | { type: "env_equals"; name: string; value: string };

export type CompletionRule =
  | { type: "action_resolved" }
  | { type: "capability_completed" }
  | { type: "process_started"; stabilizationMs: number; timeoutMs: number }
  | { type: "process_exit"; successCodes: number[]; timeoutMs: number }
  | { type: "port_ready"; host: string; port: number; intervalMs: number; timeoutMs: number }
  | { type: "timer"; durationMs: number }
  | { type: "manual"; timeoutMs?: number }
  | { type: "window_ready"; titleContains: string; timeoutMs: number }
  | { type: "url_ready"; urlPattern: string; timeoutMs: number }
  | { type: "connection_ready"; timeoutMs: number };

export interface WorkflowStep {
  id: string;
  name: string;
  enabled: boolean;
  action: Action;
  condition: StepCondition;
  completion: CompletionRule;
  delayMs: number;
  retry?: WorkflowRetryPolicy;
  onFailure?: WorkflowFailurePolicy;
}

export interface WorkflowSchedule {
  enabled: boolean;
  mode?: "interval" | "daily";
  intervalMinutes: number;
  dailyTime?: string;
}

export interface WorkflowConfigFile {
  id: string;
  name: string;
  path: string;
}

export interface WorkflowDefinition {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  failurePolicy: WorkflowFailurePolicy;
  schedule?: WorkflowSchedule;
  configFiles?: WorkflowConfigFile[];
  defaultConfigId?: string;
  steps: WorkflowStep[];
  createdAt: string;
  updatedAt: string;
}

export type WorkflowRunStatus =
  | "pending"
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted";

export type WorkflowStepRunStatus =
  | "pending"
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "skipped"
  | "cancelled";

export interface WorkflowStepRun {
  externalReuse?: boolean;
  failure?: { code: string; exitCode?: number; port?: number; statusCode?: number };
  stepId: string;
  name: string;
  status: WorkflowStepRunStatus;
  attempt?: number;
  message?: string;
  output?: string;
  outputs?: Record<string, CapabilityValue>;
  artifacts?: WorkflowCapabilityArtifact[];
  terminalSessionId?: string;
}

export interface WorkflowRun {
  recipeRevision?: string;
  worktreeId?: string;
  id: string;
  workflowId: string;
  workflowName: string;
  startedAt: number;
  finishedAt?: number;
  projectId?: string;
  configId?: string;
  configName?: string;
  operationsLaunch?: { projectId: string; planId: string; name: string };
  trigger: "manual" | "step" | "schedule";
  status: WorkflowRunStatus;
  currentStepId?: string;
  steps: WorkflowStepRun[];
  message?: string;
}

// -----------------------------------------------
// Page / Key layout
// -----------------------------------------------

export interface BindingShortcut {
  scope: "keyboard" | "global" | "app";
  app?: string;
  modifier?: "ctrl" | "cmdOption";
}

export interface KeyBinding {
  action: Action | null;
  shortcut?: BindingShortcut;
}

export type KeyId =
  | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "0"
  | "Q" | "W" | "E" | "R" | "T" | "Y" | "U" | "I" | "O" | "P"
  | "A" | "S" | "D" | "F" | "G" | "H" | "J" | "K" | "L"
  | "Z" | "X" | "C" | "V" | "B" | "N" | "M";

export const KEY_ROWS: KeyId[][] = [
  ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
  ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"],
  ["A", "S", "D", "F", "G", "H", "J", "K", "L"],
  ["Z", "X", "C", "V", "B", "N", "M"],
];

export type KeyMap = Partial<Record<KeyId, KeyBinding>>;

export interface Page {
  name: string;
  keys: KeyMap;
}

export const KEYBOARD_SCENES = ["off", "auto", "ink", "town", "cat", "orbit"] as const;
export type KeyboardScene = typeof KEYBOARD_SCENES[number];

export interface ThemeConfig {
  bgColor: string;       // hex color, e.g. "#10121f"
  bgOpacity: number;     // 0-1, glass panel opacity
  blurRadius: number;    // backdrop blur px
  borderColor: string;   // hex color for border
  keyBgOpacity: number;  // unbound key background opacity 0-1
  showKeyLabels: boolean;
  iconSkin: "classic" | "minimal";
  keyboardSkin: "original" | "silver" | "graphite";
  keyboardScene: KeyboardScene;
  sceneOpacity: number;
  sceneSpeed: number;
  sceneInteraction: boolean;
  keycapOpacity: number; // physical keyboard panel opacity in percent (35-100)
  keyboardScale: number; // preferred size in percent, independent of screen bounds
}

export interface WidgetShortcut {
  pageIndex: number;
  keyId: KeyId;
}

export interface WidgetConfig {
  shortcuts: WidgetShortcut[];
}

export const DEFAULT_THEME: ThemeConfig = {
  bgColor: "#101622",
  bgOpacity: 0.92,
  blurRadius: 24,
  borderColor: "#77778c78",
  keyBgOpacity: 0.055,
  showKeyLabels: true,
  iconSkin: "minimal",
  keyboardSkin: "original",
  keyboardScene: "off",
  sceneOpacity: 65,
  sceneSpeed: 100,
  sceneInteraction: true,
  keycapOpacity: 88,
  keyboardScale: 100,
};

export interface KeyboardConfig {
  pages: Page[];
  macCtrlShortcuts?: boolean;
  theme?: ThemeConfig;
  widget?: WidgetConfig;
  schemaVersion?: number;
  revision?: number;
  workflows?: WorkflowDefinition[];
}

// -----------------------------------------------
// Action type metadata
// -----------------------------------------------

export const ACTION_TYPE_META: Record<ActionType, { label: string; color: string; bg: string }> = {
  app:    { label: t("应用程序", "App"), color: "#60a5fa", bg: "rgba(37,99,235,0.75)" },
  folder: { label: t("文件夹", "Folder"),   color: "#fbbf24", bg: "rgba(180,100,10,0.75)" },
  file:   { label: t("文件", "File"),     color: "#fbbf24", bg: "rgba(180,100,10,0.75)" },
  url:    { label: t("网址", "Website"),     color: "#34d399", bg: "rgba(5,120,80,0.75)" },
  ssh:    { label: "SSH",      color: "#c084fc", bg: "rgba(120,40,180,0.75)" },
  script: { label: t("脚本", "Script"),     color: "#f87171", bg: "rgba(180,30,30,0.75)" },
  project_task: { label: t("项目任务", "Project task"), color: "#22d3ee", bg: "rgba(8,145,178,0.75)" },
  system: { label: t("系统", "System"),     color: "#94a3b8", bg: "rgba(60,80,120,0.75)" },
  builtin: { label: t("内置", "Built-in"),    color: "#7dd3fc", bg: "rgba(18,22,45,0.90)" },
  plugin: { label: t("插件", "Plugin"),     color: "#a7f3d0", bg: "rgba(20,120,90,0.78)" },
  workflow: { label: t("工作流", "Workflow"), color: "#fb7185", bg: "rgba(159,18,57,0.75)" },
  capability: { label: t("能力", "Capability"), color: "#2dd4bf", bg: "rgba(13,148,136,0.75)" },
};
