import { t as trUi } from "../i18n";
import { manifest as filehub } from "./filehub/manifest";
import { manifest as clipboard } from "./clipboard/manifest";
import { manifest as json } from "./json/manifest";
import { manifest as operations } from "./operations/manifest";
import { manifest as projecttasks } from "./projecttasks/manifest";
import { manifest as quickmemory } from "./quickmemory/manifest";
import { manifest as remotedesk } from "./remotedesk/manifest";
import { manifest as screenrecord } from "./screenrecord/manifest";
import { manifest as screenshot } from "./screenshot/manifest";
import { manifest as screenshotai } from "./screenshotai/manifest";
import { manifest as terminal } from "./terminal/manifest";
import { manifest as totp } from "./totp/manifest";
import { manifest as webaccounts } from "./webaccounts/manifest";
import type { BuiltinManifest } from "./types";

// Stable binding IDs are separate from the labels and order used for browsing.
export const BUILTIN_FEATURES = {
  operations, projecttasks, terminal,
  screenshot, screenrecord, screenshotai,
  clipboard, filehub, quickmemory, json,
  remotedesk, webaccounts, totp,
} satisfies Record<string, BuiltinManifest>;

export type BuiltinFeature = keyof typeof BUILTIN_FEATURES;

// Preserve stored IDs for existing shortcuts and workflows.
export type BoundFeature = BuiltinFeature | "codexremote";
export function catalogFeature(feature: BoundFeature): BuiltinFeature {
  return feature === "codexremote" ? "remotedesk" : feature;
}

// Stored bindings can refer to tools that are no longer registered.
export function isBuiltinFeature(feature: string): feature is BuiltinFeature {
  return Object.hasOwn(BUILTIN_FEATURES, feature);
}

const groups: readonly { name: string; features: readonly BuiltinFeature[] }[] = [
  { name: trUi("项目开发", "Development"), features: ["operations", "projecttasks", "terminal"] },
  { name: trUi("截图与录屏", "Screen capture"), features: ["screenshot", "screenrecord", "screenshotai"] },
  { name: trUi("日常工具", "Utilities"), features: ["clipboard", "filehub", "quickmemory", "json"] },
  { name: trUi("远程与账号", "Remote access & accounts"), features: ["remotedesk", "webaccounts", "totp"] },
];

// Secondary views remain searchable and routable. Only offer one in the
// binding editor when the shortcut being edited already points to it.
const secondary = new Set<BuiltinFeature>(["projecttasks", "screenshotai", "webaccounts"]);

export function builtinGroupsForBinding(saved?: BuiltinFeature) {
  return groups.map(({ name, features }) => ({
    name,
    features: features.filter(id => id === saved || !secondary.has(id)),
  }));
}

export const BUILTIN_GROUPS = builtinGroupsForBinding();

export const QUICK_BUILTINS: readonly BuiltinFeature[] = [
  "operations", "screenshot", "clipboard", "filehub", "remotedesk",
];
