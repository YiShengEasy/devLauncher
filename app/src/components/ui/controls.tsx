import { Button as BaseButton } from "@base-ui/react/button";
import { Input as BaseInput } from "@base-ui/react/input";
import { Switch as BaseSwitch } from "@base-ui/react/switch";
import { Field } from "@base-ui/react/field";
import { useEffect, useRef, type ComponentPropsWithRef, type ComponentPropsWithoutRef } from "react";
import "./controls.css";

export { Select, isSelectPopupTarget } from "./Select";
export type { SelectProps, SelectOption } from "./Select";

export type Density = "compact" | "regular" | "large" | "plain";
export type ButtonVariant = "primary" | "secondary" | "danger" | "ghost" | "plain";
type Sizing = { density?: Density };

function classes(base: string, extra?: string) {
  return extra ? base + " " + extra : base;
}

export function Button({
  className, type = "button", variant = "secondary", density = "regular", ...props
}: ComponentPropsWithRef<"button"> & Sizing & { variant?: ButtonVariant }) {
  return <BaseButton {...props} type={type} data-variant={variant} data-density={density}
    className={classes("dl-button", className)} />;
}

export function Input({ className, density = "regular", ...props }: ComponentPropsWithRef<"input"> & Sizing) {
  return <BaseInput {...props} data-density={density} className={classes("dl-field", className)} />;
}

export function TextArea({
  className, density = "regular", name, disabled, value, defaultValue, ref, ...props
}: ComponentPropsWithRef<"textarea"> & Sizing) {
  return <Field.Control render={<textarea {...props} ref={ref} />} name={name} disabled={disabled}
    value={value} defaultValue={defaultValue} data-density={density} className={classes("dl-field", className)} />;
}

export function Switch({ label, ...props }: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return <label className="dl-switch-label">
    {label}
    <BaseSwitch.Root {...props} aria-label={label} className="dl-switch">
      <BaseSwitch.Thumb className="dl-switch-thumb" />
    </BaseSwitch.Root>
  </label>;
}

export function Modal({ className, dismiss, ...props }: ComponentPropsWithoutRef<"dialog"> & { dismiss: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return <dialog {...props} ref={ref} className={classes("dl-modal", className)}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); dismiss(); }} onKeyDown={e => e.stopPropagation()}/>;
}
