import type { FileNode } from "./canvasModel";

export const palette = {
  red: { label: "红色", hex: "#ff818e" }, orange: { label: "橙色", hex: "#ffb978" },
  yellow: { label: "黄色", hex: "#ebcf72" }, green: { label: "绿色", hex: "#74d5ac" },
  blue: { label: "蓝色", hex: "#8eb7ff" }, purple: { label: "紫色", hex: "#bc9bf7" },
} as const;
export type MarkColor = keyof typeof palette;
export type Marks = Record<string, { color: MarkColor; directory: boolean }>;
export const colors = Object.keys(palette) as MarkColor[];

export function isMarkMap(value: unknown): value is Marks {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.values(value).every(mark => mark && Object.hasOwn(palette, mark.color) && typeof mark.directory === "boolean");
}
export function applyMark(prev: Marks, files: FileNode[], color: MarkColor | null): Marks {
  const next = { ...prev };
  for (const f of files) {
    if (color) next[f.path] = { color, directory: f.directory };
    else delete next[f.path];
  }
  return next;
}
export function inScope(path: string, root: string) {
  const sep = /^[A-Za-z]:|^\\\\/.test(root) ? "\\" : "/";
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}
