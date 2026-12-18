import { t } from "../i18n";
import { useEffect, useState } from "react";
import type { CSSProperties, MouseEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Button } from "./ui/controls";
import { PinIcon } from "@/icons";
import {
  getWindowPinState,
  setWindowPinState,
  WINDOW_PIN_CHANGED_EVENT,
  type WindowPinState,
} from "@/windowPinning";

interface WindowPinButtonProps {
  style?: CSSProperties;
  density?: "regular" | "compact";
}

export function WindowPinButton({ style, density = "compact" }: WindowPinButtonProps) {
  const label = getCurrentWindow().label;
  const [state, setState] = useState<WindowPinState | null>(null);

  useEffect(() => {
    let cancelled = false;
    getWindowPinState(label)
      .then((next) => {
        if (!cancelled) setState(next);
      })
      .catch(() => {
        if (!cancelled) setState(null);
      });

    let unlisten: (() => void) | null = null;
    listen<WindowPinState>(WINDOW_PIN_CHANGED_EVENT, (event) => {
      if (event.payload.label === label) {
        setState(event.payload);
      }
    }).then((nextUnlisten) => {
      unlisten = nextUnlisten;
    }).catch(() => {});

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [label]);

  if (!state?.supported) return null;

  const title = state.pinned ? t("取消置顶", "Unpin") : t("置顶", "Pin");
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setWindowPinState(label, !state.pinned)
      .then(setState)
      .catch(console.error);
  };

  return (
    <Button
      className="window-pin-button"
      density={density}
      aria-label={t("置顶", "Pin")}
      aria-pressed={state.pinned}
      title={title}
      data-tauri-drag-region="false"
      onClick={handleClick}
      style={style}
    >
      <PinIcon size={density === "compact" ? 16 : 18} filled={state.pinned} decorative />
    </Button>
  );
}
