import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { CodexRemoteSettings } from "@/components/CodexRemoteSettings";
import { MacWindowControls } from "@/components/MacWindowControls";
import { isSelectPopupTarget } from "@/components/ui/controls";
import { t } from "@/i18n";
import "../codexremote/window.css";

export function RemoteOfficeApp() {
  useEffect(() => {
    const close = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.repeat || isSelectPopupTarget(e.target)
        || document.querySelector("dialog[open]")) return;
      if (e.key === "Escape" || (e.metaKey && e.key.toLowerCase() === "w")) {
        e.preventDefault();
        void getCurrentWindow().close();
      }
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, []);

  return (
    <main className="codex-remote-window" aria-label={t("远程办公", "Remote Office")}>
      <CodexRemoteSettings windowControls={
        <MacWindowControls
          onClose={() => getCurrentWindow().close()}
          onMinimize={() => getCurrentWindow().minimize()}
          closeTitle={t("关闭远程办公", "Close Remote Office")}
          minimizeTitle={t("最小化远程办公", "Minimize Remote Office")}
        />
      } />
    </main>
  );
}
