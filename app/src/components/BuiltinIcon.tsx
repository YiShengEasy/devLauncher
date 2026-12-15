import { BUILTIN_ICON_COMPONENTS, BuiltinToolIcon } from "@/icons";
import { isBuiltinFeature } from "@/builtins/catalog";
import type { BuiltinFeature } from "@/types/actions";

interface BuiltinIconProps {
  feature: BuiltinFeature;
  size?: number;
  title?: string;
}

export function BuiltinIcon({ feature, size = 20, title }: BuiltinIconProps) {
  const Icon = isBuiltinFeature(feature) ? BUILTIN_ICON_COMPONENTS[feature] : BuiltinToolIcon;
  return <Icon size={size} title={title} decorative={!title} />;
}
