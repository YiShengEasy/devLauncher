import type { FileNode } from "./canvasModel";

export interface BrowserSelection {
  paths: string[];
  anchor: string;
}

export function selectBrowserRow(
  selection: BrowserSelection, path: string, rows: FileNode[], extend: boolean, toggle: boolean,
): BrowserSelection {
  if (extend && selection.anchor) {
    const start = rows.findIndex(row => row.path === selection.anchor);
    const end = rows.findIndex(row => row.path === path);
    if (start >= 0 && end >= 0) {
      const range = rows.slice(Math.min(start, end), Math.max(start, end) + 1).map(row => row.path);
      return { paths: toggle ? [...new Set([...selection.paths, ...range])] : range, anchor: selection.anchor };
    }
  }
  if (toggle) {
    const paths = selection.paths.includes(path)
      ? selection.paths.filter(item => item !== path)
      : [...selection.paths, path];
    return { paths, anchor: path };
  }
  return { paths: [path], anchor: path };
}
