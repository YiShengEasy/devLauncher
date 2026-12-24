import { t } from "../i18n";
import { forwardRef, memo, type MouseEvent } from "react";
import { actionDisplayName, type Action, type KeyId } from "@/types/actions";
import { Button } from "@/components/ui/controls";
import { ActionIcon } from "./ActionIcon";

interface KeyFaceProps {
  keyId: KeyId;
  action?: Action | null;
  labels: boolean;
  iconSize: number;
  keycap?: boolean;
}

// The drag image uses the same face and dimensions as the source key.
export const KeyFace = memo(function KeyFace({ keyId, action, labels, iconSize, keycap }: KeyFaceProps) {
  return <>
    <span className="key-legend">{keyId}</span>
    {action && <ActionIcon action={action} size={iconSize} keyboard={labels ? "labeled" : "icons"}
      imageSize={keycap && action.type === "app" ? Math.round(iconSize * 1.2) : iconSize} />}
    {action && labels && <span className="key-name">{actionDisplayName(action)}</span>}
  </>;
});

interface KeyCellProps extends KeyFaceProps {
  onClick?: (keyId: KeyId) => void;
  onBind?: (keyId: KeyId) => void;
  isDragSource: boolean;
  isDropTarget: boolean;
  isHovered: boolean;
  onHoverChange: (keyId: KeyId, hovered: boolean) => void;
  onMouseDown: (keyId: KeyId, e: MouseEvent) => void;
  wasDrag: () => boolean;
}

export const KeyCell = memo(forwardRef<HTMLButtonElement, KeyCellProps>(function KeyCell({
  onClick, onBind, isDragSource, isDropTarget, isHovered, onHoverChange, onMouseDown, wasDrag,
  ...face
}, ref) {
  const { keyId, action } = face;
  return (
    <Button
      ref={ref}
      variant="plain"
      className={face.keycap ? "keyboard-key keycap" : "keyboard-key"}
      aria-label={keyId + " " + (action ? actionDisplayName(action) : t("绑定动作", "Bind action"))}
      data-key={keyId}
      data-bound={!!action}
      data-hover={isHovered}
      data-source={isDragSource}
      data-drop={isDropTarget}
      onMouseDown={event => onMouseDown(keyId, event)}
      onClick={event => {
        if (event.detail && wasDrag()) return;
        if (action) onClick?.(keyId);
        else onBind?.(keyId);
      }}
      onContextMenu={event => {
        event.preventDefault();
        onBind?.(keyId);
      }}
      onMouseEnter={() => onHoverChange(keyId, true)}
      onMouseLeave={() => onHoverChange(keyId, false)}
      onFocus={event => {
        if (event.currentTarget.matches(":focus-visible")) onHoverChange(keyId, true);
      }}
      onBlur={() => onHoverChange(keyId, false)}
    >
      <KeyFace {...face}/>
    </Button>
  );
}));
