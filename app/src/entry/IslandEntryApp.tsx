import { t as tr } from "../i18n";
import { Button } from "@/components/ui/controls";
import { useEffect, useState } from "react";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { FolderOpen } from "lucide-react";
import { KeyboardIcon } from "@/icons";
import { builtinToggleCommand } from "@/launcher/actionExecutor";
import { hub } from "@/builtins/filehub/api";
import { createFileTransfers, FileTransferPanel, type FilePanel } from "./IslandEntryApp.files";
import { IslandActivity, type ProjectTarget } from "./IslandEntryApp.activity";
import { RecordingControl, useIslandRecording } from "./IslandEntryApp.recording";
import "./island.css";

export const islandShortcuts = [
  { label: tr("搜索", "Search"), kind: "search", command: "show_search_window" },
  { label: tr("剪贴板", "Clipboard"), kind: "clipboard", command: builtinToggleCommand("clipboard") },
  { label: tr("截图", "Screenshot"), kind: "screenshot", command: "show_screenshot_window" },
  { label: tr("录屏", "Recording"), kind: "screenrecord", command: builtinToggleCommand("screenrecord") },
  { label: tr("令牌", "Tokens"), kind: "totp", command: builtinToggleCommand("totp") },
  { label: tr("命令速查", "Commands"), kind: "quickmemory", command: "show_quickmemory_window" },
  { label: tr("工作台", "Workspace"), kind: "operations", command: builtinToggleCommand("operations") },
] as const;

export function createIslandControls(
  setExpanded: (expanded: boolean) => void,
  setError: (message: string) => void,
) {
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let errorTimer: ReturnType<typeof setTimeout> | undefined;
  let desired = false;
  let actual = false;
  let nativeHover = false;
  let hovered = false;
  let pinned = false;
  let pending = Promise.resolve();
  let disposed = false;

  function fail(message: string, error: unknown) {
    if (disposed) return;
    console.error(message, error);
    clearTimeout(errorTimer);
    setError(message);
    errorTimer = setTimeout(() => setError(""), 2200);
  }

  // Serialize native window changes. A click or a quick exit can overtake a pending expansion.
  function resize(expanded: boolean) {
    clearTimeout(hoverTimer);
    if (disposed || (pinned && !expanded) || desired === expanded) return pending;
    desired = expanded;
    pending = pending.then(async () => {
      if (disposed || desired !== expanded || actual === expanded) return;
      try {
        await invoke("set_island_expanded", { expanded });
        actual = expanded;
        if (!disposed) setExpanded(expanded);
      } catch (error) {
        desired = actual;
        fail(expanded ? tr("展开失败", "Could not expand") : tr("收起失败", "Could not collapse"), error);
      }
    });
    return pending;
  }

  return {
    hover(inside: boolean, source: "web" | "native" = "web") {
      if (disposed || (nativeHover && source === "web")) return;
      // Moving from the button to the notch fires a DOM leave inside the native hot zone.
      if (source === "native") nativeHover = true;
      if (hovered === inside) return;
      hovered = inside;
      clearTimeout(hoverTimer);
      if (pinned) return;
      if (inside !== desired) {
        hoverTimer = setTimeout(() => void resize(inside), inside ? 180 : 160);
      }
    },
    pin(active: boolean) {
      pinned = active;
      return resize(active || hovered);
    },
    resize,
    async activate(shortcut?: typeof islandShortcuts[number] | ProjectTarget) {
      clearTimeout(errorTimer);
      setError("");
      // Removing the shortcut row under the pointer can skip the DOM mouseleave event.
      if (shortcut && !nativeHover) hovered = false;
      const collapsed = resize(false);
      try {
        if (!shortcut) {
          await invoke("control_main_window", { action: "show" });
        } else if (!("command" in shortcut)) {
          await invoke("show_operations_window", shortcut);
        } else {
          if (shortcut.command === "show_screenshot_window" || shortcut.command === "toggle_screenrecord_window") {
            await collapsed;
          }
          if (!disposed) await invoke(shortcut.command);
        }
      } catch (error) {
        const label = shortcut ? "command" in shortcut ? shortcut.label : tr("项目", "Projects") : tr("键盘", "Keyboard");
        fail(tr(`${label}打开失败`, `Could not open ${label}`), error);
      }
    },
    dispose() {
      disposed = true;
      clearTimeout(hoverTimer);
      clearTimeout(errorTimer);
    },
  };
}

