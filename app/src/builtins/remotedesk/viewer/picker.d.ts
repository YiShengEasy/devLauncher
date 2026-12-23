export function openPicker(trigger: HTMLButtonElement, config: {
  title: string;
  closeLabel: string;
  value: string;
  options: readonly { value: string; label: string; disabled?: boolean; detail?: string }[];
  onValueChange: (value: string) => void;
}): () => void;
