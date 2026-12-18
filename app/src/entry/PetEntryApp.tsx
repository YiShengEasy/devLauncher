import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  currentMonitor,
  getCurrentWindow,
  LogicalSize,
  PhysicalPosition,
} from "@tauri-apps/api/window";
import { loadConfig } from "@/api/config";
import { loadActionImages } from "@/icons/actionImages";
import { useKeyboardStore } from "@/store/useKeyboardStore";
import type { Action } from "@/types/actions";
import { listInstalledPlugins } from "@/plugins/api";
import { pluginIconSrc } from "@/plugins/registry";
import gsap from "gsap";
import { executeAction } from "@/launcher/actionExecutor";
import { motionDuration, motionEase, motionStagger } from "@/motion/tokens";
import { useGsapContext } from "@/motion/useGsapContext";
import { useReducedMotion } from "@/motion/useReducedMotion";
import {
  getStoredEntryPosition,
  setStoredEntryPosition,
  type EntryWindowPosition,
} from "./windowPosition";
import {
  PET_BUTTON_SIZE,
  PET_CLOSED_WINDOW_SIZE,
  PET_MENU_CLOSE_DELAY_MS,
  PET_OPEN_WINDOW_SIZE,
  buildPetMenuItems,
  clampPetWindowPosition,
  getPetMenuItemKey,
  getScaledCenteredResizeOffset,
  type PetMenuItem,
} from "./petLayout";
import {
  shouldStartPetWindowDrag,
  type PetMenuPoint,
} from "./petMenuInteraction";
import { PetRadialMenu } from "./PetRadialMenu";
import {
  DEFAULT_PET_CODEX_STATUS,
  PET_CODEX_ENABLED_STORAGE_KEY,
  PET_CODEX_STATUS_EVENT,
  getPetCodexStatusColor,
  getPetCodexStatusLabel,
  normalizePetCodexStatusPayload,
  readPetCodexEnabled,
  type PetCodexStatus,
  type PetCodexStatusPayload,
} from "./petCodexStatus";

const KEYBOARD_RETURN_ANIMATION_KEY = "devlauncher:keyboard-return-animation";
const PET_RETURN_ANIMATION_KEY = "devlauncher:pet-return-animation";
const PET_ACTION_STATE_KEY = "devlauncher:pet-action-state";
const PET_SPRITE_ASSET_VERSION = "20260619-status-sprites-v2";
const PET_THINKING_STATUS_TIMEOUT_MS = 30_000;

type PetSpriteActionId = "cozy" | "keyboardJump" | "thinking" | "working" | "waiting" | "error" | "success";

type PetSpriteAction = {
  id: PetSpriteActionId;
  label: string;
  frameMs: number;
  frames: string[];
  loop: boolean;
};

type PendingPetPointerPress = {
  pointerId: number;
  origin: PetMenuPoint;
};

function petFrames(folder: string) {
  return Array.from(
    { length: 8 },
    (_, index) => `/pet/siamese/${folder}/${String(index + 1).padStart(4, "0")}.png?v=${PET_SPRITE_ASSET_VERSION}`,
  );
}

const petActionRegistry: Record<PetSpriteActionId, PetSpriteAction> = {
  cozy: {
    id: "cozy",
    label: "悠闲待机",
    frameMs: 140,
    loop: true,
    frames: petFrames("cozy-tail-ear-wiggle"),
  },
  keyboardJump: {
    id: "keyboardJump",
    label: "键盘跳跃",
    frameMs: 90,
    loop: true,
    frames: petFrames("keyboard-jump"),
  },
  thinking: {
    id: "thinking",
    label: "思考中",
    frameMs: 150,
    loop: true,
    frames: petFrames("status-thinking"),
  },
  working: {
    id: "working",
    label: "执行中",
    frameMs: 115,
    loop: true,
    frames: petFrames("status-working"),
  },
  waiting: {
    id: "waiting",
    label: "等待确认",
    frameMs: 160,
    loop: true,
    frames: petFrames("status-waiting"),
  },
  error: {
    id: "error",
    label: "失败",
    frameMs: 135,
    loop: true,
    frames: petFrames("status-error"),
  },
  success: {
    id: "success",
    label: "已完成",
    frameMs: 145,
    loop: true,
    frames: petFrames("status-success"),
  },
};

function getPetSpriteActionForCodexStatus(status: PetCodexStatus): PetSpriteActionId {
  if (status === "thinking") return "thinking";
  if (status === "working") return "working";
  if (status === "waiting") return "waiting";
  if (status === "error") return "error";
  if (status === "success") return "success";
  return "cozy";
}

