import { ChevronDown } from "lucide-react";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { openPicker } from "../src/builtins/remotedesk/viewer/picker.js";
import "../src/builtins/remotedesk/viewer/picker.css";
import { t } from "./locale";

export type PickerProps = {
  "aria-label": string;
  options: { value: string; label: string; disabled?: boolean }[];
  disabled: boolean;
  value: string;
  onValueChange: (value: string) => void;
};

export function MobilePicker({
  "aria-label": title, options, disabled, value, onValueChange, icon, compact,
}: PickerProps & { icon?: ReactNode; compact?: boolean }) {
  const current = options.find(item => item.value === value) ?? options[0];
  const dispose = useRef<(() => void) | undefined>(undefined);
  const change = useRef(onValueChange);
  useLayoutEffect(() => { change.current = onValueChange; });
  // Chat refreshes can recreate equivalent options while the sheet is open.
  const signature = JSON.stringify(options);
  useLayoutEffect(() => () => {
    dispose.current?.();
    dispose.current = undefined;
  }, [signature, title, disabled, value]);
  return <button type="button" className={icon ? "preference-picker" : "chat-picker"}
    aria-label={title} aria-haspopup="dialog" aria-description={current?.label}
    disabled={disabled || !current} onClick={event => {
      dispose.current?.();
      dispose.current = openPicker(event.currentTarget, {
        title, options, value: current.value, closeLabel: t("关闭", "Close"),
        onValueChange: next => change.current(next),
      });
    }}>
    {icon}
    {!compact && <>
      {icon && title}
      <span className="truncate">{current?.label}</span>
      <ChevronDown size={15} />
    </>}
  </button>;
}
