import type { PlacedNode } from "./canvasModel";

export interface WorkView {
  id: string;
  name: string;
  nodes: PlacedNode[];
}

export function captureNodes(selection: PlacedNode[]): PlacedNode[] {
  const paths = new Set(selection.map(n => n.path));
  return selection.map(({ path, name, directory, x, y, parent }) => ({
    path, name, directory, x, y, parent: parent && paths.has(parent) ? parent : undefined,
  }));
}

export function readWorkViews(value: unknown): WorkView[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(v =>
    v && typeof v.id === "string" && v.id && typeof v.name === "string" && v.name.trim() &&
    Array.isArray(v.nodes) && v.nodes.length && v.nodes.every((n: PlacedNode) => n &&
      typeof n.path === "string" && n.path && typeof n.name === "string" && typeof n.directory === "boolean" &&
      Number.isFinite(n.x) && Number.isFinite(n.y) && (n.parent === undefined || typeof n.parent === "string")) &&
    new Set(v.nodes.map((n: PlacedNode) => n.path)).size === v.nodes.length
  ) || new Set(value.map(v => v.id)).size !== value.length) throw new Error("工作视图记录格式无效");
  return value;
}