const shellStyle: CSSProperties = {
  position: "relative",
  width: "100vw",
  height: "100vh",
  boxSizing: "border-box",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  background: "transparent",
  color: "rgba(255,255,255,0.92)",
  fontFamily: "var(--dl-font)",
  overflow: "visible",
  pointerEvents: "none",
};

const centerButtonStyle: CSSProperties = {
  position: "relative",
  zIndex: 7,
  width: PET_BUTTON_SIZE.width,
  height: PET_BUTTON_SIZE.height,
  border: 0,
  background: "transparent",
  boxShadow: "none",
  cursor: "grab",
  display: "grid",
  placeItems: "center",
  padding: 0,
  userSelect: "none",
  transition: "filter 180ms ease",
  touchAction: "none",
  pointerEvents: "auto",
};

const bubbleMenuStyle: CSSProperties = {
  position: "absolute",
  left: 0,
  top: 0,
  zIndex: 5,
  width: PET_OPEN_WINDOW_SIZE.width,
  height: PET_OPEN_WINDOW_SIZE.height,
  opacity: 0,
  transform: "scale(0.94)",
  transformOrigin: "center",
  pointerEvents: "none",
  overflow: "visible",
};

const codexBadgeStyle: CSSProperties = {
  position: "absolute",
  right: 2,
  bottom: 0,
  zIndex: 8,
  minWidth: 46,
  maxWidth: 86,
  height: 20,
  padding: "0 7px",
  borderRadius: 6,
  border: "1px solid var(--dl-border)",
  background: "var(--dl-floating, rgba(15,23,42,0.92))",
  color: "var(--dl-text)",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 5,
  fontSize: 10,
  fontWeight: 800,
  lineHeight: 1,
  whiteSpace: "nowrap",
  pointerEvents: "none",
  boxShadow: "0 2px 0 rgba(0,0,0,0.28)",
};

const codexMessageStyle: CSSProperties = {
  position: "absolute",
  left: "50%",
  top: 18,
  zIndex: 7,
  minWidth: 112,
  maxWidth: 158,
  padding: "4px 7px",
  borderRadius: 7,
  border: "1px solid var(--dl-border)",
  background: "var(--dl-floating, rgba(15,23,42,0.94))",
  color: "var(--dl-text)",
  fontSize: 10,
  fontWeight: 700,
  lineHeight: 1.35,
  textAlign: "center",
  overflowWrap: "anywhere",
  transform: "translateX(-50%)",
  pointerEvents: "auto",
  cursor: "pointer",
  boxShadow: "0 6px 16px rgba(0,0,0,0.26)",
};

function PixelSiamesePet({
  actionId,
  frameSrc,
  actionLabel,
}: {
  actionId: PetSpriteActionId;
  frameSrc: string;
  actionLabel: string;
}) {
  return (
    <span className="pet-siamese-frame" data-pet-sprite-action={actionId} aria-hidden="true">
      <img src={frameSrc} alt="" draggable={false} data-action-label={actionLabel} />
    </span>
  );
}

async function readCurrentPosition(): Promise<EntryWindowPosition> {
  const position = await getCurrentWindow().outerPosition();
  return { x: position.x, y: position.y };
}

async function savePetPosition(): Promise<EntryWindowPosition> {
  const position = await readCurrentPosition();
  setStoredEntryPosition("pet", position);
  return position;
}

async function restorePetPosition() {
  const position = getStoredEntryPosition("pet");
  if (!position) return;
  await getCurrentWindow().setPosition(new PhysicalPosition(position.x, position.y));
}

async function setPetWindowSize(open: boolean) {
  const size = open ? PET_OPEN_WINDOW_SIZE : PET_CLOSED_WINDOW_SIZE;
  await getCurrentWindow().setSize(new LogicalSize(size.width, size.height));
}

async function expandPetWindow(): Promise<EntryWindowPosition> {
  const win = getCurrentWindow();
  const position = await win.outerPosition();
  const scaleFactor = await win.scaleFactor();
  const monitor = await currentMonitor();
  const offset = getScaledCenteredResizeOffset(
    PET_CLOSED_WINDOW_SIZE,
    PET_OPEN_WINDOW_SIZE,
    scaleFactor,
  );
  const physicalOpenSize = {
    width: Math.round(PET_OPEN_WINDOW_SIZE.width * scaleFactor),
    height: Math.round(PET_OPEN_WINDOW_SIZE.height * scaleFactor),
  };
  const desiredPosition = {
    x: position.x + offset.x,
    y: position.y + offset.y,
  };
  const nextPosition = monitor
    ? clampPetWindowPosition(desiredPosition, physicalOpenSize, monitor.workArea)
    : desiredPosition;

  await win.setSize(new LogicalSize(PET_OPEN_WINDOW_SIZE.width, PET_OPEN_WINDOW_SIZE.height));
  await win.setPosition(new PhysicalPosition(nextPosition.x, nextPosition.y));
  return { x: position.x, y: position.y };
}

