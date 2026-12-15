import { lazy, type ComponentType } from "react";
import { BUILTIN_FEATURES, type BuiltinFeature } from "./catalog";
import type { BuiltinManifest } from "./types";

export interface BuiltinPlugin {
  manifest: BuiltinManifest;
  App: ComponentType;
}

// Keep view components out of the shared catalog used by bindings and search.
const workbench = lazy(() => import("@/operations/OperationsApp").then(m => ({ default: m.OperationsApp })));
const apps: Record<BuiltinFeature, ComponentType> = {
  filehub: lazy(() => import("./filehub/App")),
  operations: workbench,
  projecttasks: workbench,
  terminal: lazy(() => import("./terminal/App").then(m => ({ default: m.TerminalApp }))),
  screenshot: lazy(() => import("./screenshot/App").then(m => ({ default: m.ScreenshotApp }))),
  screenrecord: lazy(() => import("./screenrecord/App")),
  screenshotai: lazy(() => import("./screenshotai/App").then(m => ({ default: m.ScreenshotAiApp }))),
  clipboard: lazy(() => import("./clipboard/App").then(m => ({ default: m.ClipboardApp }))),
  quickmemory: lazy(() => import("./quickmemory/App").then(m => ({ default: m.QuickMemoryApp }))),
  json: lazy(() => import("./json/App").then(m => ({ default: m.JsonHelperApp }))),
  codexremote: lazy(() => import("./codexremote/App")),
  remotedesk: lazy(() => import("./remotedesk/App").then(m => ({ default: m.RemoteDeskApp }))),
  webaccounts: lazy(() => import("./webaccounts/App").then(m => ({ default: m.WebAccountsApp }))),
  totp: lazy(() => import("./totp/App").then(m => ({ default: m.TotpApp }))),
};

export const BUILTIN_REGISTRY: BuiltinPlugin[] = (Object.keys(BUILTIN_FEATURES) as BuiltinFeature[]).map(
  id => ({ manifest: BUILTIN_FEATURES[id], App: apps[id] }),
);

export function findPlugin(id: string): BuiltinPlugin | undefined {
  return BUILTIN_REGISTRY.find(p => p.manifest.id === id);
}
