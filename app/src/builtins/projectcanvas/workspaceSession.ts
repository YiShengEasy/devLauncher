import type { Point } from "./canvasModel";

export const sessionKey = "devlauncher.canvas.session.v1";
export type LibraryPage = "recent" | "notes" | "history" | "browser";
export interface WorkspaceSession {
  workViewId: string;
  library: LibraryPage | null;
  scope: string;
  view: "map" | "all" | "marked";
  camera: Point & { zoom: number };
  mapCamera: Point & { zoom: number };
  selection: string[];
  recent: string[];
  previewPath: string;
  details: boolean;
  sidebar: boolean;
  limits: Record<string, number>;
}
export function readSession(root: string): WorkspaceSession {
  const defaults: WorkspaceSession = { workViewId: "", library: null, scope:"", view:"map", mapCamera: { x: 0, y: 0, zoom: 1 }, camera: { x: 0, y: 0, zoom: 1 }, selection: root ? [root] : [], recent: [], previewPath: "", details: false, sidebar: true, limits: {} };
  try {
    const value = JSON.parse(localStorage.getItem(sessionKey) || "null");
    if (!value || typeof value !== "object") return defaults;
    const readCamera = (c: WorkspaceSession["camera"] | undefined) => c && Number.isFinite(c.x) && Number.isFinite(c.y) &&
      c.zoom >= 0.01 && c.zoom <= 64 ? c : defaults.camera;
    const paths = (v: unknown): v is string[] => Array.isArray(v) && v.every(p => typeof p === "string");
    return {
      workViewId: typeof value.workViewId === "string" ? value.workViewId : "",
      library: ["recent", "notes", "history", "browser"].includes(value.library) ? value.library : null,
      scope: typeof value.scope === "string" ? value.scope : "",
      view: value.view === "all" || value.view === "marked" ? value.view : "map",
      camera: value.view !== "map" && !value.mapCamera ? defaults.camera : readCamera(value.camera),
      mapCamera: readCamera(value.mapCamera ?? value.camera),
      selection: paths(value.selection) ? value.selection : defaults.selection,
      recent: paths(value.recent) ? value.recent.slice(0, 10) : [],
      previewPath: typeof value.previewPath === "string" ? value.previewPath : "",
      details: value.details === true,
      sidebar: typeof value.sidebar === "boolean" ? value.sidebar : true,
      limits: Object.fromEntries(Object.entries(value.limits ?? {}).filter(([,v]) => typeof v === "number" && Number.isSafeInteger(v) && v > 0)) as Record<string, number>,
    };
  } catch { return defaults; }
}

// The longest containing root owns a result when projects are nested.
export function ancestors(path: string, roots: string[]) {
  const under = (root: string) => path === root || path.startsWith(root.replace(/[\\/]+$/, "") + (root.includes("\\") ? "\\" : "/"));
  const root = roots.filter(under).sort((a, b) => b.length - a.length)[0];
  if (!root || path === root) return [];
  const folders = [root];
  for (let i = root.length + 1; i < path.length; i++) {
    if (path[i] === "/" || (root.includes("\\") && path[i] === "\\")) folders.push(path.slice(0, i));
  }
  return folders;
}
