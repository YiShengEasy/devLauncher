import { ControlsPreview } from "./ControlsPreview";
import { useLayoutEffect } from "react";
import { BindingModal } from "@/components/BindingModal";
import { KeyboardPanel } from "@/components/KeyboardPanel";
import { KeyboardHeader } from "@/components/KeyboardHeader";
import { SettingsPanel } from "@/components/SettingsPanel";
import { Button } from "@/components/ui/controls";
import { BUILTIN_FEATURES, DEFAULT_THEME, type KeyboardConfig } from "@/types/actions";
import { useKeyboardStore } from "@/store/useKeyboardStore";

const PREVIEW_CONFIG: KeyboardConfig = {
  theme: DEFAULT_THEME,
  pages: [
    {
      name: "开发",
      keys: {
        "1": { action: { type: "builtin", name: "截图", feature: "screenshot" } },
        "2": { action: { type: "builtin", name: "剪贴板", feature: "clipboard" } },
        "3": { action: { type: "builtin", name: BUILTIN_FEATURES.quickmemory.name, feature: "quickmemory" } },
        Q: { action: { type: "app", name: "Visual Studio Code", target: "/Applications/Visual Studio Code.app" } },
        W: { action: { type: "folder", name: "项目", target: "/Users/demo/Projects", openWith: "vscode" } },
        E: { action: { type: "url", name: "GitHub", target: "https://github.com" } },
        R: { action: { type: "ssh", name: "生产服务器", host: "server.example.com", user: "dev", port: 22 } },
        A: { action: { type: "script", name: "运行测试", shell: "terminal", content: "npm test" } },
        S: { action: { type: "system", name: "锁屏", command: "lock" } },
      },
    },
    { name: "常用", keys: {} },
  ],
};

function LauncherShell() {
  const keys = PREVIEW_CONFIG.pages[0].keys;

  return (
    <div
      className="glass entry-mode-shell keyboard-shell"
      style={{
        borderRadius: 16,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        background: "rgba(16, 22, 34, 0.95)",
        border: "1px solid rgba(119,119,140,0.47)",
        position: "relative",
      }}
    >
      <KeyboardHeader onClose={() => {}} onMinimize={() => {}} showPin={false} />
      <nav className="keyboard-pages">
        {PREVIEW_CONFIG.pages.map((page, index) => (
          <div className="keyboard-page" key={page.name}>
            <Button variant="plain" aria-pressed={index === 0}>{page.name}</Button>
          </div>
        ))}
      </nav>
      <div className="keyboard-content">
        <KeyboardPanel keys={keys} onSaveError={console.error} />
      </div>
    </div>
  );
}

export function UiAuditPreviewApp() {
  const state = new URLSearchParams(window.location.search).get("state") ?? "main";

  useLayoutEffect(() => {
    useKeyboardStore.getState().setConfig(PREVIEW_CONFIG);
  }, []);

  if (state === "controls") return <ControlsPreview />;

  return (
    <div
      style={{
        width: "100vw",
        height: "100vh",
        display: "grid",
        placeItems: "center",
        overflow: "hidden",
        background: "#111827",
      }}
    >
      <LauncherShell />
      {state === "settings" && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 1000,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "rgba(3,7,18,0.38)",
          }}
        >
          <div
            style={{
              width: 760,
              maxWidth: "92vw",
              height: "min(640px, 90vh)",
              borderRadius: 14,
              background: "rgba(16,22,34,0.98)",
              border: "1px solid rgba(119,119,140,0.47)",
              overflow: "hidden",
            }}
          >
            <SettingsPanel onClose={() => {}} showWindowPin={false} />
          </div>
        </div>
      )}
      {state === "binding" && (
        <BindingModal
          keyId="Q"
          initialAction={PREVIEW_CONFIG.pages[0].keys.Q?.action}
          onClose={() => {}}
          onSave={() => {}}
          onClear={() => {}}
        />
      )}
    </div>
  );
}