export default function IslandEntryApp() {
  const recording = useIslandRecording();
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState("");
  const [controls] = useState(() => createIslandControls(setExpanded, setError));
  const [panel, setPanel] = useState<FilePanel | null>(null);
  const [transfers] = useState(() => createFileTransfers(setPanel, controls.pin));

  function openHub(view = "") {
    transfers.dismiss();
    void controls.resize(false);
    void hub.show(view).catch(transfers.failure);
  }

  useEffect(() => {
    let listener: Promise<() => void> | undefined;
    if (isTauri()) {
      const onHover = new Channel<boolean>();
      onHover.onmessage = inside => controls.hover(inside, "native");
      void invoke("watch_island_hover", { onHover }).catch(error => {
        console.warn(tr("灵动岛使用网页悬停检测", "Island uses web hover detection"), error);
      });
      listener = Promise.resolve().then(() => getCurrentWebview().onDragDropEvent(({ payload }) => {
        void transfers.handle(payload, window.innerWidth);
      }));
      void listener.catch(transfers.failure);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        transfers.dismiss();
        void controls.resize(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      void listener?.then(unlisten => unlisten(), () => {});
      transfers.dispose();
      controls.dispose();
    };
  }, [controls, transfers]);

  return (
    <nav
      className="launcher-island"
      aria-label={tr("灵动岛", "Island")}
      data-expanded={expanded}
      onMouseEnter={() => controls.hover(true)}
      onMouseMove={() => controls.hover(true)}
      onMouseLeave={() => controls.hover(false)}
      onMouseDown={(event) => event.preventDefault()}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) void controls.resize(false);
      }}
    >
      {expanded && panel ? (
        <FileTransferPanel panel={panel} transfers={transfers} open={openHub} />
      ) : (
        <>
          <Button variant="plain"
            type="button"
            className="launcher-island-keyboard"
            aria-label={tr("打开虚拟键盘", "Open keyboard")}
            aria-keyshortcuts="Alt+J"
            aria-expanded={expanded}
            onFocus={(event) => {
              if (event.currentTarget.matches(":focus-visible")) void controls.resize(true);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") void controls.resize(true);
            }}
            onClick={() => void controls.activate()}
          >
            {error ? <span role="alert">{error}</span> : (
              <>
                {!expanded && recording.sample && <span className="island-recording-dot" role="status"
                  aria-label={recording.sample.phase === "stopping" ? tr("正在保存录屏", "Saving recording") : tr("正在录屏", "Recording")} />}
                <ThemedIcon kind="keyboard" size={19} classic={<KeyboardIcon size={20} color="currentColor" />} />
                {expanded && <span>{tr("虚拟键盘", "Keyboard")}</span>}
              </>
            )}
          </Button>
          {expanded && !error && <RecordingControl {...recording} />}
          {expanded && !error && <IslandActivity open={target => void controls.activate(target)} />}
          {expanded && <Button variant="plain"
            className="island-open-hub"
            type="button"
            title={tr("打开文件库，或将文件拖入灵动岛", "Open library or drop files on the island")}
            onClick={() => openHub()}
          ><ThemedIcon kind="filehub" size={16} classic={<FolderOpen size={14} />} />{tr("文件库", "Library")}</Button>}
          {expanded && (
            <div className="launcher-island-actions">
              {islandShortcuts.map(shortcut => (
                <Button variant="plain"
                  key={shortcut.command}
                  type="button"
                  onClick={() => void controls.activate(shortcut)}
                >
                  <ThemedIcon kind={shortcut.kind} size={23} />
                  {shortcut.label}
                </Button>
              ))}
            </div>
          )}
        </>
      )}
    </nav>
  );
}
