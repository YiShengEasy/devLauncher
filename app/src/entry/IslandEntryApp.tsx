import { t as tr } from "../i18n";
import { Button } from "@/components/ui/controls";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { ChevronUp, Pin } from "lucide-react";
import { isWindowsPlatform } from "@/platform/shortcuts";
import { KeyboardIcon } from "@/icons";
import { isBuiltinFeature } from "@/builtins/catalog";
import { useIslandPreferences, islandEditKey, shortcutLabel, type IslandShortcut } from "./islandPreferences";
import { builtinToggleCommand, executeAction } from "@/launcher/actionExecutor";
import { hub } from "@/builtins/filehub/api";
import { createFileTransfers, FileTransferPanel, type FilePanel } from "./IslandEntryApp.files";
import { IslandActivity, type ProjectTarget } from "./IslandEntryApp.activity";
import { DeviceButton, RemoteControl, RemoteSignal, useIslandRemote } from "./IslandEntryApp.remote";
import { RecordingControl, useIslandRecording } from "./IslandEntryApp.recording";
import { useCodexTasks, CodexSignal, CodexRows } from "./IslandCodex";
import { IslandDock } from "./IslandDock";
import { IslandPreview } from "./island/IslandPreview";
import { canPinPreview, previewAvailable, previewHeight, type IslandView } from "./island/previewRegistry";
import "./island.css";

