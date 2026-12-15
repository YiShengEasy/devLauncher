import { TramFront, Bell, NotebookTabs, Waypoints, AppWindow, Database, List, Folder, Clock3, Terminal, Cpu, Globe, Boxes } from "lucide-react";
export const PROJECT_ICONS = { train: TramFront, bell: Bell, notebook: NotebookTabs, network: Waypoints, window: AppWindow, database: Database, queue: List, folder: Folder, clock: Clock3, terminal: Terminal, cpu: Cpu, globe: Globe, boxes: Boxes };
export function ProjectIcon({ project: { icon = "boxes", color }, small = false }: { project: { icon?: string; color: string }; small?: boolean }) {
  const Icon = PROJECT_ICONS[icon as keyof typeof PROJECT_ICONS] ?? Boxes;
  return <span className={`ops-app-icon ${color} ${small ? "small" : ""}`}><Icon size={small ? 38 : 53} strokeWidth={2.6} aria-hidden="true" /></span>;
}
