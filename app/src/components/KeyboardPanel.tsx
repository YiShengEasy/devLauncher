import { nativeMessage } from "@/nativeMessage";
import { t } from "../i18n";
import { useState, useCallback, useRef, useLayoutEffect, type CSSProperties } from "react";
import "./keyboard.css";
import "./keycaps.css";
import { createPortal } from "react-dom";
import { ACTION_TYPE_META, actionDisplayName, KEY_ROWS, type KeyId, type KeyMap } from "@/types/actions";
import { KeyCell, KeyFace } from "./KeyCell";
import { nextKeyboardHoverKey } from "./keyboardHoverState";
import { persistKeyboardEdit, useKeyboardStore } from "@/store/useKeyboardStore";
import { bindingModifier, isMacPlatform } from "@/platform/shortcuts";

interface KeyboardPanelProps {
  keys: KeyMap;
  onKeyClick?: (keyId: KeyId) => void;
  onSaveError: (error: string) => void;
  onKeyBind?: (keyId: KeyId) => void;
}

const allKeys = KEY_ROWS.flat();
type Drag = { key: KeyId; x: number; y: number; target: KeyId | null };

export function KeyboardPanel({ keys, onKeyClick, onKeyBind, onSaveError }: KeyboardPanelProps) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const [hoverKey, setHoverKey] = useState<KeyId | null>(null);
  const firstKey = useRef<HTMLButtonElement>(null);
  const [size, setSize] = useState({ width: 96, height: 98 });
  const grid = useRef<HTMLDivElement>(null);
  const dragged = useRef(false);
  const cancel = useRef<(() => void) | null>(null);
  const { swapKeys, activePageIndex, theme, config } = useKeyboardStore();
  const labels = theme.showKeyLabels;
  const keycap = theme.keyboardSkin !== "original" ? theme.keyboardSkin : undefined;
  const iconRatio = keycap ? (labels ? 0.35 : 0.41) : (labels ? 0.375 : 0.46);
  // Follow the rendered key dimensions, including when the screen caps a large preference.
  const iconSize = Math.max(16, Math.min(
    Math.round(Math.min(size.width, size.height) * iconRatio),
    size.height - (labels ? 39 : 22),
  ));
  const face = { iconSize, labels, keycap: !!keycap };

  // All rows share a key size. A single observer covers DPI, display and permission banner changes.
  useLayoutEffect(() => {
    const key = firstKey.current;
    if (!key) return;
    const measure = () => {
      const width = key.offsetWidth;
      const height = key.offsetHeight;
      setSize(prev => prev.width === width && prev.height === height ? prev : { width, height });
    };
    // Page changes remount the grid. Use its real size before the first paint.
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(key);
    return () => {
      observer.disconnect();
      cancel.current?.();
    };
  }, []);

  const handleHoverChange = useCallback((keyId: KeyId, hovered: boolean) => {
    setHoverKey(current => nextKeyboardHoverKey(current, keyId, hovered, !!drag));
  }, [drag]);

  const wasDrag = useCallback(() => dragged.current, []);
  const start = useCallback((key: KeyId, event: React.MouseEvent) => {
    if (event.button !== 0) return;
    cancel.current?.();
    dragged.current = false;
    const { clientX, clientY } = event;
    function targetAt(e: MouseEvent) {
      const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-key]");
      if (!el || !grid.current?.contains(el) || el.dataset.key === key) return null;
      return el.dataset.key as KeyId;
    }
    function move(e: MouseEvent) {
      if (!dragged.current && Math.hypot(e.clientX - clientX, e.clientY - clientY) < 5) return;
      dragged.current = true;
      setHoverKey(null);
      setDrag({ key, x: e.clientX, y: e.clientY, target: targetAt(e) });
    }
    function stop() {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", end);
      window.removeEventListener("blur", stop);
      cancel.current = null;
      setDrag(null);
    }
    function end(e: MouseEvent) {
      stop();
      if (!dragged.current) return;
      const target = targetAt(e);
      const base = useKeyboardStore.getState().config;
      if (!target || !base) return;
      swapKeys(activePageIndex, key, target);
      const next = useKeyboardStore.getState().config;
      if (next) void persistKeyboardEdit(base, next).catch(error => onSaveError(nativeMessage(error)));
    }
    cancel.current = stop;
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", end);
    window.addEventListener("blur", stop);
  }, [activePageIndex, swapKeys, onSaveError]);

  const current = drag?.key ?? hoverKey;
  const action = current && keys[current]?.action;
  const shortcut = current ? keys[current]?.shortcut : undefined;
  const keyboardOnly = current
    ? shortcut?.scope === "keyboard" || (shortcut?.scope === "app" && !isMacPlatform())
    : isMacPlatform() || !Object.values(keys).some(binding =>
        binding.action && (!binding.shortcut || binding.shortcut.scope === "global"));
  const modifier = bindingModifier(navigator.platform,
    shortcut?.modifier ? shortcut.modifier === "ctrl" : config?.macCtrlShortcuts);
  const application = shortcut?.scope === "app" ? shortcut.app?.split("/").pop()?.replace(/\.app$/i, "") : undefined;
  return <>
    <div ref={grid} className="keyboard-grid" style={{ "--empty-key-opacity": theme.keyBgOpacity } as CSSProperties}>
      {KEY_ROWS.map((row, index) => (
        <div className="keyboard-row" key={index}>
          {row.map(id => (
            <KeyCell
              key={id}
              ref={id === allKeys[0] ? firstKey : undefined}
              keyId={id}
              action={keys[id]?.action}
              {...face}
              onClick={onKeyClick}
              onBind={onKeyBind}
              isDragSource={drag?.key === id}
              isDropTarget={drag?.target === id}
              isHovered={hoverKey === id && !drag}
              onHoverChange={handleHoverChange}
              onMouseDown={start}
              wasDrag={wasDrag}
            />
          ))}
        </div>
      ))}
    </div>
    <footer className="keyboard-status">
      <div className="keyboard-readout">
        {current ? <>
          <kbd>{current}</kbd>
          <strong>{action ? actionDisplayName(action) : t("未绑定", "Unbound")}</strong>
          {action && <span>{ACTION_TYPE_META[action.type].label}</span>}
        </> : <span>{t("已绑定", "Bound")} {allKeys.filter(id => keys[id]?.action).length} / {allKeys.length}</span>}
      </div>
      {drag ? <span>{drag.target ? t(`松开与 ${drag.target} 换位`, `Release to swap with ${drag.target}`) : t("拖到目标键位", "Drag to a key")}</span>
        : current && !action ? <span>{t("单击绑定动作", "Click to bind")}</span>
        : <div className="keyboard-hints">
          <span>{t("单击执行", "Click to run")}</span>
          {keyboardOnly
            ? <span><kbd>{current ?? t("按键", "Key")}</kbd>{t("键盘内执行", "Run in keyboard")}</span>
            : <span><kbd>{modifier} + {current ?? t("按键", "Key")}</kbd>
                {application ? <b className="keyboard-scope-app" title={shortcut?.app}>{application}</b> : t("后台执行", "Background actions")}
              </span>}
          <span>{t("右键编辑", "Right-click to edit")}</span><span>{t("拖动换位", "Drag to swap")}</span>
        </div>}
    </footer>
    {drag && createPortal(
      <div aria-hidden="true" className={keycap ? "keyboard-key keyboard-ghost keycap" : "keyboard-key keyboard-ghost"}
        data-keycap={keycap} data-bound={keycap ? !!action : undefined}
        style={{ ...size, left: drag.x, top: drag.y }}>
        <KeyFace {...face} keyId={drag.key} action={keys[drag.key]?.action}/>
      </div>, document.body)}
  </>;
}
