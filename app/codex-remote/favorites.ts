import { useEffect, useState } from "react";
import type { Snapshot } from "./api";

// Only persist opaque pin keys, never local paths, message content or device secrets.
async function pinFor(host: string, path: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(host + "\n" + path));
  return "codex-remote.star." + Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
}

export function useFavorites(state?: Snapshot) {
  const [stars, setStars] = useState<string[]>([]);
  const [pins, setPins] = useState<Map<string, string>>(new Map());
  const signature = JSON.stringify([state?.host, state?.projects.map(p => p.cwd)]);
  useEffect(() => {
    let canceled = false;
    if (state && window.isSecureContext) {
      Promise.all(state.projects.map(async p => [p.cwd, await pinFor(state.host, p.cwd)] as const)).then(rows => {
        if (canceled) return;
        setPins(new Map(rows));
        setStars(rows.filter(([, key]) => localStorage.getItem(key) === "1").map(([cwd]) => cwd));
      }).catch(() => { /* Storage can be unavailable in private windows. */ });
    }
    return () => { canceled = true; };
  }, [signature]);

  function toggle(cwd: string) {
    const key = pins.get(cwd);
    const starred = stars.includes(cwd);
    setStars(starred ? stars.filter(path => path !== cwd) : [...stars, cwd]);
    try {
      if (key && starred) localStorage.removeItem(key);
      if (key && !starred) localStorage.setItem(key, "1");
    } catch { /* Use only in-memory preferences when storage is disabled. */ }
  }
  return { stars, toggle };
}