const previewActions = {
  codexremote: { command: "show_codexremote_window", label: tr("设备管理", "Devices") },
  totp: { command: "show_totp_window", label: tr("管理令牌", "Manage tokens") },
} as const;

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
  element?: () => HTMLElement | null,
) {
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let errorTimer: ReturnType<typeof setTimeout> | undefined;
  let desired = 0;
  let dockHeight = 116;
  let hoverDelay = 180;
  let actual = 0;
  let nativeHover = false;
  let hovered = false;
  let atEdge = false;
  let pinned = false;
  let pending = Promise.resolve();
  let disposed = false;
  let finishClose: (() => void) | undefined;

  function restore() {
    finishClose?.();
    element?.()?.removeAttribute("data-retracted");
  }

  function retract(node: HTMLElement) {
    node.setAttribute("data-retracted", "");
    return new Promise<void>(resolve => {
      // Passive webviews can skip transitionend while another app takes focus.
      const timer = setTimeout(done, 240);
      function end(event: TransitionEvent) {
        if (event.target === node && event.propertyName === "clip-path") done();
      }
      function done() {
        clearTimeout(timer);
        node.removeEventListener("transitionend", end);
        finishClose = undefined;
        resolve();
      }
      finishClose = done;
      node.addEventListener("transitionend", end);
    });
  }

  function fail(message: string, error: unknown) {
    if (disposed) return;
    console.error(message, error);
    clearTimeout(errorTimer);
    setError(message);
    errorTimer = setTimeout(() => setError(""), 2200);
  }

  // Serialize native window changes. A click or a quick exit can overtake a pending expansion.
  function resize(expanded: boolean, height = dockHeight, preserveHover = false) {
    const target = expanded ? height : 0;
    if (!preserveHover) clearTimeout(hoverTimer);
    if (disposed || (pinned && !expanded) || desired === target) return pending;
    desired = target;
    if (expanded && finishClose) restore();
    pending = pending.then(async () => {
      if (disposed || desired !== target || actual === target) return;
      try {
        const node = element?.();
        if (!expanded && node?.dataset.morph === "true" && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
          await retract(node);
          if (disposed || desired !== target) return;
        }
        await invoke("set_island_expanded", expanded && height !== 116 ? { expanded, height } : { expanded });
        actual = target;
        if (!disposed) setExpanded(expanded);
      } catch (error) {
        if (desired !== target) return;
        restore();
        desired = actual;
        fail(expanded ? tr("展开失败", "Could not expand") : tr("收起失败", "Could not collapse"), error);
      }
    });
    return pending;
  }

  return {
    fail,
    setHoverDelay(ms: number) { hoverDelay = ms; },
    taskCount(count: number) {
      const old = dockHeight;
      dockHeight = 116 + Math.min(count, 3) * 52;
      // File transfers pin the same native heights. Never resize their panel.
      if (!pinned && desired === old) void resize(true, dockHeight, true);
    },
    hover(inside: boolean, source: "web" | "native" | "edge" = "web") {
      if (disposed || (nativeHover && source === "web")) return;
      // Moving from the button to the notch fires a DOM leave inside the native hot zone.
      if (source !== "web") nativeHover = true;
      const wasAtEdge = atEdge;
      atEdge = source === "edge";
      if (hovered === inside && !(atEdge && !wasAtEdge)) return;
      hovered = inside;
      clearTimeout(hoverTimer);
      if (pinned) return;
      if (inside && finishClose) {
        void resize(true, actual);
      } else if (atEdge && !desired) {
        void resize(true);
      } else if (inside !== Boolean(desired)) {
        // Allow travel from either screen corner to the centered dock.
        hoverTimer = setTimeout(() => void resize(inside), inside ? hoverDelay : wasAtEdge ? 750 : 160);
      }
    },
    pin(active: boolean, height = active ? 116 : dockHeight) {
      pinned = active;
      return resize(active || hovered, height);
    },
    resize,
    async activate(shortcut?: IslandShortcut | typeof previewActions[keyof typeof previewActions] | typeof islandShortcuts[number] | ProjectTarget | { thread: string }) {
      clearTimeout(errorTimer);
      setError("");
      // Removing the shortcut row under the pointer can skip the DOM mouseleave event.
      if (shortcut && !nativeHover) hovered = false;
      const collapsed = resize(false);
      try {
        if (!shortcut) {
          await invoke("control_main_window", { action: "show" });
        } else if ("kind" in shortcut && !("command" in shortcut)) {
          if (shortcut.action) {
            await executeAction(shortcut.action, { invoke });
          } else if (shortcut.kind === "calculator") {
            await executeAction({ type: "system", command: "calculator", name: shortcutLabel(shortcut) }, { invoke });
          } else if (isBuiltinFeature(shortcut.kind)) {
            await invoke(builtinToggleCommand(shortcut.kind));
          }
        } else if ("thread" in shortcut) {
          await invoke("open_codex_thread", { id: shortcut.thread });
        } else if (!("command" in shortcut)) {
          await invoke("show_operations_window", shortcut);
        } else {
          if (shortcut.command === "show_screenshot_window" || shortcut.command === "toggle_screenrecord_window") {
            await collapsed;
          }
          if (!disposed) await invoke(shortcut.command);
        }
      } catch (error) {
        const label = shortcut && "thread" in shortcut ? "Codex" : shortcut ? "command" in shortcut ? shortcut.label : "kind" in shortcut ? shortcutLabel(shortcut) : tr("项目", "Projects") : tr("键盘", "Keyboard");
        fail(tr(`${label}打开失败`, `Could not open ${label}`), error);
      }
    },
    dispose() {
      disposed = true;
      finishClose?.();
      clearTimeout(hoverTimer);
      clearTimeout(errorTimer);
    },
  };
}

