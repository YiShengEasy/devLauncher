import type { IslandPreferences } from "../islandPreferences";

// The dock's click action is independent of its hover destination. Only the
// original resource shortcuts open an inline shelf on click.
export const previews = {
  clips:    { kind: "clipboard",   click: "shelf" },
  files:    { kind: "filehub",     click: "shelf" },
  recent:   { kind: "recent",      click: "shelf" },
  saved:    { kind: "saved",       click: "shelf" },
  projects: { kind: "operations",  click: "launch" },
  tokens:   { kind: "totp",        click: "launch" },
  commands: { kind: "quickmemory", click: "launch" },
  devices:  { kind: "codexremote", click: "launch" },
} as const;

export type IslandView = keyof typeof previews;
const views = new Map<string, IslandView>(
  (Object.keys(previews) as IslandView[]).map(view => [previews[view].kind, view]),
);

export function previewFor(kind: string, remote: boolean) {
  const view = views.get(kind);
  return view === "devices" && !remote ? undefined : view;
}

export function previewAvailable(view: IslandView, prefs: IslandPreferences, fromHeader = false) {
  if (view === "recent" || view === "saved") return true;
  if (view === "devices" && fromHeader) return prefs.remote;
  return prefs.items.some(item => previewFor(item.kind, prefs.remote) === view);
}

export function previewHeight(view: IslandView) {
  return view === "files" ? 334 : 303;
}

export function canPinPreview(view: IslandView) {
  return view !== "tokens";
}
