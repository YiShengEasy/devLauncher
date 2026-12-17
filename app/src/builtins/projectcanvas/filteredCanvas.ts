import { fileName, type FileNode, type PlacedNode } from "./canvasModel";
import { inScope, type MarkColor, type Marks } from "./colorMarks";

export interface FilteredNode extends PlacedNode {
  contextOnly?: boolean;
}

function parentPath(path: string) {
  const windows = /^[A-Za-z]:|^\\\\/.test(path);
  const i = path.lastIndexOf(windows ? "\\" : "/");
  if (i < 0 || i === path.length - 1) return "";
  if (i === 0 || (windows && i === 2 && path[1] === ":")) return path.slice(0, i + 1);
  return path.slice(0, i);
}

// Only matching files are actionable. A project label anchors otherwise detached matches.
export function filteredCanvas(
  view: "all" | "marked", entries: FileNode[], roots: string[], marks: Marks,
  query: string, color: MarkColor | "", collapsed: ReadonlySet<string>,
) {
  const candidates = view === "all" ? entries : Object.entries(marks)
    .filter(([path, mark]) => (!color || mark.color === color) && roots.some(root => inScope(path, root)))
    .map(([path, mark]) => ({ path, name: fileName(path), directory: mark.directory }));
  const needle = query.trim().toLocaleLowerCase();
  const files = new Map<string, FileNode>();
  for (const file of candidates) {
    if (!needle || file.path.toLocaleLowerCase().includes(needle)) files.set(file.path, file);
  }
  const count = files.size;
  const anchors = new Set(roots);
  const context = new Set<string>();
  const children = new Map<string, FileNode[]>();
  const top: FileNode[] = [];
  for (const file of files.values()) {
    if (anchors.has(file.path)) continue;
    let parent = parentPath(file.path);
    while (parent && !files.has(parent) && !anchors.has(parent)) parent = parentPath(parent);
    if (parent) {
      if (!files.has(parent)) context.add(parent);
      const siblings = children.get(parent);
      if (siblings) siblings.push(file);
      else children.set(parent, [file]);
    } else top.push(file);
  }
  const groups = roots.flatMap(path => files.get(path) ??
    (context.has(path) ? [{ path, name: fileName(path), directory: true }] : []));
  const priority = new Set<string>();
  for (const path of Object.keys(marks)) {
    if (!files.has(path)) continue;
    let branch = path;
    while (branch && !priority.has(branch)) {
      priority.add(branch);
      if (anchors.has(branch)) break;
      branch = parentPath(branch);
    }
  }
  function compare(a: FileNode, b: FileNode) {
    return Number(!!marks[b.path]) - Number(!!marks[a.path]) ||
      Number(priority.has(b.path)) - Number(priority.has(a.path)) ||
      Number(b.directory) - Number(a.directory) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }
  const nodes: FilteredNode[] = [];
  let row = 0;
  function place(file: FileNode, depth: number, parent?: string) {
    nodes.push({ ...file, parent, x: 20 + depth * 246, y: 28 + row * 39, contextOnly: context.has(file.path) });
    const branch = children.get(file.path);
    if (branch && !collapsed.has(file.path)) {
      for (const child of branch.sort(compare)) place(child, depth + 1, file.path);
    } else row++;
  }
  if (view === "all") groups.sort((a, b) => Number(priority.has(b.path)) - Number(priority.has(a.path)));
  for (const file of [...groups, ...top.sort(compare)]) {
    place(file, 0);
    row++;
  }
  return { nodes, count, children };
}
