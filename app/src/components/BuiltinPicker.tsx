import { t } from "../i18n";
import { Input } from "@/components/ui/controls";
import { useEffect, useId, useRef, useState } from "react";
import { Check } from "lucide-react";
import { BUILTIN_FEATURES, builtinGroupsForBinding, isBuiltinFeature, type BuiltinFeature } from "@/builtins/catalog";
import { ThemedIcon } from "@/icons/ThemedIcon";
import "./builtinPicker.css";

interface BuiltinPickerProps {
  value: BuiltinFeature;
  onChange: (feature: BuiltinFeature) => void;
}

export function BuiltinPicker({ value, onChange }: BuiltinPickerProps) {
  const name = useId();
  const selected = useRef<HTMLLabelElement>(null);
  // Keep the original choice available if the user changes their mind before saving.
  const [groups] = useState(() => builtinGroupsForBinding(value));
  const current = isBuiltinFeature(value) ? BUILTIN_FEATURES[value] : undefined;

  useEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest" });
  }, []);

  return (
    <div className="builtin-picker" role="radiogroup" aria-label={t("内置工具", "Built-in tools")}>
      <p aria-live="polite">
        {current ? <><strong>{current.name}</strong>{current.description}</> : t("请选择新的内置工具", "Select a new built-in tool")}
      </p>
      {groups.map(group => (
        <fieldset key={group.name}>
          <legend>{group.name}</legend>
          {group.features.map(feature => {
            const tool = BUILTIN_FEATURES[feature];
            const checked = value === feature;
            return (
              <label key={feature} title={tool.description} ref={checked ? selected : null}>
                <Input density="plain"
                  type="radio"
                  className="sr-only"
                  name={name}
                  value={feature}
                  checked={checked}
                  onChange={() => onChange(feature)}
                />
                <span>
                  <ThemedIcon kind={feature} size={19} />
                  {tool.name}
                  {checked && <Check size={16} aria-hidden="true" />}
                </span>
              </label>
            );
          })}
        </fieldset>
      ))}
    </div>
  );
}
