import { invoke } from "@tauri-apps/api/core";
import { useKeyboardStore } from "@/store/useKeyboardStore";
import type { Action, AppAction } from "@/types/actions";

export function websiteOrigin(target: string): string | null {
  try {
    const url = new URL(target.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

export function appIconTarget({ target, args }: AppAction): string | undefined {
  if (target.trim() !== "open" && target.trim() !== "/usr/bin/open") return target;
  const index = args?.findIndex(arg => arg === "-a" || arg === "-b") ?? -1;
  return index < 0 ? undefined : args?.[index + 1];
}

// Other HTTP sites use the WebView's direct image fallback.
export function supportsSiteCache(origin: string) {
  return origin.startsWith("https://") || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
}

const pending = new Set<string>();
const retryAfter = new Map<string, number>();

async function lookup(keys: Set<string>, kind: "app" | "url") {
  const ids = [...keys].filter(key => !pending.has(key) && (retryAfter.get(key) ?? 0) <= Date.now());
  if (!ids.length) return;
  ids.forEach(id => pending.add(id));
  const store = useKeyboardStore.getState();
  try {
    if (kind === "app") {
      store.setAppIcons(await invoke<Record<string, string>>("extract_app_icons", { targets: ids }));
    } else {
      const requests = ids.map(origin => ({ origin }));
      const cached = await invoke<Record<string, string>>("get_cached_favicons", { requests });
      if (Object.keys(cached).length) store.setFavicons(cached);
      const missing = requests.filter(({ origin }) => !cached[origin]);
      if (missing.length) {
        const fresh = await invoke<Record<string, string>>("refresh_favicons", { requests: missing });
        if (Object.keys(fresh).length) store.setFavicons(fresh);
      }
    }
  } catch (error) {
    console.warn("Action icon lookup failed", error);
  } finally {
    const state = useKeyboardStore.getState();
    const icons = kind === "app" ? state.appIcons : state.favicons;
    for (const id of ids) {
      pending.delete(id);
      if (!icons[id]) retryAfter.set(id, Date.now() + 60_000);
      else retryAfter.delete(id);
    }
  }
}

/** Batch missing artwork on binding changes, independent of pointer movement and skin. */
export function loadActionImages(actions: (Action | undefined | null)[]) {
  const { appIcons, favicons } = useKeyboardStore.getState();
  const paths = new Set<string>();
  const origins = new Set<string>();
  for (const action of actions) {
    if (!action || action.icon) continue;
    if (action.type === "app") {
      const target = appIconTarget(action);
      if (target && !appIcons[target]) paths.add(target);
    }
    if (action.type === "url") {
      const origin = websiteOrigin(action.target);
      if (origin && supportsSiteCache(origin) && !favicons[origin]) origins.add(origin);
    }
  }
  if (paths.size) void lookup(paths, "app");
  if (origins.size) void lookup(origins, "url");
}
