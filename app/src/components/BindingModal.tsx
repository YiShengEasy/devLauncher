import { nativeMessage } from "@/nativeMessage";
import { t } from "../i18n";
import { ChromeHelp } from "./DependencyHelp";
import { Button, Input, Select, TextArea, isSelectPopupTarget } from "@/components/ui/controls";
import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as dialogOpen } from "@tauri-apps/plugin-dialog";
import type {
  Action, ActionType, BindingShortcut,
  FolderAction, UrlAction, SshAction, ScriptAction, SystemAction, BuiltinAction, BuiltinFeature, SshTerminal, FolderOpenWith, SystemCommand, PluginAction, WorkflowAction, WorkflowDefinition, WorkflowCapabilityAction, WorkflowCapabilityDescriptor, CapabilityValue
} from "@/types/actions";
import { ACTION_TYPE_META, SYSTEM_PRESETS, BUILTIN_FEATURES } from "@/types/actions";
import { isBuiltinFeature } from "@/builtins/catalog";
import { BuiltinPicker } from "@/components/BuiltinPicker";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { CloseIcon } from "@/icons";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { SystemCommandIcon } from "@/icons/SystemCommandIcon";
import { AppWindow, ChevronDown, FolderOpen, Globe, Keyboard } from "lucide-react";
import { animateDialogEnter, animateListEnter } from "@/motion/presets";
import { useGsapContext } from "@/motion/useGsapContext";
import { useReducedMotion } from "@/motion/useReducedMotion";
import { isMacPlatform } from "@/platform/shortcuts";
import { listInstalledPlugins } from "@/plugins/api";
import { pluginIconSrc } from "@/plugins/registry";
import type { InstalledPlugin } from "@/plugins/types";
import { matchingOfficialTemplateId } from "@/api/workflowTemplates";
import "./bindingModal.css";

interface BindingModalProps {
  keyId: string;
  bindingLabel?: string;
  initialAction?: Action | null;
  initialShortcut?: BindingShortcut;
  macCtrlShortcuts?: boolean;
  workflows?: WorkflowDefinition[];
  capabilities?: WorkflowCapabilityDescriptor[];
  capabilityReferences?: Array<{ label: string; value: string }>;
  onClose: () => void;
  onSave: (action: Action, shortcut?: BindingShortcut) => void;
  onClear?: () => void;
}

const PRIMARY_TYPES: ActionType[] = ["app", "folder", "file", "url", "builtin"];
const MAC_UNSUPPORTED_SYSTEM_COMMANDS = new Set<SystemCommand>(["taskmanager", "shutdown", "restart"]);

const LABEL_STYLE: React.CSSProperties = {
  fontSize: "var(--dl-font-size-sm)", color: "var(--dl-muted)",
  marginBottom: 4, display: "block",
};

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <span style={LABEL_STYLE}>{label}</span>
      {children}
    </div>
  );
}

function OptionalFields({ label, configured, children }: {
  label: string;
  configured: boolean;
  children: React.ReactNode;
}) {
  // The disclosure should stay open when the user clears its last value.
  const [initiallyOpen] = useState(configured);
  return <details open={initiallyOpen}>
    <summary>{label}</summary>
    {children}
  </details>;
}

function getUrlOrigin(value: string): string | null {
  try {
    return new URL(value.trim()).origin;
  } catch {
    return null;
  }
}

interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void | Promise<void>;
}

function ShortcutOptions({ shortcut, update, report }: {
  shortcut: BindingShortcut;
  update: (next: BindingShortcut) => void;
  report: (message: string) => void;
}) {
  const scopes = [
    ["keyboard", Keyboard, t("键盘内", "Keyboard only")],
    ["global", Globe, t("全局", "Global")],
    ["app", AppWindow, t("指定应用", "Specific app")],
  ] as const;
  const modifiers = [
    [undefined, t("跟随设置", "Default")],
    ["ctrl", "Ctrl"],
    ["cmdOption", "⌘ ⌥"],
  ] as const;
  async function browse() {
    try {
      const app = await dialogOpen({
        multiple: false, directory: false,
        filters: [{ name: t("应用程序", "Application"), extensions: ["app"] }],
      });
      if (typeof app === "string") update({ ...shortcut, app });
    } catch (error) {
      report(nativeMessage(error));
    }
  }
  return <section className="binding-shortcuts">
    <div role="group" aria-label={t("快捷键范围", "Shortcut scope")}>
      {scopes.map(([scope, Icon, label]) => <Button variant="plain" key={scope}
        aria-pressed={scope === shortcut.scope} onClick={() => update({ ...shortcut, scope })}>
        <Icon size={14} aria-hidden />{label}
      </Button>)}
    </div>
    {shortcut.scope === "app" && <div>
      <span>{t("前台应用 *", "Active app *")}</span>
      <Button className="binding-foreground-app" variant="ghost" density="compact" title={shortcut.app}
        aria-label={t("选择前台应用", "Choose foreground app") + (shortcut.app ? " · " + shortcut.app : "")}
        onClick={browse}>
        <FolderOpen size={14} aria-hidden />
        <span>{shortcut.app?.split("/").pop() || t("选择应用…", "Choose app…")}</span>
      </Button>
    </div>}
    {shortcut.scope !== "keyboard" && <div>
      <span>{t("组合键", "Modifier")}</span>
      <div role="group" aria-label={t("修饰键", "Modifier keys")}>
        {modifiers.map(([modifier, label]) => <Button variant="plain" key={modifier ?? "default"}
          aria-pressed={modifier === shortcut.modifier} onClick={() => update({ ...shortcut, modifier })}>
          {label}
        </Button>)}
      </div>
    </div>}
  </section>;
}

