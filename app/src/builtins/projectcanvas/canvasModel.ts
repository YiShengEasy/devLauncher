import { readWorkViews, type WorkView } from "./workViews";
import { isMarkMap, type Marks } from "./colorMarks";
export interface FileNode {
  name: string;
  path: string;
  directory: boolean;
}
export interface Point {
  x: number;
  y: number;
}
export interface CanvasLink {
  from: string;
  to: string;
  label: string;
}
export interface CanvasState {
  expanded: string[];
  references: FileNode[];
  notes: Record<string, string>;
  positions: Record<string, Point>;
  links: CanvasLink[];
}
export function fileName(path: string) {
  return (
    path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() || path
  );
}
export function initialCanvas(root: string): CanvasState {
  return { expanded: [root], references: [], notes: {}, positions: {}, links: [] };
}
export function parseCanvasState(raw: string | null, root: string): CanvasState {
  if (raw === null) return initialCanvas(root);
  const s = JSON.parse(raw);
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (
    !record(s) ||
    !Array.isArray(s.expanded) ||
    !s.expanded.every((v) => typeof v === "string") ||
    !Array.isArray(s.references) ||
    !s.references.every(
      (v) =>
        record(v) &&
        typeof v.path === "string" &&
        typeof v.directory === "boolean" &&
        typeof v.name === "string",
    ) ||
    !Array.isArray(s.links) ||
    !s.links.every(
      (v) =>
        record(v) && typeof v.from === "string" && typeof v.to === "string" && typeof v.label === "string",
    ) ||
    !record(s.notes) ||
    !Object.values(s.notes).every((v) => typeof v === "string") ||
    !record(s.positions) ||
    !Object.values(s.positions).every((v) => record(v) && Number.isFinite(v.x) && Number.isFinite(v.y))
  ) {
    throw new Error("画布记录格式无效");
  }
  return s as unknown as CanvasState;
}
export function canvasKey(root: string) {
  return "devlauncher.projectCanvas.v1:" + root;
}
export const NODE_WIDTH = 196;
export const NODE_HEIGHT = 30;
export const PAGE_SIZE = 80;
export interface PlacedNode extends FileNode, Point {
  parent?: string;
}

export function layoutCanvas(
  root: string | string[],
  state: CanvasState,
  listings: Record<string, FileNode[]>,
  limits: Record<string, number>,
) {
  const nodes: PlacedNode[] = [];
  const seen = new Set<string>();
  const roots = new Set(Array.isArray(root) ? root : [root]);
  const expanded = new Set(state.expanded);
  const occupied = new Map<number, number[]>();
  function reserve(x: number, y: number) {
    const column = Math.floor(x / NODE_WIDTH);
    const rows = occupied.get(column) ?? [];
    rows.push(y);
    occupied.set(column, rows);
  }
  function reserveVisible(path: string) {
    if (seen.has(path)) return;
    seen.add(path);
    const pos = state.positions[path];
    if (pos) reserve(pos.x, pos.y);
    if (expanded.has(path)) {
      for (const child of (listings[path] ?? []).slice(0, limits[path] || PAGE_SIZE)) reserveVisible(child.path);
    }
  }
  for (const path of roots) reserveVisible(path);
  for (const file of state.references) reserveVisible(file.path);
  seen.clear();
  function visit(file: FileNode, depth: number, start: number, parent?: string): number {
    if (seen.has(file.path) || (parent && roots.has(file.path))) return start;
    seen.add(file.path);
    const saved = state.positions[file.path];
    const x = saved?.x ?? 20 + depth * 246;
    let y = saved?.y ?? start;
    if (!saved) {
      const occupiedRows = occupied.get(Math.floor(x / NODE_WIDTH)) ?? [];
      while (occupiedRows.some((other) => Math.abs(other - y) < NODE_HEIGHT + 5)) y += 39;
      reserve(x, y);
    }
    nodes.push({ ...file, x, y, parent });
    let next = y;
    if (expanded.has(file.path)) {
      for (const child of (listings[file.path] ?? []).slice(0, limits[file.path] || PAGE_SIZE)) {
        next = visit(child, depth + 1, next, file.path);
      }
    }
    return Math.max(y + 39, next);
  }
  let next = 28;
  let rootRow = 28;
  for (const path of roots) {
    next = Math.max(next, visit({ path, name: fileName(path), directory: true }, 0, rootRow));
    rootRow += 78;
  }
  for (const file of state.references) next = visit(file, 1, next);
  return nodes;
}

const legacyWorkspaceKey = "devlauncher.projectCanvas.workspace.v2";
export const workspaceKey = "devlauncher.projectCanvas.workspace.v3";
export interface Workspace extends CanvasState {
  workViews: WorkView[];
  marks: Marks;
  roots: string[];
}
export function readWorkspace(storage: Storage): Workspace {
  const current = storage.getItem(workspaceKey);
  const raw = current ?? storage.getItem(legacyWorkspaceKey);
  if (raw !== null) {
    const state = parseCanvasState(raw, "");
    const { roots, marks = {}, workViews } = JSON.parse(raw);
    if (!isMarkMap(marks)) throw new Error("画布颜色标记格式无效");
    if (!Array.isArray(roots) || !roots.every((p) => typeof p === "string" && p.length)) {
      throw new Error("画布项目列表无效");
    }
    if (current === null) {
      // v2 saved both auto-layout and manual coordinates. Keep off-grid edits;
      // retain the original v2 record for ambiguous grid-aligned placements.
      state.positions = Object.fromEntries(Object.entries(state.positions).filter(([, p]) =>
        p.x < 20 || p.y < 28 || (p.x - 20) % 246 !== 0 || (p.y - 28) % 39 !== 0));
    }
    return { ...state, marks, workViews: readWorkViews(workViews), roots: [...new Set<string>(roots)] };
  }
  const workspace: Workspace = { ...initialCanvas(""), roots: [], marks: {}, expanded: [], workViews: [] };
  const prefix = canvasKey("");
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(prefix) || key === prefix) continue;
    const root = key.slice(prefix.length);
    const state = parseCanvasState(storage.getItem(key), root);
    workspace.roots.push(root);
    workspace.expanded.push(...state.expanded);
    workspace.references.push(...state.references);
    workspace.links.push(...state.links);
    Object.assign(workspace.notes, state.notes);
    Object.assign(workspace.positions, state.positions);
  }
  workspace.expanded = [...new Set(workspace.expanded)];
  workspace.references = [...new Map(workspace.references.map((r) => [r.path, r])).values()];
  workspace.links = [...new Map(workspace.links.map((l) => [JSON.stringify([l.from, l.to]), l])).values()];
  return workspace;
}
