import { BuiltinToolIcon } from "@/icons";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { isBuiltinFeature } from "@/builtins/catalog";
import type { BuiltinFeature } from "@/types/actions";

interface BuiltinIconProps {
  feature: BuiltinFeature;
  size?: number;
  title?: string;
}

export function BuiltinIcon({ feature, size = 20, title }: BuiltinIconProps) {
  if (!isBuiltinFeature(feature)) return <BuiltinToolIcon size={size} title={title} decorative={!title} />;
  return <ThemedIcon kind={feature} size={size} title={title} />;
}