export default function IslandEntryApp() {
  const [prefs, save] = useIslandPreferences();
  const windows = isWindowsPlatform();
  const tasks = useCodexTasks(!windows && prefs.codex);
  const recording = useIslandRecording();
  const [notchWidth, setNotchWidth] = useState(0);
  const morph = windows || notchWidth > 0;
  const [heartbeat, setHeartbeat] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const control = useIslandRemote(expanded, !windows && prefs.remote);
  const [error, setError] = useState("");
  const root = useRef<HTMLElement>(null);
  const [selection, setView] = useState<{ view: IslandView; fromHeader: boolean } | null>(null);
  const view = selection?.view ?? null;
  const [pinned, setPinned] = useState(false);
  const [controls] = useState(() => createIslandControls(open => {
    setExpanded(open);
    if (!open) setView(null);
  }, setError, () => root.current));
  const [panel, setPanel] = useState<FilePanel | null>(null);
  const [transfers] = useState(() => createFileTransfers(next => {
    if (next) {
      setPinned(false);
      setView(null);
    }
    setPanel(next);
  }, controls.pin));

  useEffect(() => controls.taskCount(tasks.length), [controls, tasks.length]);
  useEffect(() => controls.setHoverDelay(prefs.delay), [controls, prefs.delay]);

  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    if (expanded && morph && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      node.setAttribute("data-retracted", "");
      // Commit the compact mask at the new native size before revealing content.
      void node.offsetWidth;
    }
    node.removeAttribute("data-retracted");
  }, [expanded, morph, notchWidth]);

  // Passive macOS windows can suspend CSS animations on their first frame.
  useEffect(() => {
    if (!expanded) return;
    const island = root.current;
    const timer = setTimeout(() => island?.setAttribute("data-settled", ""), 360);
    return () => {
      clearTimeout(timer);
      island?.removeAttribute("data-settled");
    };
  }, [expanded]);

  function changeView(next: IslandView | null, fromHeader = false) {
    setView(next ? { view: next, fromHeader } : null);
    if (!next && pinned) {
      setPinned(false);
      void controls.pin(false);
    } else {
      void controls.resize(true, next ? previewHeight(next) : undefined);
    }
  }

  useEffect(() => {
    if (selection && !previewAvailable(selection.view, prefs, selection.fromHeader)) changeView(null);
  }, [prefs, selection]);

  function releasePin() {
    if (pinned) {
      setPinned(false);
      void controls.pin(false);
    }
  }

  function openHub(view = "") {
    releasePin();
    transfers.dismiss();
    void controls.resize(false);
    void hub.show(view).catch(transfers.failure);
  }

  useEffect(() => {
    let listener: Promise<() => void> | undefined;
    let source: Promise<() => void> | undefined;
    let stale: ReturnType<typeof setTimeout> | undefined;
    if (isTauri()) {
      const onHover = new Channel<"edge" | "panel" | "outside" | boolean>();
      onHover.onmessage = zone => controls.hover(
        typeof zone === "boolean" ? zone : zone !== "outside",
        zone === "edge" ? "edge" : "native",
      );
      const onProximity = new Channel<[number, number, number?]>();
      onProximity.onmessage = ([near, x, width = 0]) => {
        setNotchWidth(width);
        clearTimeout(stale);
        if ((windows || width) && root.current?.dataset.expanded === "false") {
          setHeartbeat(value => value + 1);
          stale = setTimeout(() => setHeartbeat(0), 9000);
        }
        root.current?.style.setProperty("--notch-width", width + "px");
        root.current?.style.setProperty("--near", String(near));
        root.current?.style.setProperty("--glint", x * 100 + "%");
      };
      void invoke("watch_island_hover", { onHover, onProximity }).catch(error => {
        console.warn(tr("灵动岛使用网页悬停检测", "Island uses web hover detection"), error);
      });
      let outgoing = false;
      source = listen<boolean>("island-drag-out", ({ payload }) => {
        outgoing = payload;
      }, { target: "island" });
      void source.catch(transfers.failure);
      listener = Promise.resolve().then(() => getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (!outgoing) void transfers.handle(payload, window.innerWidth);
      }));
      void listener.catch(transfers.failure);
    }
    return () => {
      clearTimeout(stale);
      void listener?.then(unlisten => unlisten(), () => {});
      void source?.then(unlisten => unlisten(), () => {});
      transfers.dispose();
      controls.dispose();
    };
  }, [controls, transfers, windows]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        if (view) {
          setView(null);
          setPinned(false);
          void (pinned ? controls.pin(false) : controls.resize(true));
          return;
        }
        transfers.dismiss();
        void controls.resize(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [controls, transfers, view, pinned]);

  const mark = !expanded && morph && (
    <span className="island-heartbeat" data-live={heartbeat > 0} role="status"
      aria-label={heartbeat ? tr("DevLauncher 运行中", "DevLauncher running") : tr("等待应用响应", "Waiting for app")}>
      <img key={heartbeat} src="/devlauncher-icon.png" width={20} height={20} draggable={false} alt=""/>
    </span>
  );

  return (
    <nav
      ref={root}
      className="launcher-island"
      aria-label={tr("灵动岛", "Island")}
      data-expanded={expanded}
      data-notch={notchWidth > 0}
      data-windows={windows}
      data-morph={morph}
      onMouseEnter={() => controls.hover(true)}
      onMouseMove={() => controls.hover(true)}
      onMouseLeave={() => controls.hover(false)}
      onMouseDown={(event) => event.preventDefault()}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) void controls.resize(false);
      }}
    >
      {!expanded && notchWidth > 0 ? mark : expanded && panel ? (
        <FileTransferPanel panel={panel} transfers={transfers} open={openHub} />
      ) : (
        <>
          <div className="island-head">
            {expanded && !error && prefs.projects && <IslandActivity open={target => {
              releasePin();
              void controls.activate(target);
            }} />}
            {expanded && !error && control && <>
              <DeviceButton remote={control.remote} open={view === "devices"}
                toggle={() => changeView(view === "devices" ? null : "devices", true)} />
              <RemoteControl {...control} />
            </>}
            {expanded && !error && <RecordingControl {...recording} />}
            <Button variant="plain"
              type="button"
              className="launcher-island-keyboard"
              aria-label={tr("打开虚拟键盘", "Open keyboard")}
              aria-keyshortcuts={windows ? "Control+Alt+J" : "Alt+J"}
              aria-expanded={expanded}
              onFocus={(event) => {
                if (!expanded && event.currentTarget.matches(":focus-visible")) void controls.resize(true);
              }}
              onKeyDown={(event) => {
                if (!expanded && event.key === "ArrowDown") void controls.resize(true);
              }}
              onClick={() => { releasePin(); void controls.activate(); }}
            >
              {error ? <span role="alert">{error}</span> : (
                <>
                  {windows && mark}
                  {!expanded && <RemoteSignal remote={control?.remote} />}
                  {!expanded && recording.sample && <span className="island-recording-dot" role="status"
                    aria-label={recording.sample.phase === "stopping" ? tr("正在保存录屏", "Saving recording") : tr("正在录屏", "Recording")} />}
                  {!expanded && tasks.length > 0 && <CodexSignal task={tasks[0]} />}
                  {expanded ? <>
                    <ThemedIcon kind="keyboard" size={19} classic={<KeyboardIcon size={20} color="currentColor" />} />
                    <span>{tr("虚拟键盘", "Keyboard")}</span>
                  </> : <span className="island-grip" aria-hidden="true" />}
                </>
              )}
            </Button>
            {expanded && view && canPinPreview(view) && <Button variant="plain" aria-pressed={pinned}
              title={pinned ? tr("取消固定", "Unpin") : tr("固定", "Pin")}
              aria-label={tr("固定面板", "Pin panel")}
              onClick={() => {
                setPinned(!pinned);
                void controls.pin(!pinned, previewHeight(view));
              }}><Pin size={14} />{pinned ? tr("已固定", "Pinned") : tr("固定", "Pin")}</Button>}
            {expanded && <Button variant="plain" aria-label={tr("收起灵动岛", "Collapse island")}
              onClick={() => { releasePin(); void controls.resize(false); }}><ChevronUp size={16} /></Button>}
          </div>
          {expanded && <IslandDock preferences={windows ? { ...prefs, remote: false } : prefs} view={view}
            pinned={pinned || !!selection?.fromHeader} change={changeView}
            activate={item => {
              releasePin();
              void controls.activate(islandShortcuts.find(tool => tool.kind === item.kind) ?? item);
            }}
            edit={id => {
              releasePin();
              void controls.activate().then(() => {
                localStorage.setItem(islandEditKey, id);
                localStorage.removeItem(islandEditKey);
              }).catch(error => controls.fail(tr("无法打开编辑器", "Could not open editor"), error));
            }}
            remove={id => {
              if (!save({ ...prefs, items: prefs.items.filter(item => item.id !== id) })) {
                controls.fail(tr("无法保存快捷栏", "Could not save shortcuts"), id);
              }
            }} />}
          {expanded && !view && tasks.length > 0 &&
            <CodexRows tasks={tasks} open={thread => void controls.activate({ thread })} />}
          {expanded && view && <IslandPreview key={view} view={view} control={control}
            close={() => changeView(null)} openHub={() => openHub()}
            open={target => {
              releasePin();
              void controls.activate(typeof target !== "string" ? target
                : target === "codexremote" || target === "totp" ? previewActions[target]
                : islandShortcuts.find(tool => tool.kind === target));
            }} />}
        </>
      )}
    </nav>
  );
}
