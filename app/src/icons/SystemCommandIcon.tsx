import {
  Calculator, ChartNoAxesColumn, FolderOpen, LockKeyhole, Moon, NotepadText,
  Power, RotateCw, type LucideIcon,
} from "lucide-react";
import type { SystemCommand } from "@/types/actions";

const commands: Record<SystemCommand, LucideIcon> = {
  calculator: Calculator,
  notepad: NotepadText,
  explorer: FolderOpen,
  taskmanager: ChartNoAxesColumn,
  lock: LockKeyhole,
  sleep: Moon,
  shutdown: Power,
  restart: RotateCw,
};

export function SystemCommandIcon({ command, size }: { command: SystemCommand; size: number }) {
  const Icon = commands[command];
  return <Icon className="launcher-icon" size={size} strokeWidth={1.9} color="var(--glyph-blue, #a8d5ff)" aria-hidden />;
}
