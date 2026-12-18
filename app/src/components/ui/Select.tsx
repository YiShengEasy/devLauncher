import { t } from "../../i18n";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { Combobox } from "@base-ui/react/combobox";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Check, ChevronDown, Search } from "lucide-react";
import {
  Children, Fragment, isValidElement, useMemo, useRef, useState,
  type ComponentPropsWithoutRef, type ReactNode,
} from "react";
import type { Density } from "./controls";

export interface SelectOption {
  value: string;
  label: string;
  title?: string;
  disabled?: boolean;
}

export interface SelectProps extends Pick<ComponentPropsWithoutRef<"button">,
  "id" | "className" | "style" | "title" | "aria-label" | "aria-labelledby" | "aria-describedby" | "aria-invalid" | "disabled" | "name"> {
  children?: ReactNode;
  options?: readonly SelectOption[];
  value?: string | number;
  defaultValue?: string | number;
  onValueChange?: (value: string) => void;
  required?: boolean;
  searchable?: boolean;
  density?: Density;
  placeholder?: string;
}

// Keep declarative option lists, including the fragments used by the workflow editor.
export function readOptions(children: ReactNode): SelectOption[] {
  const result: SelectOption[] = [];
  Children.forEach(children, child => {
    if (!isValidElement<ComponentPropsWithoutRef<"option">>(child)) return;
    if (child.type === Fragment) {
      result.push(...readOptions(child.props.children));
    } else if (child.type === "option") {
      const { value, label, children: text, disabled, title, hidden } = child.props;
      if (hidden) return;
      const name = label ?? Children.toArray(text).join("");
      result.push({ label: name, value: String(value ?? name), disabled, title });
    }
  });
  return result;
}

// Native dialogs and window-level shortcuts also handle Escape in the capture phase.
export function isSelectPopupTarget(target: EventTarget | null) {
  return target instanceof Element && !!target.closest('.dl-select-portal, .dl-select[aria-expanded="true"]');
}

const placement = { align: "start", sideOffset: 5, collisionPadding: 8, positionMethod: "fixed", className: "dl-positioner" } as const;

export function Select({
  children, options, value, defaultValue, onValueChange, density = "regular",
  name, required, disabled, searchable, placeholder = t("请选择", "Select"), className, title, ...rest
}: SelectProps) {
  const all = useMemo(() => options ?? readOptions(children), [options, children]);
  // A disabled, empty prompt labels the trigger. Keep selectable "all" filters in the menu.
  const items = useMemo(() => all.filter(item => !(item.disabled && item.value === "")), [all]);
  const [local, setLocal] = useState(defaultValue);
  const selected = String(value ?? local ?? items.find(item => !item.disabled)?.value ?? "");
  const current = all.find(item => item.value === selected);
  const trigger = useRef<HTMLButtonElement>(null);
  const [container, setContainer] = useState<HTMLDialogElement>();
  const useSearch = searchable ?? items.length >= 8;
  const collection = useMemo(() => useSearch ? Combobox.createItems(items, {
    getValue: item => item.value, getLabel: item => item.label,
  }) : undefined, [items, useSearch]);
  const root = {
    value: current?.disabled && !current.value ? null : current?.value ?? null,
    name, required, disabled: disabled || !items.length,
    modal: false,
    onOpenChange(open: boolean) {
      // A document.body portal is inert while an ancestor <dialog> is modal.
      if (open) setContainer(trigger.current?.closest("dialog") ?? undefined);
    },
    onValueChange(next: string | null) {
      if (next == null) return;
      if (value === undefined) setLocal(next);
      onValueChange?.(next);
    },
  };
  const control = {
    ...rest, ref: trigger, "data-density": density,
    className: ["dl-field", "dl-select", className].filter(Boolean).join(" "),
    title: title ?? current?.title ?? current?.label,
  };
  const content = <>
    <span className="dl-selection">{current?.label ?? placeholder}</span>
    <ChevronDown size={14} aria-hidden />
  </>;
  if (collection) {
    return <Combobox.Root {...root} items={collection} autoHighlight>
      <Combobox.Trigger {...control}>{content}</Combobox.Trigger>
      <Combobox.Portal container={container} className="dl-select-portal">
        <Combobox.Positioner {...placement}>
          <Combobox.Popup className="dl-popup" aria-label={rest["aria-label"] ?? t("选择选项", "Select option")}>
            <div className="dl-filter">
              <ThemedIcon kind="search" size={14} classic={<Search size={14} aria-hidden />} />
              <Combobox.Input placeholder={t("搜索选项", "Search options")} aria-label={t("搜索选项", "Search options")} />
            </div>
            <Combobox.Empty className="dl-no-matches">{t("没有匹配的选项", "No matching options")}</Combobox.Empty>
            <Combobox.List className="dl-options">
              {(item: SelectOption) => (
                <Combobox.Item key={item.value} value={item.value} disabled={item.disabled} title={item.title} className="dl-option">
                  <Combobox.ItemIndicator><Check size={14} aria-hidden /></Combobox.ItemIndicator>
                  <span>{item.label}</span>
                </Combobox.Item>
              )}
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>;
  }
  return <BaseSelect.Root {...root} items={items}>
    <BaseSelect.Trigger {...control}>{content}</BaseSelect.Trigger>
    <BaseSelect.Portal container={container} className="dl-select-portal">
      <BaseSelect.Positioner {...placement} alignItemWithTrigger={false}>
        <BaseSelect.Popup className="dl-popup">
          <BaseSelect.List className="dl-options">
            {items.map(item => (
              <BaseSelect.Item key={item.value} value={item.value} disabled={item.disabled} title={item.title} className="dl-option">
                <BaseSelect.ItemIndicator><Check size={14} aria-hidden /></BaseSelect.ItemIndicator>
                <BaseSelect.ItemText>{item.label}</BaseSelect.ItemText>
              </BaseSelect.Item>
            ))}
          </BaseSelect.List>
        </BaseSelect.Popup>
      </BaseSelect.Positioner>
    </BaseSelect.Portal>
  </BaseSelect.Root>;
}