export function BindingModal({
  keyId,
  bindingLabel,
  initialAction,
  initialShortcut,
  macCtrlShortcuts = true,
  workflows,
  capabilities,
  capabilityReferences = [],
  onClose,
  onSave,
  onClear,
}: BindingModalProps) {
  const displayLabel = bindingLabel ?? keyId;
  const title = bindingLabel ? t("绑定", "Bind") : t("绑定按键", "Bind key");
  const isMac = isMacPlatform();
  const supportsShortcut = isMac && !bindingLabel && /^[a-z0-9]$/i.test(keyId);
  const [shortcut, setShortcut] = useState<BindingShortcut>(() =>
    initialShortcut ?? { scope: initialAction ? "global" : "keyboard" });
  const useCtrl = shortcut.modifier ? shortcut.modifier === "ctrl" : macCtrlShortcuts;
  const preview = supportsShortcut && shortcut.scope !== "keyboard"
    ? (useCtrl ? "Ctrl + " : "⌘ ⌥ ") + keyId.toUpperCase() : displayLabel;
  const [activeType, setActiveType] = useState<ActionType>(initialAction?.type ?? "app");
  const [saveError, setSaveError] = useState("");
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();
  const extraTypes: ActionType[] = ["ssh", "script"];
  if (capabilities?.length) extraTypes.push("capability");
  if (workflows) extraTypes.push("workflow");
  extraTypes.push("system", "plugin");
  const [expanded, setExpanded] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const extraSelected = extraTypes.includes(activeType);

  // Keep drafts separate when switching between paths, URLs and other actions.
  const [names, setNames] = useState<Partial<Record<ActionType, string>>>(
    initialAction ? { [initialAction.type]: initialAction.name } : {},
  );
  const [targets, setTargets] = useState<Partial<Record<ActionType, string>>>(
    initialAction && "target" in initialAction ? { [initialAction.type]: initialAction.target } : {},
  );
  const name = names[activeType] ?? "";
  const target = targets[activeType] ?? "";
  const setName = (value: string) => setNames(prev => ({ ...prev, [activeType]: value }));
  const setTarget = (value: string) => setTargets(prev => ({ ...prev, [activeType]: value }));
  const [appArgsText, setAppArgsText] = useState(
    initialAction?.type === "app" ? (initialAction.args ?? []).join("\n") : "",
  );
  const initialUrlAction = initialAction?.type === "url" ? initialAction as UrlAction : null;
  const [webUsername, setWebUsername] = useState(initialUrlAction?.username ?? "");
  const [webPassword, setWebPassword] = useState("");
  const [webHasPassword, setWebHasPassword] = useState(initialUrlAction?.hasPassword ?? false);
  const [webAutofill, setWebAutofill] = useState(initialUrlAction?.autofill ?? false);
  const [webAutoSubmit, setWebAutoSubmit] = useState(initialUrlAction?.autoSubmit ?? false);
  const [webUsernameSelector, setWebUsernameSelector] = useState(initialUrlAction?.usernameSelector ?? "");
  const [webPasswordSelector, setWebPasswordSelector] = useState(initialUrlAction?.passwordSelector ?? "");
  const [folderOpenWith, setFolderOpenWith] = useState<FolderOpenWith>(
    (initialAction as FolderAction)?.openWith ?? "explorer"
  );
  const [customOpener, setCustomOpener] = useState((initialAction as FolderAction)?.customOpener ?? "");
  const [customOpenerArgs, setCustomOpenerArgs] = useState((initialAction as FolderAction)?.customOpenerArgs ?? "{path}");
  const [host, setHost]       = useState((initialAction as SshAction)?.host ?? "");
  const [user, setUser]       = useState((initialAction as SshAction)?.user ?? "");
  const [port, setPort]       = useState(String((initialAction as SshAction)?.port ?? 22));
  const [sshPassword, setSshPassword]           = useState("");
  const [sshHasPassword, setSshHasPassword]     = useState((initialAction as SshAction)?.hasPassword ?? false);
  const initialSshAction = initialAction?.type === "ssh" ? initialAction as SshAction : null;
  const initialSshTerminal = (initialAction as SshAction)?.terminal ?? "auto";
  const safeInitialSshTerminal = isMac && initialSshTerminal !== "terminal" ? "terminal" : initialSshTerminal;
  const [sshTerminal, setSshTerminal] = useState<SshTerminal>(safeInitialSshTerminal);
  const initialScriptShell = (initialAction as ScriptAction)?.shell;
  const safeInitialScriptShell = isMac ? "terminal" : (initialScriptShell ?? "powershell");
  const [shell, setShell] = useState<"powershell" | "cmd" | "bat" | "wsl" | "terminal">(safeInitialScriptShell);
  const [content, setContent] = useState((initialAction as ScriptAction)?.content ?? "");
  const initialSystemCommand = (initialAction as SystemAction)?.command ?? "calculator";
  const safeInitialSystemCommand = isMac && MAC_UNSUPPORTED_SYSTEM_COMMANDS.has(initialSystemCommand)
    ? "calculator"
    : initialSystemCommand;
  const [sysCmd, setSysCmd] = useState<SystemCommand>(safeInitialSystemCommand);
  const [builtinFeature, setBuiltinFeature] = useState<BuiltinFeature>(
    initialAction?.type === "builtin" ? initialAction.feature : "operations"
  );
  const [plugins, setPlugins] = useState<InstalledPlugin[]>([]);
  const [pluginLoadError, setPluginLoadError] = useState("");
  const pluginOptions = useMemo(() => (
    plugins
      .filter((plugin) => plugin.enabled)
      .flatMap((plugin) => plugin.manifest.actions.map((pluginAction) => ({
        plugin,
        action: pluginAction,
        key: `${plugin.id}:${pluginAction.id}`,
      })))
  ), [plugins]);
  const initialPluginAction = initialAction?.type === "plugin" ? initialAction as PluginAction : null;
  const firstPluginOptionKey = pluginOptions[0]?.key ?? "";
  const [pluginSelection, setPluginSelection] = useState(
    initialPluginAction ? `${initialPluginAction.pluginId}:${initialPluginAction.actionId}` : "",
  );
  const initialWorkflowAction = initialAction?.type === "workflow" ? initialAction as WorkflowAction : null;
  const [workflowSelection, setWorkflowSelection] = useState(initialWorkflowAction?.workflowId ?? "");
  const workflowOptions = useMemo(
    () => (workflows ?? []).filter((workflow) => !matchingOfficialTemplateId(workflow)),
    [workflows],
  );
  const initialCapabilityAction = initialAction?.type === "capability"
    ? initialAction as WorkflowCapabilityAction
    : null;
  const [capabilitySelection, setCapabilitySelection] = useState(
    initialCapabilityAction?.capabilityId ?? capabilities?.[0]?.id ?? "",
  );
  const [capabilityInputs, setCapabilityInputs] = useState<Record<string, CapabilityValue>>(
    initialCapabilityAction?.inputs ?? {},
  );
  const selectedCapability = useMemo(
    () => capabilities?.find((capability) => capability.id === capabilitySelection) ?? null,
    [capabilities, capabilitySelection],
  );

  useEffect(() => {
    listInstalledPlugins()
      .then((items) => {
        setPlugins(items);
        setPluginLoadError("");
      })
      .catch((error) => {
        setPlugins([]);
        setPluginLoadError(nativeMessage(error));
      });
  }, []);

  useEffect(() => {
    if (pluginSelection || !firstPluginOptionKey) return;
    setPluginSelection(firstPluginOptionKey);
  }, [firstPluginOptionKey, pluginSelection]);

  useEffect(() => {
    if (workflowOptions.some((workflow) => workflow.id === workflowSelection)) return;
    const firstEnabled = workflowOptions.find((workflow) => workflow.enabled);
    setWorkflowSelection(firstEnabled?.id ?? workflowOptions[0]?.id ?? "");
  }, [workflowOptions, workflowSelection]);

  useEffect(() => {
    if (selectedCapability || !capabilities?.length) return;
    setCapabilitySelection(capabilities[0].id);
  }, [capabilities, selectedCapability]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isSelectPopupTarget(event.target) || confirmRequest) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [confirmRequest, onClose]);

  useGsapContext(rootRef, () => {
    if (!rootRef.current) return;
    animateDialogEnter(rootRef.current, reducedMotion);
  }, [reducedMotion]);

  useGsapContext(listRef, () => {
    const children = listRef.current?.children;
    if (!children?.length) return;
    animateListEnter(Array.from(children), reducedMotion);
  }, [activeType, folderOpenWith, webAutofill, webHasPassword, sshHasPassword, pluginOptions.length, workflowOptions.length, reducedMotion]);

  const systemPresets = isMac
    ? SYSTEM_PRESETS.filter((preset) => !MAC_UNSUPPORTED_SYSTEM_COMMANDS.has(preset.command))
    : SYSTEM_PRESETS;

  const handleBrowseApp = async () => {
    const result = await dialogOpen({
      multiple: false,
      directory: false,
      filters: [{ name: t("程序", "App"), extensions: isMac ? ["app"] : ["exe", "cmd", "bat", "lnk"] }],
    });
    if (typeof result === "string") {
      setTarget(result);
      if (!name) setName(result.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? "");
    }
  };

  const handleBrowseFolder = async () => {
    const result = await dialogOpen({ multiple: false, directory: true });
    if (typeof result === "string") {
      setTarget(result);
      if (!name) setName(result.split(/[\\/]/).pop() ?? t("文件夹", "Folder"));
    }
  };

  const handleBrowseFile = async () => {
    const result = await dialogOpen({ multiple: false, directory: false });
    if (typeof result === "string") {
      setTarget(result);
      if (!name) setName(result.split(/[\\/]/).pop() ?? t("文件", "File"));
    }
  };

  const handleBrowseCustomOpener = async () => {
    const result = await dialogOpen({
      multiple: false,
      directory: false,
      filters: [{ name: "Program", extensions: ["exe", "cmd", "bat", "lnk"] }],
    });
    if (typeof result === "string") {
      setCustomOpener(result);
    }
  };

  const handleSave = async () => {
    setSaveError("");
    if (supportsShortcut && shortcut.scope === "app" && !/^\/(?:[^/]+\/)*[^/]+\.app$/i.test(shortcut.app ?? "")) {
      setSaveError(t("请选择快捷键生效的前台应用。", "Choose the app where this shortcut will work."));
      listRef.current?.querySelector<HTMLButtonElement>(".binding-foreground-app")?.focus();
      return;
    }
    let action: Action | null = null;
    switch (activeType) {
      case "app":
        if (!target.trim()) {
          setSaveError(t("请选择或输入程序路径。", "Select or enter an app path."));
          return;
        }
        {
          const args = appArgsText
            .split("\n")
            .map((value) => value.trim())
            .filter(Boolean);
          action = {
            type: "app",
            name: name || target.split(/[\\/]/).pop() || "App",
            target: target.trim(),
            ...(args.length ? { args } : {}),
          };
        }
        break;
      case "folder":
        if (!target.trim()) {
          setSaveError(t("请选择或输入目录路径。", "Select or enter a folder path."));
          return;
        }
        if (folderOpenWith === "custom" && !customOpener.trim()) {
          setSaveError(t("请选择自定义打开工具。", "Choose a custom app."));
          return;
        }
        action = {
          type: "folder",
          name: name || t("文件夹", "Folder"),
          target: target.trim(),
          openWith: folderOpenWith,
          ...(folderOpenWith === "custom" ? {
            customOpener: customOpener.trim(),
            customOpenerArgs: customOpenerArgs.trim() || "{path}",
          } : {}),
        };
        break;
      case "file":
        if (!target.trim()) {
          setSaveError(t("请选择或输入文件路径。", "Select or enter a file path."));
          return;
        }
        action = { type: "file", name: name || t("文件", "File"), target: target.trim() };
        break;
      case "url":
        if (!target.trim()) {
          setSaveError(t("请输入网址。", "Enter a URL."));
          return;
        }
        if (!getUrlOrigin(target)) {
          setSaveError(t("请输入包含 http:// 或 https:// 的有效网址。", "Enter a valid http:// or https:// URL."));
          return;
        }
        {
          const willHavePassword = webHasPassword || webPassword.length > 0;
          const username = webUsername.trim();
          if (webAutofill && willHavePassword && !username) {
            setSaveError(t("网页账号需要填写账号名。", "Enter an account name."));
            return;
          }
          action = {
            type: "url",
            name: name || target,
            target: target.trim(),
            ...(username ? { username } : {}),
            ...(willHavePassword ? { hasPassword: true } : {}),
            ...(webAutofill ? { autofill: true } : {}),
            ...(webAutoSubmit ? { autoSubmit: true } : {}),
            ...(webUsernameSelector.trim() ? { usernameSelector: webUsernameSelector.trim() } : {}),
            ...(webPasswordSelector.trim() ? { passwordSelector: webPasswordSelector.trim() } : {}),
          };
        }
        break;
      case "ssh":
        if (!host.trim() || !user.trim()) {
          setSaveError(t("请填写主机地址和用户名。", "Enter a host and username."));
          return;
        }
        if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) {
          setSaveError(t("端口需要是 1 到 65535 的整数。", "Port must be an integer from 1 to 65535."));
          return;
        }
        {
          const willHavePassword = sshHasPassword || sshPassword.length > 0;
          action = { type: "ssh", name: name || `${user}@${host}`, host: host.trim(), user: user.trim(), port: Number(port) || 22, terminal: sshTerminal, ...(willHavePassword ? { hasPassword: true } : {}) };
        }
        break;
      case "script":
        if (!content.trim()) {
          setSaveError(t("请输入脚本内容。", "Enter a script."));
          return;
        }
        action = { type: "script", name: name || t("脚本", "Script"), shell, content: content.trim() };
        break;
      case "system": {
        const preset = SYSTEM_PRESETS.find(p => p.command === sysCmd)!;
        const keepName = initialAction?.type === "system" && initialAction.command === sysCmd;
        action = { type: "system", name: keepName ? initialAction.name : preset.name, command: sysCmd };
        break;
      }
      case "builtin": {
        if (!isBuiltinFeature(builtinFeature)) {
          setSaveError(t("请选择新的内置工具。", "Select a new built-in tool."));
          return;
        }
        const feat = BUILTIN_FEATURES[builtinFeature];
        action = { type: "builtin", name: feat.name, feature: builtinFeature } as BuiltinAction;
        break;
      }
      case "plugin": {
        const selected = pluginOptions.find((option) => option.key === pluginSelection);
        if (!selected) {
          setSaveError(t("请先安装并启用插件。", "Install and enable a plugin first."));
          return;
        }
        const pluginName = selected.plugin.manifest.name || selected.action.title;
        action = {
          type: "plugin",
          name: name || pluginName,
          pluginId: selected.plugin.id,
          actionId: selected.action.id,
          icon: pluginIconSrc(selected.plugin.iconPath),
        } as PluginAction;
        break;
      }
      case "workflow": {
        const selected = workflowOptions.find((workflow) => workflow.id === workflowSelection);
        if (!selected) {
          setSaveError(t("请先在启动步骤中保存工作流。", "Save a workflow in Launch steps first."));
          return;
        }
        if (!selected.enabled) {
          setSaveError(t("该工作流已停用，请先启用后再绑定。", "Enable this workflow before binding."));
          return;
        }
        action = {
          type: "workflow",
          name: selected.name,
          workflowId: selected.id,
        } as WorkflowAction;
        break;
      }
      case "capability": {
        if (!selectedCapability) {
          setSaveError(t("当前系统没有可用的工作流能力。", "Workflows are unavailable on this system."));
          return;
        }
        const inputs = Object.fromEntries(
          selectedCapability.inputs
            .map((field) => [field.key, capabilityInputs[field.key] ?? field.defaultValue])
            .filter((entry): entry is [string, CapabilityValue] => entry[1] !== undefined),
        );
        const missing = selectedCapability.inputs.find((field) => (
          field.required
          && inputs[field.key] === undefined
        ));
        if (missing) {
          setSaveError(t(`请填写“${missing.title}”。`, `Enter “${missing.title}”.`));
          return;
        }
        action = {
          type: "capability",
          name: name || selectedCapability.title,
          capabilityId: selectedCapability.id,
          inputs,
        };
        break;
      }
    }
    if (action) {
      // Persist SSH password to OS credential store (never saved in YAML config)
      if (activeType === "ssh") {
        const sshAction = action as SshAction;
        const credKey = `ssh:${sshAction.user}@${sshAction.host}:${sshAction.port ?? 22}`;
        const initialCredKey = initialSshAction
          ? `ssh:${initialSshAction.user}@${initialSshAction.host}:${initialSshAction.port ?? 22}`
          : null;
        const credentialKeyChanged = Boolean(initialCredKey && initialCredKey !== credKey);

        if (credentialKeyChanged && initialSshAction?.hasPassword && sshPassword.length === 0) {
          setSaveError(t("修改 SSH 主机、用户名或端口时，请重新输入密码。", "Re-enter the password after changing the SSH host, username or port."));
          return;
        }

        if (sshPassword.length > 0) {
          try {
            await invoke("save_ssh_password", { key: credKey, password: sshPassword });
            if (credentialKeyChanged && initialCredKey && initialSshAction?.hasPassword) {
              await invoke("delete_ssh_password", { key: initialCredKey });
            }
          } catch (error) {
            console.error(error);
            setSaveError(t(`保存 SSH 密码失败：${nativeMessage(error)}`, `Failed to save SSH password: ${nativeMessage(error)}`));
            return;
          }
        }
      }
      if (activeType === "url" && webPassword.length > 0) {
        const a = action as UrlAction;
        const origin = getUrlOrigin(a.target);
        if (!origin || !a.username) {
          setSaveError(t("请输入有效的网址和账号。", "Enter a valid URL and account."));
          return;
        }
        try {
          await invoke("save_web_password", { origin, username: a.username, password: webPassword });
        } catch (error) {
          console.error(error);
          setSaveError(nativeMessage(error));
          return;
        }
      }
      if (!supportsShortcut) onSave(action);
      else onSave(action, {
        scope: shortcut.scope,
        ...(shortcut.scope === "app" && { app: shortcut.app }),
        ...(shortcut.scope !== "keyboard" && shortcut.modifier && { modifier: shortcut.modifier }),
      });
    }
  };

  function typeButton(type: ActionType) {
    return (
      <Button key={type} variant="plain" aria-pressed={activeType === type}
        onClick={() => {
          if (extraTypes.includes(type)) moreRef.current?.focus();
          setActiveType(type);
          setExpanded(false);
          setSaveError("");
        }}
      >
        <ThemedIcon kind={type} size={22} />
        {ACTION_TYPE_META[type].label}
      </Button>
    );
  }

  const nameField = (
    <Field label={t("显示名称（可选）", "Display name (optional)")}>
      <Input aria-label={t("显示名称", "Display name")} className="w-full" placeholder={t("留空自动命名", "Leave blank for automatic name")}
        value={name} onChange={e => setName(e.target.value)} />
    </Field>
  );

  return (
    <div className="binding-overlay" role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !confirmRequest) onClose();
      }}
    >
      <div ref={rootRef} className="binding-dialog motion-dialog theme-dialog-surface"
        role="dialog" aria-modal="true" aria-label={`${title} ${displayLabel}`}>
        <header>
          <h2>{title} {bindingLabel ? displayLabel : <kbd aria-live="polite">{preview}</kbd>}</h2>
          <Button variant="ghost" density="compact" aria-label={t("关闭绑定弹框", "Close binding dialog")} onClick={onClose}>
            <CloseIcon size={14} decorative />
          </Button>
        </header>
        <nav aria-label={t("绑定类型", "Binding type")} className="binding-types">
          {PRIMARY_TYPES.map(typeButton)}
          <Button ref={moreRef} variant="plain" aria-expanded={expanded}
            title={expanded ? t("收起", "Collapse") : t("更多绑定类型", "More binding types")}
            className={extraSelected && !expanded ? "is-current" : undefined}
            onClick={() => setExpanded(!expanded)}>
            {extraSelected && !expanded
              ? <ThemedIcon kind={activeType} size={22} />
              : <ChevronDown size={22} strokeWidth={1.8} aria-hidden />}
            {expanded ? t("收起", "Collapse") : extraSelected ? ACTION_TYPE_META[activeType].label : t("更多", "More")}
          </Button>
          {expanded && extraTypes.map(typeButton)}
        </nav>

        <div key={activeType} ref={listRef} className="binding-form motion-scroll-area">
          {supportsShortcut && <ShortcutOptions shortcut={shortcut} report={setSaveError}
            update={next => { setSaveError(""); setShortcut(next); }} />}
          {["ssh", "script", "plugin", "capability"].includes(activeType) && nameField}

          {/* App */}
          {(activeType === "app") && (
            <>
              <Field label={t("程序路径 *", "App path *")}>
                <div style={{ display: "flex", gap: 6 }}>
                  <Input aria-label={t("程序路径", "App path")}
                    style={{ flex: 1 }}
                    placeholder={isMac ? "/Applications/App.app" : "C:\\Program Files\\...\\app.exe"}
                    value={target}
                    onChange={e => setTarget(e.target.value)}
                  />
                  <Button onClick={handleBrowseApp}>{t("浏览", "Browse")}</Button>
                </div>
              </Field>
              {nameField}
              <OptionalFields label={t("启动参数", "Arguments")} configured={Boolean(appArgsText)}>
                <TextArea aria-label={t("启动参数（每行一个）", "Arguments (one per line)")} className="w-full"
                  style={{ minHeight: 76, fontFamily: "var(--dl-mono)" }}
                  placeholder={t("每行一个参数", "One argument per line")}
                  value={appArgsText}
                  onChange={(event) => setAppArgsText(event.target.value)}
                  spellCheck={false}
                />
              </OptionalFields>
            </>
          )}

          {/* Folder / File */}
          {(activeType === "folder" || activeType === "file") && (
            <Field label={activeType === "folder" ? t("目录路径 *", "Folder path *") : t("文件路径 *", "File path *")}>
              <div style={{ display: "flex", gap: 6 }}>
                  <Input aria-label={activeType === "folder" ? t("目录路径", "Folder path") : t("文件路径", "File path")}
                    style={{ flex: 1 }}
                    placeholder={activeType === "folder" ? (isMac ? "/Users/me/Project" : "D:\\Project") : (isMac ? "/Users/me/document.pdf" : "D:\\document.pdf")}
                    value={target}
                    onChange={e => setTarget(e.target.value)}
                  />
                <Button
                  onClick={activeType === "folder" ? handleBrowseFolder : handleBrowseFile}
                >{t("浏览", "Browse")}</Button>
              </div>
              {!bindingLabel && activeType === "file" && /\.sh$/i.test(target.trim()) && (
                <p className="binding-hint">
                  {t("按下此键会在内置终端执行脚本，请仅绑定可信文件。", "This key runs the script in the built-in terminal. Only bind files you trust.")}
                </p>
              )}
            </Field>
          )}

          {(activeType === "folder" || activeType === "file") && nameField}
          {activeType === "folder" && (
            <>
              <Field label={t("打开方式", "Open with")}>
                <Select aria-label={t("打开方式", "Open with")} className="w-full"
                  value={folderOpenWith}
                  onValueChange={value => setFolderOpenWith(value as FolderOpenWith)}
                >
                  <option value="explorer">{isMac ? "Finder" : t("文件资源管理器", "File Explorer")}</option>
                  <option value="vscode">VS Code</option>
                  <option value="cursor">Cursor</option>
                  <option value="custom">{t("其他工具", "Other app")}</option>
                </Select>
              </Field>
              {folderOpenWith === "custom" && (
                <>
                  <Field label={t("工具路径 *", "Tool path *")}>
                    <div style={{ display: "flex", gap: 6 }}>
                        <Input aria-label={t("工具路径", "Tool path")}
                          style={{ flex: 1 }}
                          placeholder={isMac ? "/Applications/App.app" : "C:\\Program Files\\...\\app.exe"}
                          value={customOpener}
                          onChange={e => setCustomOpener(e.target.value)}
                        />
                      <Button onClick={handleBrowseCustomOpener}>{t("浏览", "Browse")}</Button>
                    </div>
                  </Field>
                  <Field label={t("启动参数", "Arguments")}>
                    <Input aria-label={t("启动参数", "Arguments")} className="w-full"
                      placeholder="{path}"
                      value={customOpenerArgs}
                      onChange={e => setCustomOpenerArgs(e.target.value)}
                    />
                    <span style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", marginTop: 3, display: "block" }}>
                      {t("使用", "Use")} {"{path}"} {t("作为目录占位符；留空时默认只传目录路径。", "as the folder placeholder. Leave blank to pass only the folder path.")}
                    </span>
                  </Field>
                </>
              )}
            </>
          )}

          {/* URL */}
          {activeType === "url" && (
            <>
              <Field label={t("网址 *", "URL *")}>
                <Input aria-label={t("网址", "URL")} className="w-full"
                  placeholder="https://example.com"
                  value={target}
                  onChange={e => setTarget(e.target.value)}
                />
              </Field>
              {nameField}
              <label className="binding-autofill">
                <Input type="checkbox" checked={webAutofill} onChange={e => setWebAutofill(e.target.checked)} />
                {t("Chrome 登录页自动填入", "Chrome login autofill")}
              </label>
              {webAutofill && (
                <>
                  <p className="binding-hint">
                    {t("密码存入系统凭据库。外置 Chrome 需要安装 DevLauncher 扩展和 Native Messaging Host。", "Passwords are stored in system credentials. External Chrome requires the DevLauncher extension and Native Messaging Host.")}<ChromeHelp />
                  </p>
                  <Field label={t("账号", "Account")}>
                    <Input aria-label={t("账号", "Account")} className="w-full"
                      placeholder="name@example.com"
                      value={webUsername}
                      onChange={e => setWebUsername(e.target.value)}
                      autoComplete="username"
                    />
                  </Field>
                  <Field label={t("密码（可选）", "Password (optional)")}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <Input aria-label={t("密码（可选）", "Password (optional)")} className="w-full"
                        type="password"
                        placeholder={webHasPassword ? t("已保存，留空保持不变", "Saved. Leave blank to keep.") : t("输入密码存入系统凭据", "Save password to system credentials")}
                        value={webPassword}
                        onChange={e => setWebPassword(e.target.value)}
                        autoComplete="new-password"
                      />
                      {webHasPassword && (
                        <Button variant="danger"
                          type="button"
                          title={t("清除已保存的网页密码", "Clear saved web password")}
                          onClick={() => {
                            setConfirmRequest({
                              title: t("清除网页密码", "Clear web password"),
                              message: t("将从系统凭据库中删除这个账号保存的密码。此操作不会删除按键绑定。", "Delete the password for this account from system credentials? The key binding will remain."),
                              confirmLabel: t("清除密码", "Clear password"),
                              onConfirm: async () => {
                                const origin = getUrlOrigin(target);
                                try {
                                  if (origin && webUsername.trim()) {
                                    await invoke("delete_web_password", { origin, username: webUsername.trim() });
                                  }
                                } catch (error) {
                                  setConfirmRequest(null);
                                  setSaveError(t(`清除网页密码失败：${nativeMessage(error)}`, `Failed to clear web password: ${nativeMessage(error)}`));
                                  return;
                                }
                                setWebHasPassword(false);
                                setWebPassword("");
                                setConfirmRequest(null);
                              },
                            });
                          }}
                        >
                          {t("清除密码", "Clear password")}
                        </Button>
                      )}
                    </div>
                  </Field>
                  <OptionalFields label={t("自定义输入框选择器", "Custom field selectors")} configured={Boolean(webUsernameSelector || webPasswordSelector)}>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                      <Field label={t("账号选择器（可选）", "Account selector (optional)")}>
                        <Input aria-label={t("账号选择器（可选）", "Account selector (optional)")} className="w-full"
                          placeholder="input[name=email]"
                          value={webUsernameSelector}
                          onChange={e => setWebUsernameSelector(e.target.value)}
                        />
                      </Field>
                      <Field label={t("密码选择器（可选）", "Password selector (optional)")}>
                        <Input aria-label={t("密码选择器（可选）", "Password selector (optional)")} className="w-full"
                          placeholder="input[type=password]"
                          value={webPasswordSelector}
                          onChange={e => setWebPasswordSelector(e.target.value)}
                        />
                      </Field>
                    </div>
                  </OptionalFields>
                  <label style={{ display: "flex", gap: 8, alignItems: "center", cursor: "pointer", color: "var(--dl-muted)", fontSize: "var(--dl-font-size-sm)", marginBottom: 12 }}>
                    <Input
                      type="checkbox"
                      checked={webAutoSubmit}
                      onChange={e => setWebAutoSubmit(e.target.checked)}
                    />
                    {t("填入后自动提交（默认关闭）", "Submit after autofill (off by default)")}
                  </label>
                </>
              )}
            </>
          )}

          {/* SSH */}
          {activeType === "ssh" && (
            <>
              <div style={{ display: "flex", gap: 8 }}>
                <div style={{ flex: 1 }}>
                  <Field label={t("主机地址 *", "Host *")}>
                    <Input aria-label={t("主机地址", "Host")} className="w-full" placeholder="192.168.1.100" value={host} onChange={e => setHost(e.target.value)} />
                  </Field>
                </div>
                <div style={{ width: 72 }}>
                  <Field label={t("端口", "Port")}>
                    <Input aria-label={t("端口", "Port")} className="w-full" placeholder="22" value={port} onChange={e => setPort(e.target.value)} />
                  </Field>
                </div>
              </div>
              <Field label={t("用户名 *", "Username *")}>
                <Input aria-label={t("用户名", "Username")} className="w-full" placeholder="root" value={user} onChange={e => setUser(e.target.value)} />
              </Field>
              <Field label={t("密码（可选）", "Password (optional)")}>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <Input aria-label={t("密码（可选）", "Password (optional)")} className="w-full"
                    type="password"
                    placeholder={sshHasPassword ? t("••••••••（已保存，留空保持不变）", "•••••••• (Saved. Leave blank to keep.)") : t("输入密码存入系统凭据", "Save password to system credentials")}
                    value={sshPassword}
                    onChange={e => setSshPassword(e.target.value)}
                    autoComplete="new-password"
                  />
                  {sshHasPassword && (
                    <Button variant="danger"
                      type="button"
                      title={t("清除已保存的密码", "Clear saved password")}
                      onClick={() => {
                        setConfirmRequest({
                          title: t("清除 SSH 密码", "Clear SSH password"),
                          message: t("将从系统凭据库中删除这个连接保存的密码。此操作不会删除按键绑定。", "Delete the password for this connection from system credentials? The key binding will remain."),
                          confirmLabel: t("清除密码", "Clear password"),
                          onConfirm: async () => {
                            const credKey = `ssh:${user.trim()}@${host.trim()}:${Number(port) || 22}`;
                            try {
                              await invoke("delete_ssh_password", { key: credKey });
                            } catch (error) {
                              setConfirmRequest(null);
                              setSaveError(t(`清除 SSH 密码失败：${nativeMessage(error)}`, `Failed to clear SSH password: ${nativeMessage(error)}`));
                              return;
                            }
                            setSshHasPassword(false);
                            setSshPassword("");
                            setConfirmRequest(null);
                          },
                        });
                      }}
                    >
                      {t("清除密码", "Clear password")}
                    </Button>
                  )}
                </div>
                <span style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", marginTop: 3, display: "block" }}>
                  {t("密码存储于系统凭据管理器，不写入配置文件", "Passwords are kept in system credentials, outside configuration files.")}
                </span>
              </Field>
              <Field label={t("终端", "Terminal")}>
                <Select aria-label={t("终端", "Terminal")} className="w-full"
                  value={sshTerminal}
                  onValueChange={value => setSshTerminal(value as SshTerminal)}
                >
                  {!isMac && <option value="auto">{t("自动（优先 Windows Terminal）", "Auto (prefer Windows Terminal)")}</option>}
                  {!isMac && <option value="wt">Windows Terminal (wt.exe)</option>}
                  {!isMac && <option value="cmd">CMD</option>}
                  {!isMac && <option value="powershell">PowerShell</option>}
                  {!isMac && <option value="gitbash">{t("Git Bash（支持 expect 自动密码）", "Git Bash (expect password support)")}</option>}
                  <option value="terminal">{t("内置终端", "Built-in terminal")}</option>
                </Select>
                {!isMac && sshTerminal === "gitbash" && (
                  <span style={{ fontSize: "var(--dl-caption)", color: "var(--dl-warning)", marginTop: 3, display: "block" }}>
                    {t("需安装 Git for Windows，路径 C:\\Program Files\\Git\\bin\\bash.exe", "Requires Git for Windows at C:\\Program Files\\Git\\bin\\bash.exe")}
                  </span>
                )}
              </Field>
            </>
          )}

          {/* Script */}
          {activeType === "script" && (
            <>
              <Field label="Shell">
                <Select aria-label="Shell" className="w-full"
                  value={shell}
                  onValueChange={value => setShell(value as typeof shell)}
                >
                  {!isMac && <option value="powershell">PowerShell</option>}
                  {!isMac && <option value="cmd">CMD</option>}
                  {!isMac && <option value="bat">{t("Bat 文件", "Batch file")}</option>}
                  {!isMac && <option value="wsl">WSL (Ubuntu)</option>}
                  <option value="terminal">{t("内置终端", "Built-in terminal")}</option>
                </Select>
              </Field>
              <Field label={t("脚本内容 *", "Script *")}>
                <TextArea aria-label={t("脚本内容", "Script contents")} className="w-full"
                  style={{ minHeight: 72, fontFamily: "var(--dl-mono)" }}
                  placeholder={
                    shell === "powershell" ? "Get-Process | Out-GridView" :
                    shell === "wsl" ? t("内联命令: ls -la && echo hello\n.sh 脚本: /home/user/test.sh", "Command: ls -la && echo hello\n.sh file: /home/user/test.sh") :
                    "echo hello"
                  }
                  value={content}
                  onChange={e => setContent(e.target.value)}
                />
              </Field>
            </>
          )}

          {/* System */}
          {activeType === "system" && (
            <div className="binding-presets">
              {systemPresets.map(({ command, name }) => (
                <Button variant="plain" key={command} aria-pressed={sysCmd === command}
                  onClick={() => setSysCmd(command)}>
                  <SystemCommandIcon command={command} size={21} />
                  {name}
                </Button>
              ))}
            </div>
          )}

          {/* Builtin */}
          {activeType === "builtin" && (
            <BuiltinPicker value={builtinFeature} onChange={setBuiltinFeature} />
          )}

          {/* Plugin */}
          {activeType === "plugin" && (
            <div style={{ display: "grid", gap: 8 }}>
              {pluginLoadError && (
                <div style={{ fontSize: "var(--dl-font-size-sm)", color: "var(--dl-danger)", lineHeight: 1.5 }}>
                  {pluginLoadError}
                </div>
              )}
              {pluginOptions.length === 0 ? (
                <div style={{
                  padding: 12,
                  borderRadius: 9,
                  border: "1px solid var(--dl-border)",
                  background: "var(--dl-panel)",
                  color: "var(--dl-muted)",
                  fontSize: "var(--dl-font-size-sm)",
                  lineHeight: 1.6,
                }}>
                  {t("暂无可绑定插件。请先在设置的“插件中心”安装并启用插件。", "Install and enable a plugin in Settings → Plugin center to bind it.")}
                </div>
              ) : pluginOptions.map(({ plugin, action: pluginAction, key }) => (
                <Button variant="plain" className="binding-choice" aria-pressed={pluginSelection === key}
                  key={key}
                  onClick={() => {
                    setPluginSelection(key);
                    if (!name) setName(plugin.manifest.name || pluginAction.title);
                  }}
                  type="button"
                  style={{
                    padding: "12px 10px",
                    borderRadius: 10,
                    cursor: "pointer",
                    textAlign: "left",
                    display: "grid",
                    gap: 5,
                  }}
                >
                  <span style={{ fontSize: "var(--dl-font-size-sm)", fontWeight: 800 }}>{pluginAction.title}</span>
                  <span style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", lineHeight: 1.4 }}>
                    {plugin.manifest.name} / {plugin.id} / {plugin.version}
                  </span>
                </Button>
              ))}
            </div>
          )}

          {activeType === "workflow" && (
            <div style={{ display: "grid", gap: 8 }}>
              {workflowOptions.length === 0 ? (
                <div style={{
                  padding: 14,
                  borderRadius: 9,
                  border: "1px solid var(--dl-border)",
                  background: "var(--dl-panel)",
                  color: "var(--dl-muted)",
                  fontSize: "var(--dl-font-size-sm)",
                  lineHeight: 1.7,
                }}>
                  {t("暂无已保存工作流。", "No saved workflows.")}
                  <Button variant="ghost" density="compact" type="button" onClick={() => void invoke("show_operations_window", { section: "workflows" }).catch(error => setSaveError(nativeMessage(error)))}>{t("打开启动步骤", "Open launch steps")}</Button>
                </div>
              ) : workflowOptions.map((workflow) => {
                const selected = workflowSelection === workflow.id;
                return (
                  <Button variant="plain" className="binding-choice" aria-pressed={selected}
                    key={workflow.id}
                    type="button"
                    disabled={!workflow.enabled}
                    onClick={() => setWorkflowSelection(workflow.id)}
                    style={{
                      minHeight: 52,
                      padding: "10px 11px",
                      borderRadius: 9,
                      cursor: workflow.enabled ? "pointer" : "not-allowed",
                      textAlign: "left",
                      display: "grid",
                      gridTemplateColumns: "34px minmax(0, 1fr)",
                      alignItems: "center",
                      gap: 10,
                      opacity: workflow.enabled ? 1 : 0.48,
                    }}
                  >
                    <span style={{
                      width: 32,
                      height: 32,
                      display: "grid",
                      placeItems: "center",
                      borderRadius: 8,
                      border: "1px solid var(--dl-border)",
                      background: "var(--dl-highlight)",
                    }}>
                      <ThemedIcon kind="workflow" size={18} />
                    </span>
                    <span style={{ minWidth: 0 }}>
                      <strong style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "var(--dl-font-size-sm)" }}>
                        {workflow.name}
                      </strong>
                      {!workflow.enabled && (
                        <span style={{ display: "block", marginTop: 4, color: "var(--dl-muted)", fontSize: "var(--dl-caption)" }}>
                          {t("已停用", "Disabled")}
                        </span>
                      )}
                    </span>
                  </Button>
                );
              })}
            </div>
          )}

          {activeType === "capability" && (
            <div style={{ display: "grid", gap: 10 }}>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
                {(capabilities ?? []).map((capability) => {
                  const selected = capability.id === capabilitySelection;
                  return (
                    <Button variant="plain" className="binding-choice" aria-pressed={selected}
                      key={capability.id}
                      type="button"
                      onClick={() => {
                        setCapabilitySelection(capability.id);
                        setName(capability.title);
                        setCapabilityInputs(Object.fromEntries(
                          capability.inputs
                            .filter((field) => field.defaultValue !== undefined)
                            .map((field) => [field.key, field.defaultValue as CapabilityValue]),
                        ));
                      }}
                      style={{
                        padding: "10px 11px",
                        borderRadius: 8,
                        cursor: "pointer",
                        textAlign: "left",
                      }}
                    >
                      <strong style={{ display: "block", fontSize: "var(--dl-font-size-sm)" }}>{capability.title}</strong>
                      <span style={{ display: "block", marginTop: 4, fontSize: "var(--dl-caption)", lineHeight: 1.45, color: "var(--dl-muted)" }}>
                        {capability.description}
                      </span>
                    </Button>
                  );
                })}
              </div>

              {selectedCapability?.inputs.map((field) => {
                const value = capabilityInputs[field.key] ?? field.defaultValue
                  ?? (field.fieldType === "boolean" ? false : field.fieldType === "number" ? 0 : field.fieldType === "string_array" ? [] : "");
                const setValue = (next: CapabilityValue) => {
                  setCapabilityInputs((current) => ({ ...current, [field.key]: next }));
                };
                return (
                  <Field key={field.key} label={`${field.title}${field.required ? " *" : ""}`}>
                    {field.fieldType === "boolean" ? (
                      <label style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--dl-text)", fontSize: "var(--dl-font-size-sm)" }}>
                        <Input aria-label={field.title} type="checkbox" checked={Boolean(value)} onChange={(event) => setValue(event.target.checked)} />
                        {t("启用", "Enable")}
                      </label>
                    ) : field.fieldType === "number" ? (
                      <Input aria-label={field.title} className="w-full"
                        type="number"
                        value={Number(value)}
                        onChange={(event) => setValue(Number(event.target.value))}
                      />
                    ) : (
                      <>
                        <TextArea aria-label={field.title} className="w-full"
                          style={{ minHeight: 62 }}
                          value={Array.isArray(value) ? value.join("\n") : String(value)}
                          onChange={(event) => setValue(
                            field.fieldType === "string_array"
                              ? event.target.value.split("\n").filter(Boolean)
                              : event.target.value,
                          )}
                          placeholder={field.description}
                        />
                        {field.fieldType === "string" && capabilityReferences.length > 0 && (
                          <Select className="w-full"
                            aria-label={t(`${field.title}引用`, `${field.title} reference`)}
                            style={{ marginTop: 6 }}
                            value=""
                            onValueChange={value => {
                              if (value) setValue(value);
                            }}
                          >
                            <option value="">{t("插入前面步骤的输出...", "Insert output from a previous step…")}</option>
                            {capabilityReferences.map((reference) => (
                              <option key={reference.value} value={reference.value}>
                                {reference.label}
                              </option>
                            ))}
                          </Select>
                        )}
                      </>
                    )}
                    {field.description && (
                      <span style={{ display: "block", marginTop: 4, color: "var(--dl-muted)", fontSize: "var(--dl-caption)" }}>
                        {field.description}
                      </span>
                    )}
                  </Field>
                );
              })}
            </div>
          )}
        </div>

        {saveError && <div role="alert" className="binding-error">{saveError}</div>}
        <footer>
          <div>
            {onClear && initialAction && (
              <Button variant="danger"
                onClick={() => {
                  setConfirmRequest({
                    title: t("清除按键绑定", "Clear key binding"),
                    message: t(`将移除 ${displayLabel} 的绑定，并删除关联的已保存密码。`, `Remove the binding for ${displayLabel} and delete its saved password?`),
                    confirmLabel: t("清除绑定", "Clear binding"),
                    onConfirm: async () => {
                      if (initialAction.type === "ssh" && (initialAction as SshAction).hasPassword) {
                        const a = initialAction as SshAction;
                        try {
                          await invoke("delete_ssh_password", {
                            key: `ssh:${a.user}@${a.host}:${a.port ?? 22}`,
                          });
                        } catch (error) {
                          setConfirmRequest(null);
                          setSaveError(t(`删除 SSH 密码失败：${nativeMessage(error)}`, `Failed to delete SSH password: ${nativeMessage(error)}`));
                          return;
                        }
                      }
                      if (initialAction.type === "url" && (initialAction as UrlAction).hasPassword) {
                        const a = initialAction as UrlAction;
                        const origin = getUrlOrigin(a.target);
                        if (origin && a.username) {
                          try {
                            await invoke("delete_web_password", {
                              origin,
                              username: a.username,
                            });
                          } catch (error) {
                            setConfirmRequest(null);
                            setSaveError(t(`删除网页密码失败：${nativeMessage(error)}`, `Failed to delete web password: ${nativeMessage(error)}`));
                            return;
                          }
                        }
                      }
                      setConfirmRequest(null);
                      onClear();
                    },
                  });
                }}
              >
                {t("清除绑定", "Clear binding")}
              </Button>
            )}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <Button
              onClick={onClose}
              style={{ minWidth: 70 }}
            >
              {t("取消", "Cancel")}
            </Button>
            <Button variant="primary"
              onClick={handleSave}
              style={{ minWidth: 86 }}
            >
              {t("保存", "Save")}
            </Button>
          </div>
        </footer>
      </div>
      {confirmRequest && (
        <ConfirmDialog
          title={confirmRequest.title}
          message={confirmRequest.message}
          confirmLabel={confirmRequest.confirmLabel}
          onConfirm={confirmRequest.onConfirm}
          onCancel={() => setConfirmRequest(null)}
        />
      )}
    </div>
  );
}
