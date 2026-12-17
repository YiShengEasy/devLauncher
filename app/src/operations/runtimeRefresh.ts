import { getCurrentWindow } from "@tauri-apps/api/window";

// A hidden Tauri webview can report a visible document. Verify the native
// window before requesting all projects' process, port and service probes.
export function runtimeRefresh(refresh: (full: boolean) => Promise<void>) {
  const native = getCurrentWindow();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let pending = false;
  let dirty = false;
  let full = true;
  let suspended = false;
  let scheduled = false;

  async function run() {
    scheduled = false;
    if (stopped || document.hidden || pending) return;
    pending = true;
    dirty = false;
    let visible = false;
    try {
      const [shown, minimized] = await Promise.all([native.isVisible(), native.isMinimized()])
        .catch(() => [true, false]);
      suspended = !shown || minimized;
      if (stopped || document.hidden || suspended) return;
      visible = true;
      const reloadCatalog = full;
      full = false;
      await refresh(reloadCatalog);
    } finally {
      pending = false;
      if (!stopped && !document.hidden) {
        if (dirty) schedule(false, 80);
        else if (visible) timer = setTimeout(run, document.hasFocus() ? 4000 : 15000);
      }
    }
  }

  function schedule(reloadCatalog: boolean, delay: number) {
    if (stopped) return;
    full ||= reloadCatalog;
    if (document.hidden) {
      clearTimeout(timer);
      scheduled = false;
      return;
    }
    // Bound the wait even when a workflow emits events continuously.
    if (scheduled) return;
    clearTimeout(timer);
    if (pending) dirty = true;
    else {
      scheduled = true;
      timer = setTimeout(run, delay);
    }
  }

  const sync = () => schedule(true, 60);
  const blur = () => schedule(false, 100);
  const activity = () => { if (!suspended) schedule(false, 150); };
  document.addEventListener("visibilitychange", sync);
  window.addEventListener("focus", sync);
  window.addEventListener("blur", blur);
  schedule(true, 0);
  return {
    sync, activity,
    stop() {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", blur);
    },
  };
}
