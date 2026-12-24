import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { Button } from "@/components/ui/controls";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getPluginEntryContent } from "./api";
import { installPluginCapabilityBridge } from "./capabilities";

function withBaseUrl(html: string, baseUrl: string) {
  const base = `<base href="${convertFileSrc(baseUrl)}/">`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>${base}`);
  }
  return `${base}${html}`;
}

export function PluginHostApp() {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const pluginId = params.get("pluginId") ?? "";
  const actionId = params.get("actionId") ?? "";
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [entryHtml, setEntryHtml] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!pluginId || !actionId) {
      setError(tr("缺少插件参数。", "Missing plugin parameters."));
      return;
    }

    getPluginEntryContent(pluginId, actionId, params.get("prefill") || undefined)
      .then((content) => {
        setEntryHtml(withBaseUrl(content.html, content.baseUrl));
        setError("");
      })
      .catch((err) => {
        setError(nativeMessage(err));
        setEntryHtml("");
      });
  }, [pluginId, actionId, params]);

  useLayoutEffect(() => {
    return installPluginCapabilityBridge(pluginId, iframeRef.current);
  }, [pluginId, entryHtml]);

  if (error) {
    return (
      <div className="theme-window-surface" style={{
        minHeight: "100vh",
        display: "grid",
        placeItems: "center",
        background: "var(--theme-bg, rgba(16,22,34,0.96))",
        color: "var(--dl-text)",
        fontFamily: "var(--dl-font)",
      }}>
        <div style={{ maxWidth: 520, padding: 24 }}>
          <div style={{ fontSize: 18, fontWeight: 800, marginBottom: 8 }}>{tr("插件无法打开", "Cannot open plugin")}</div>
          <div style={{ fontSize: 13, color: "var(--dl-muted)" }}>{error}</div>
        </div>
      </div>
    );
  }

  const closeWindow = () => {
    getCurrentWindow().close().catch(console.error);
  };

  return (
    <div className="theme-window-surface" style={{
      minHeight: "100vh",
      display: "grid",
      gridTemplateRows: "44px minmax(0, 1fr)",
      background: "var(--theme-bg, rgba(16,22,34,0.96))",
      color: "var(--dl-text)",
      fontFamily: "var(--dl-font)",
    }}>
      <header
        data-tauri-drag-region
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          padding: "0 12px 0 16px",
          borderBottom: "1px solid var(--dl-border)",
          background: "var(--theme-bg-solid)",
          userSelect: "none",
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div style={{
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            fontSize: 13,
            fontWeight: 800,
          }}>
            {pluginId || "DevLauncher Plugin"}
          </div>
        </div>
        <Button variant="plain"
          type="button"
          aria-label={tr("关闭插件窗口", "Close plugin")}
          onClick={closeWindow}
          style={{
            width: 28,
            height: 28,
            border: "1px solid var(--dl-border)",
            borderRadius: 8,
            display: "grid",
            placeItems: "center",
            background: "var(--dl-control-bg)",
            color: "var(--dl-text)",
            cursor: "pointer",
            fontSize: 18,
            lineHeight: 1,
          }}
        >
          ×
        </Button>
      </header>
      {entryHtml ? (
        <iframe
          ref={iframeRef}
          title={pluginId}
          srcDoc={entryHtml}
          sandbox="allow-scripts allow-forms allow-modals allow-popups"
          style={{ width: "100%", height: "100%", border: 0, display: "block", background: "#fff" }}
        />
      ) : (
        <div style={{ minHeight: 0, background: "var(--dl-panel)" }} />
      )}
    </div>
  );
}
