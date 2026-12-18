import { t as trUi } from "../../i18n";
import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { CodexRemoteSettings } from "@/components/CodexRemoteSettings";
import "./window.css";

export default function CodexRemoteApp() {
  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (event.key !== "Escape" && !(event.metaKey && event.key.toLowerCase() === "w")) return;
      event.preventDefault();
      void getCurrentWindow().close();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, []);

  return (
    <main className="codex-remote-window" aria-label={trUi("Codex 远程访问", "Codex Remote")}>
      <CodexRemoteSettings standalone />
    </main>
  );
}