async function collapsePetWindow(closedPosition: EntryWindowPosition | null) {
  const win = getCurrentWindow();
  await win.setSize(new LogicalSize(PET_CLOSED_WINDOW_SIZE.width, PET_CLOSED_WINDOW_SIZE.height));

  if (closedPosition) {
    await win.setPosition(new PhysicalPosition(closedPosition.x, closedPosition.y));
    return;
  }

  const position = await win.outerPosition();
  const scaleFactor = await win.scaleFactor();
  const offset = getScaledCenteredResizeOffset(
    PET_OPEN_WINDOW_SIZE,
    PET_CLOSED_WINDOW_SIZE,
    scaleFactor,
  );
  await win.setPosition(new PhysicalPosition(position.x + offset.x, position.y + offset.y));
}

export function PetEntryApp() {
  const [open, setOpen] = useState(false);
  const [modeTransition, setModeTransition] = useState<"idle" | "to-keyboard">("idle");
  const [spriteActionId, setSpriteActionId] = useState<PetSpriteActionId>("cozy");
  const [spriteFrameIndex, setSpriteFrameIndex] = useState(0);
  const [codexEnabled, setCodexEnabled] = useState(readPetCodexEnabled);
  const [codexStatus, setCodexStatus] = useState<PetCodexStatusPayload>(DEFAULT_PET_CODEX_STATUS);
  const [dismissedCodexMessageKey, setDismissedCodexMessageKey] = useState<string | null>(null);
  const [customMenuActions, setCustomMenuActions] = useState<Array<Action | null>>([]);
  const [activeMenuItemKey, setActiveMenuItemKey] = useState<string | null>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const centerButtonRef = useRef<HTMLButtonElement>(null);
  const codexEnabledRef = useRef(codexEnabled);
  const menuOpenRef = useRef(false);
  const pendingPointerPressRef = useRef<PendingPetPointerPress | null>(null);
  const windowDragPointerRef = useRef<number | null>(null);
  const closeLayoutTimerRef = useRef<number | null>(null);
  const closedWindowPositionRef = useRef<EntryWindowPosition | null>(null);
  const windowLayoutQueueRef = useRef<Promise<void>>(Promise.resolve());
  const spriteTimerRef = useRef<number | null>(null);
  const thinkingStatusTimerRef = useRef<number | null>(null);
  const reducedMotion = useReducedMotion();
  const refreshPluginIcons = useCallback(async () => {
    try {
      const plugins = await listInstalledPlugins();
      const icons = Object.fromEntries(
        plugins
          .filter((plugin) => plugin.enabled)
          .map((plugin) => [plugin.id, pluginIconSrc(plugin.iconPath)])
          .filter((entry): entry is [string, string] => Boolean(entry[1])),
      );
      useKeyboardStore.getState().setPluginIcons(icons);
    } catch (error) {
      console.warn("[DevLauncher] listInstalledPlugins failed:", error);
      useKeyboardStore.getState().setPluginIcons({});
    }
  }, []);
  const spriteAction = petActionRegistry[spriteActionId];
  const spriteFrameSrc = spriteAction.frames[spriteFrameIndex] ?? spriteAction.frames[0];
  const codexStatusColor = getPetCodexStatusColor(codexStatus.status);
  const codexMessageKey = codexStatus.message ? `${codexStatus.status}:${codexStatus.message}` : "";
  const codexMessageVisible = Boolean(codexStatus.message && codexMessageKey !== dismissedCodexMessageKey);
  const menuItems = useMemo(() => buildPetMenuItems(customMenuActions), [customMenuActions]);

  useEffect(() => loadActionImages(customMenuActions), [customMenuActions]);

  const clearThinkingStatusTimer = useCallback(() => {
    if (thinkingStatusTimerRef.current === null) return;
    window.clearTimeout(thinkingStatusTimerRef.current);
    thinkingStatusTimerRef.current = null;
  }, []);

  const applyCodexStatus = useCallback((payload: unknown) => {
    const nextStatus = normalizePetCodexStatusPayload(payload);
    clearThinkingStatusTimer();
    setCodexStatus(nextStatus);

    if (nextStatus.status !== "thinking") return;
    thinkingStatusTimerRef.current = window.setTimeout(() => {
      thinkingStatusTimerRef.current = null;
      setCodexStatus(DEFAULT_PET_CODEX_STATUS);
    }, PET_THINKING_STATUS_TIMEOUT_MS);
  }, [clearThinkingStatusTimer]);

  useEffect(() => {
    codexEnabledRef.current = codexEnabled;
    if (!codexEnabled) {
      clearThinkingStatusTimer();
      setCodexStatus(DEFAULT_PET_CODEX_STATUS);
      return;
    }
    setCodexStatus((current) => current.status === "idle" ? { status: "disconnected" } : current);
  }, [clearThinkingStatusTimer, codexEnabled]);

  useEffect(() => {
    if (!codexStatus.message) {
      setDismissedCodexMessageKey(null);
    }
  }, [codexStatus.message]);


  useEffect(() => {
    if (!codexEnabled) {
      playDefaultSpriteAction();
      return;
    }
    playSpriteAction(getPetSpriteActionForCodexStatus(codexStatus.status));
  }, [codexEnabled, codexStatus.status, reducedMotion]);

  const resetPetVisualState = () => {
    const shell = shellRef.current;
    const menu = menuRef.current;
    const centerButton = centerButtonRef.current;

    gsap.killTweensOf([shell, menu, centerButton]);
    gsap.set(shell, { autoAlpha: 1, scale: 1, filter: "none", clearProps: "transform" });
    gsap.set(menu, { scaleX: 1, scaleY: 1 });
    gsap.set(centerButton, { autoAlpha: 1, scale: 1, rotation: 0, filter: "none" });
  };

  const playPetReturnTimeline = () => {
    const shell = shellRef.current;
    const centerButton = centerButtonRef.current;
    if (!shell || !centerButton) return;

    if (reducedMotion) {
      resetPetVisualState();
      return;
    }

    gsap.timeline({ defaults: { overwrite: "auto" } })
      .fromTo(shell, {
        autoAlpha: 0,
        scale: 0.88,
        filter: "blur(1px) brightness(1.26) saturate(1.22)",
      }, {
        autoAlpha: 1,
        scale: 1,
        filter: "none",
        duration: motionDuration.playful,
        ease: motionEase.enter,
      }, 0)
      .fromTo(centerButton, {
        autoAlpha: 0,
        scale: 0.84,
        rotation: -18,
        filter: "brightness(1.36) saturate(1.3)",
      }, {
        autoAlpha: 1,
        scale: 1,
        rotation: 0,
        filter: "none",
        duration: motionDuration.playful,
        ease: motionEase.enter,
      }, 0.04);
  };

  const stopSpriteTimer = () => {
    if (spriteTimerRef.current === null) return;
    window.clearTimeout(spriteTimerRef.current);
    spriteTimerRef.current = null;
  };

  const playSpriteAction = (actionId: PetSpriteActionId) => {
    const action = petActionRegistry[actionId];
    stopSpriteTimer();
    setSpriteActionId(actionId);
    setSpriteFrameIndex(0);

    if (reducedMotion || action.frames.length <= 1) return;

    let nextFrame = 1;
    const tick = () => {
      if (nextFrame >= action.frames.length) {
        if (!action.loop) {
          spriteTimerRef.current = null;
          return;
        }
        nextFrame = 0;
      }

      setSpriteFrameIndex(nextFrame);
      nextFrame += 1;
      spriteTimerRef.current = window.setTimeout(tick, action.frameMs);
    };

    spriteTimerRef.current = window.setTimeout(tick, action.frameMs);
  };

  const playDefaultSpriteAction = () => {
    const action = petActionRegistry.cozy;
    stopSpriteTimer();
    setSpriteActionId("cozy");
    setSpriteFrameIndex(0);

    if (reducedMotion) return;

    let nextFrame = 1;
    const tick = () => {
      if (nextFrame >= action.frames.length) {
        nextFrame = 0;
      }

      setSpriteFrameIndex(nextFrame);
      nextFrame += 1;
      spriteTimerRef.current = window.setTimeout(tick, action.frameMs);
    };

    spriteTimerRef.current = window.setTimeout(tick, action.frameMs);
  };

  const syncPetSpriteActionFromStorage = () => {
    const nextAction = window.localStorage.getItem(PET_ACTION_STATE_KEY);
    if (nextAction === "keyboardJump" || nextAction === "cozy") {
      playSpriteAction(nextAction);
      return;
    }
    playDefaultSpriteAction();
  };

  const clearCloseLayoutTimer = () => {
    if (closeLayoutTimerRef.current === null) return;
    window.clearTimeout(closeLayoutTimerRef.current);
    closeLayoutTimerRef.current = null;
  };

  const schedulePetWindowLayout = (expanded: boolean) => {
    windowLayoutQueueRef.current = windowLayoutQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        if (expanded) {
          closedWindowPositionRef.current = await expandPetWindow();
          return;
        }
        await collapsePetWindow(closedWindowPositionRef.current);
        closedWindowPositionRef.current = null;
      })
      .catch((error) => {
        console.error("[DevLauncher] pet window layout failed:", error);
      });
  };

  const openPetMenu = () => {
    clearCloseLayoutTimer();
    menuOpenRef.current = true;
    setOpen(true);
    schedulePetWindowLayout(true);
  };

  const closePetMenu = () => {
    clearCloseLayoutTimer();
    menuOpenRef.current = false;
    setActiveMenuItemKey(null);
    setOpen(false);
    closeLayoutTimerRef.current = window.setTimeout(() => {
      schedulePetWindowLayout(false);
      closeLayoutTimerRef.current = null;
    }, reducedMotion ? 0 : PET_MENU_CLOSE_DELAY_MS);
  };

  useEffect(() => {
    window.localStorage.setItem(PET_ACTION_STATE_KEY, "cozy");
    playDefaultSpriteAction();
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== PET_ACTION_STATE_KEY) return;
      syncPetSpriteActionFromStorage();
    };
    let unlistenPetAction: (() => void) | null = null;
    listen<string>("pet-action-state", (event) => {
      if (event.payload === "keyboardJump" || event.payload === "cozy") {
        window.localStorage.setItem(PET_ACTION_STATE_KEY, event.payload);
        playSpriteAction(event.payload);
      }
    })
      .then((unlisten) => {
        unlistenPetAction = unlisten;
      })
      .catch(console.error);

    window.addEventListener("storage", handleStorage);
    return () => {
      if (unlistenPetAction) unlistenPetAction();
      window.removeEventListener("storage", handleStorage);
      stopSpriteTimer();
      clearCloseLayoutTimer();
    };
  }, [reducedMotion]);

  useEffect(() => {
    let unlistenCodexStatus: (() => void) | null = null;
    let unlistenPetMenu: (() => void) | null = null;
    let unlistenPluginsChanged: (() => void) | null = null;

    refreshPluginIcons();

    loadConfig()
      .then((config) => {
        const enabled = Boolean(config.pet?.codex?.enabled);
        window.localStorage.setItem(PET_CODEX_ENABLED_STORAGE_KEY, enabled ? "1" : "0");
        setCodexEnabled(enabled);
        setCustomMenuActions(config.pet?.menu.customActions ?? []);
      })
      .catch(() => {
        setCodexEnabled(false);
        setCustomMenuActions([]);
      });

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== PET_CODEX_ENABLED_STORAGE_KEY) return;
      setCodexEnabled(readPetCodexEnabled());
    };

    listen<unknown>(PET_CODEX_STATUS_EVENT, (event) => {
      if (!codexEnabledRef.current) return;
      applyCodexStatus(event.payload);
    })
      .then((unlisten) => {
        unlistenCodexStatus = unlisten;
      })
      .catch(console.error);

    listen<Array<Action | null>>("pet-menu-config-changed", (event) => {
      setCustomMenuActions(event.payload);
    })
      .then((unlisten) => {
        unlistenPetMenu = unlisten;
      })
      .catch(console.error);

    listen("plugins-changed", () => {
      refreshPluginIcons();
    })
      .then((unlisten) => {
        unlistenPluginsChanged = unlisten;
      })
      .catch(console.error);

    window.addEventListener("storage", handleStorage);
    return () => {
      if (unlistenCodexStatus) unlistenCodexStatus();
      if (unlistenPetMenu) unlistenPetMenu();
      if (unlistenPluginsChanged) unlistenPluginsChanged();
      window.removeEventListener("storage", handleStorage);
      clearThinkingStatusTimer();
    };
  }, [applyCodexStatus, clearThinkingStatusTimer, refreshPluginIcons]);

  useEffect(() => {
    if (!codexEnabled) return;

    let stopped = false;
    let pending = false;
    let reading = false;
    let unsubscribe: (() => void) | undefined;
    const drain = async () => {
      if (stopped) return;
      if (reading) { pending = true; return; }
      reading = true;
      do {
        pending = false;
        try {
          const events = await invoke<PetCodexStatusPayload[]>("take_pet_mcp_events");
          if (!stopped && events.length) applyCodexStatus(events[events.length - 1]);
        } catch { /* Retry on the next notification or fallback check. */ }
      } while (!stopped && pending);
      reading = false;
    };

    // Subscribe before reading anything queued while the pet was closed.
    void listen("pet-mcp-ready", drain).then(unlisten => {
      if (stopped) return unlisten();
      unsubscribe = unlisten;
      void drain();
    }).catch(() => void drain());
    const timer = window.setInterval(drain, 15_000);
    return () => {
      stopped = true;
      unsubscribe?.();
      window.clearInterval(timer);
    };
  }, [applyCodexStatus, codexEnabled]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    const currentWindow = getCurrentWindow();

    setPetWindowSize(false).catch(console.error);
    restorePetPosition().catch(console.error);
    currentWindow
      .onMoved(({ payload }) => {
        if (menuOpenRef.current) return;
        setStoredEntryPosition("pet", { x: payload.x, y: payload.y });
      })
      .then((value) => {
        unlisten = value;
      })
      .catch(console.error);

    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  useEffect(() => {
    const handleWindowFocus = () => {
      const shouldAnimateReturn = window.localStorage.getItem(PET_RETURN_ANIMATION_KEY) === "1";
      if (!shouldAnimateReturn) {
        resetPetVisualState();
        return;
      }
      window.localStorage.removeItem(PET_RETURN_ANIMATION_KEY);
      playPetReturnTimeline();
    };

    window.addEventListener("focus", handleWindowFocus);
    document.addEventListener("visibilitychange", handleWindowFocus);
    return () => {
      window.removeEventListener("focus", handleWindowFocus);
      document.removeEventListener("visibilitychange", handleWindowFocus);
    };
  }, [open, reducedMotion]);

  useGsapContext(shellRef, () => {
    const centerButton = centerButtonRef.current;
    if (!centerButton) return;

    gsap.fromTo(
      centerButton,
      {
        autoAlpha: reducedMotion ? 1 : 0,
        scale: reducedMotion ? 1 : 0.72,
        rotation: reducedMotion ? 0 : -10,
      },
      {
        autoAlpha: 1,
        scale: 1,
        rotation: 0,
        duration: reducedMotion ? 0 : motionDuration.playful,
        ease: reducedMotion ? motionEase.standard : motionEase.playful,
        overwrite: "auto",
      },
    );
  }, [reducedMotion]);

  useGsapContext(menuRef, () => {
    const menu = menuRef.current;
    const centerButton = centerButtonRef.current;
    if (!menu || !centerButton) return;

    const actionButtons = menuItems
      .map((item) => menu.querySelector<HTMLButtonElement>(`[data-pet-action="${getPetMenuItemKey(item)}"]`))
      .filter((button): button is HTMLButtonElement => Boolean(button));

    const tl = gsap.timeline({ defaults: { overwrite: "auto" } });
    if (open) {
      tl.to(menu, {
        opacity: 1,
        visibility: "visible",
        scale: 1,
        y: 0,
        duration: reducedMotion ? 0 : motionDuration.quick,
        ease: reducedMotion ? motionEase.standard : motionEase.enter,
      }, 0)
        .to(centerButton, {
          scale: 1,
          rotation: 0,
          duration: 0,
        }, 0)
        .to(actionButtons, {
          opacity: 1,
          visibility: "visible",
          scale: 1,
          xPercent: -50,
          yPercent: -50,
          duration: reducedMotion ? 0 : motionDuration.playful,
          ease: reducedMotion ? motionEase.standard : motionEase.playful,
          stagger: reducedMotion ? 0 : motionStagger.tight,
        }, reducedMotion ? 0 : 0.03);
    } else {
      tl.to(actionButtons, {
        opacity: 0,
        visibility: "hidden",
        scale: 0.72,
        xPercent: -50,
        yPercent: -50,
        duration: reducedMotion ? 0 : motionDuration.quick,
        ease: motionEase.exit,
        stagger: reducedMotion ? 0 : {
          each: motionStagger.tight,
          from: "end",
        },
      }, 0)
        .to(menu, {
          opacity: 0,
          visibility: "hidden",
          scale: 0.94,
          y: 8,
          duration: reducedMotion ? 0 : motionDuration.quick,
          ease: motionEase.exit,
        }, reducedMotion ? 0 : 0.06)
        .to(centerButton, {
          scale: 1,
          rotation: 0,
          filter: "none",
          duration: reducedMotion ? 0 : motionDuration.quick,
          ease: motionEase.standard,
        }, 0);
    }
  }, [menuItems, open, reducedMotion]);

  async function switchToKeyboard() {
    if (modeTransition !== "idle") return;
    setModeTransition("to-keyboard");
    await savePetPosition();
    const duration = reducedMotion ? 0 : motionDuration.playful;
    const durationMs = Math.round(duration * 1000);
    const shell = shellRef.current;
    const menu = menuRef.current;
    const centerButton = centerButtonRef.current;
    const actionButtons = menu
      ? menuItems
          .map((item) => menu.querySelector<HTMLButtonElement>(`[data-pet-action="${getPetMenuItemKey(item)}"]`))
          .filter((button): button is HTMLButtonElement => Boolean(button))
      : [];
    const tl = gsap.timeline({ defaults: { overwrite: "auto" } });

    tl.to(shell, {
      autoAlpha: 1,
      scale: 1,
      filter: reducedMotion ? "none" : "brightness(1.08) saturate(1.08)",
      duration,
      ease: reducedMotion ? motionEase.standard : motionEase.morph,
    }, 0)
      .to(actionButtons, {
        opacity: 0,
        visibility: "hidden",
        scale: reducedMotion ? 1 : 0.82,
        xPercent: -50,
        yPercent: -50,
        duration: reducedMotion ? 0 : motionDuration.panel,
        ease: motionEase.exit,
        stagger: reducedMotion ? 0 : {
          each: motionStagger.tight,
          from: "end",
        },
      }, 0)
      .to(menu, {
        opacity: 0,
        visibility: "hidden",
        scale: reducedMotion ? 0.94 : 0.98,
        y: reducedMotion ? 8 : 14,
        duration,
        ease: motionEase.exit,
      }, 0)
      .to(centerButton, {
        autoAlpha: 1,
        scale: reducedMotion ? 1 : 0.96,
        rotation: 0,
        filter: reducedMotion ? "none" : "brightness(1.12) saturate(1.12)",
        duration,
        ease: motionEase.morph,
      }, 0);

    window.setTimeout(() => {
      gsap.set(shell, { autoAlpha: 1, scale: 1, filter: "none", clearProps: "transform" });
      gsap.set(menu, { scaleX: 1, scaleY: 1, scale: 0.94, y: 8, opacity: 0, visibility: "hidden" });
      gsap.set(centerButton, { scale: 1, rotation: 0, filter: "none", autoAlpha: 1 });
      window.localStorage.setItem(KEYBOARD_RETURN_ANIMATION_KEY, "1");
      invoke("switch_to_keyboard_mode", { position: getStoredEntryPosition("main") })
        .catch((error) => {
          window.localStorage.removeItem(KEYBOARD_RETURN_ANIMATION_KEY);
          console.error(error);
        })
        .finally(() => setModeTransition("idle"));
    }, durationMs);
  }

  async function runMenuItem(item: PetMenuItem) {
    closePetMenu();
    if (item.kind === "keyboard") {
      await switchToKeyboard();
      return;
    }

    await executeAction(item.action, { invoke });
  }

  async function saveDraggedPetPosition() {
    const position = await readCurrentPosition();
    if (!menuOpenRef.current) {
      setStoredEntryPosition("pet", position);
      return;
    }

    const scaleFactor = await getCurrentWindow().scaleFactor();
    const offset = getScaledCenteredResizeOffset(
      PET_OPEN_WINDOW_SIZE,
      PET_CLOSED_WINDOW_SIZE,
      scaleFactor,
    );
    const closedPosition = {
      x: position.x + offset.x,
      y: position.y + offset.y,
    };
    closedWindowPositionRef.current = closedPosition;
    setStoredEntryPosition("pet", closedPosition);
  }

  function handleCenterPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    pendingPointerPressRef.current = null;

    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch (error) {
      console.warn("[DevLauncher] pet pointer capture failed:", error);
    }

    setActiveMenuItemKey(null);
    const pointerId = event.pointerId;
    const origin = { x: event.screenX, y: event.screenY };
    pendingPointerPressRef.current = {
      pointerId,
      origin,
    };
  }

  function updateCenterPointer(pointerId: number, screenX: number, screenY: number) {
    const pendingPress = pendingPointerPressRef.current;
    if (!pendingPress || pendingPress.pointerId !== pointerId) return;
    if (!shouldStartPetWindowDrag(pendingPress.origin, { x: screenX, y: screenY })) {
      return;
    }

    pendingPointerPressRef.current = null;
    windowDragPointerRef.current = pointerId;
    const centerButton = centerButtonRef.current;
    if (centerButton?.hasPointerCapture(pointerId)) {
      centerButton.releasePointerCapture(pointerId);
    }
    getCurrentWindow()
      .startDragging()
      .then(() => saveDraggedPetPosition())
      .catch(console.error)
      .finally(() => {
        if (windowDragPointerRef.current === pointerId) {
          windowDragPointerRef.current = null;
        }
      });
  }

  function finishCenterPointer(pointerId: number) {
    const pendingPress = pendingPointerPressRef.current;
    if (pendingPress?.pointerId === pointerId) {
      pendingPointerPressRef.current = null;
      setActiveMenuItemKey(null);
      if (open) closePetMenu();
      else openPetMenu();
      return;
    }

    if (windowDragPointerRef.current === pointerId) {
      windowDragPointerRef.current = null;
    }
  }

  function cancelCenterPointer(pointerId: number) {
    if (pendingPointerPressRef.current?.pointerId === pointerId) {
      pendingPointerPressRef.current = null;
    }
    if (windowDragPointerRef.current === pointerId) {
      windowDragPointerRef.current = null;
    }
    setActiveMenuItemKey(null);
  }

  function handleCenterPointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    updateCenterPointer(event.pointerId, event.screenX, event.screenY);
  }

  function handleCenterPointerUp(event: ReactPointerEvent<HTMLButtonElement>) {
    event.preventDefault();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    finishCenterPointer(event.pointerId);
  }

  function handleCenterPointerCancel(event: ReactPointerEvent<HTMLButtonElement>) {
    cancelCenterPointer(event.pointerId);
  }

  function handleActiveMenuItemChange(itemKey: string | null) {
    setActiveMenuItemKey(itemKey);
  }

  function dismissCodexMessage() {
    if (!codexMessageKey) return;
    setDismissedCodexMessageKey(codexMessageKey);
  }

  return (
    <div ref={shellRef} className="pet-shell" style={shellStyle}>
      <PetRadialMenu
        ref={menuRef}
        className={`pet-bubble-menu ${open ? "is-open" : ""} ${modeTransition === "to-keyboard" ? "is-switching" : ""}`}
        items={menuItems}
        open={open}
        activeItemKey={activeMenuItemKey}
        onActiveItemChange={handleActiveMenuItemChange}
        onActivateItem={(item) => runMenuItem(item).catch(console.error)}
        style={{
          ...bubbleMenuStyle,
          opacity: open ? 1 : 0,
          visibility: open ? "visible" : "hidden",
          transform: open ? "scale(1)" : bubbleMenuStyle.transform,
          pointerEvents: "none",
        }}
      />
      <button
        ref={centerButtonRef}
        aria-label="像素猫入口"
        onPointerDown={handleCenterPointerDown}
        onPointerMove={handleCenterPointerMove}
        onPointerUp={handleCenterPointerUp}
        onPointerCancel={handleCenterPointerCancel}
        onContextMenu={(event) => event.preventDefault()}
        style={{
          ...centerButtonStyle,
          cursor: open ? "pointer" : "grab",
          filter: open ? "drop-shadow(0 5px 0 rgba(0,0,0,0.18))" : "none",
        }}
        title={open
          ? "点击收起；点击扇区执行"
          : "点击展开；直接拖动可移动"}
        type="button"
      >
        <PixelSiamesePet actionId={spriteAction.id} frameSrc={spriteFrameSrc} actionLabel={spriteAction.label} />
        {codexEnabled && (
          <>
            {codexMessageVisible && (
              <span
                role="button"
                tabIndex={0}
                aria-label="关闭宠物提示"
                title="点击标记为已读"
                style={codexMessageStyle}
                onClick={(event) => {
                  event.stopPropagation();
                  dismissCodexMessage();
                }}
                onPointerDown={(event) => event.stopPropagation()}
                onPointerMove={(event) => event.stopPropagation()}
                onPointerUp={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  event.stopPropagation();
                  dismissCodexMessage();
                }}
              >
                {codexStatus.message}
              </span>
            )}
            <span style={codexBadgeStyle} title={`Codex ${getPetCodexStatusLabel(codexStatus.status)}`}>
              <span
                aria-hidden="true"
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 999,
                  background: codexStatusColor,
                  boxShadow: `0 0 8px ${codexStatusColor}`,
                  flexShrink: 0,
                }}
              />
              {getPetCodexStatusLabel(codexStatus.status)}
            </span>
          </>
        )}
      </button>
    </div>
  );
}
