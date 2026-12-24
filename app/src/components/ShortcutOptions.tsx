import { AppWindow, FolderOpen, Globe, Keyboard } from "lucide-react";
import { open as dialogOpen } from "@tauri-apps/plugin-dialog";
import type { BindingShortcut } from "@/types/actions";
import { Button } from "@/components/ui/controls";
import { t } from "@/i18n";
import { nativeMessage } from "@/nativeMessage";
import { isMacPlatform } from "@/platform/shortcuts";
import "./shortcutOptions.css";

export function shortcutLabel(keyId: string, shortcut: BindingShortcut, macCtrlShortcuts: boolean) {
  const key = keyId.toUpperCase();
  if (!isMacPlatform()) return shortcut.scope === "global" ? "Alt + " + key : key;
  const ctrl = shortcut.modifier ? shortcut.modifier === "ctrl" : macCtrlShortcuts;
  return shortcut.scope === "keyboard" ? key : (ctrl ? "Ctrl + " : "⌘ ⌥ ") + key;
}

export function shortcutForSave(shortcut: BindingShortcut): BindingShortcut {
  // Only macOS edits the foreground application and modifier.
  if (!isMacPlatform()) return shortcut;
  return {
    scope: shortcut.scope,
    ...(shortcut.scope === "app" && { app: shortcut.app }),
    ...(shortcut.scope !== "keyboard" && shortcut.modifier && { modifier: shortcut.modifier }),
  };
}

export function ShortcutOptions({ shortcut, update, report }: {
  shortcut: BindingShortcut;
  update: (next: BindingShortcut) => void;
  report: (message: string) => void;
}) {
  const isMac = isMacPlatform();
  if (!isMac && shortcut.scope === "app") {
    return <section className="binding-shortcuts">
      {t("本机仅在键盘内执行，指定应用的快捷键可在 Mac 上修改。", "Keyboard only on this device. Edit the app-specific shortcut on your Mac.")}
    </section>;
  }
  const scopes = [
    ["keyboard", Keyboard, t("键盘内", "Keyboard only")],
    ["global", Globe, isMac ? t("全局", "Global") : t("全局 · Alt + 按键", "Global · Alt + key")],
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
      {scopes.filter(([scope]) => isMac || scope !== "app").map(([scope, Icon, label]) => <Button variant="plain" key={scope}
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
    {isMac && shortcut.scope !== "keyboard" && <div>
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
