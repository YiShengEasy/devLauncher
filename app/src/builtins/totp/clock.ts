import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

export interface CodeBatch {
  step: number;
  codes: Record<string, string>;
}

const stepAt = (now: number) => Math.floor(now / 30_000);

export async function copyCurrentCode(batch: CodeBatch | null, id: string) {
  if (!batch || batch.step !== stepAt(Date.now())) return false;
  const text = batch.codes[id];
  if (!text || !/^\d{6}$/.test(text)) return false;
  await invoke("set_clipboard_text", { text, suppressHistory: true });
  return true;
}

export function watchCodes(
  generate: (step: number) => Promise<Record<string, string>>,
  setBatch: (batch: CodeBatch | null) => void,
  setRemaining: (seconds: number) => void,
) {
  const nativeWindow = getCurrentWindow();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeStep: number | undefined;
  let generation = 0;
  let visibilityCheck = 0;
  let disposed = false;

  function pause() {
    clearTimeout(timer);
    generation++;
    activeStep = undefined;
    setBatch(null);
  }

  function tick() {
    if (document.hidden) return pause();
    const now = Date.now();
    const step = stepAt(now);
    setRemaining(30 - Math.floor(now / 1000) % 30);
    // The countdown changes each second, but all tokens share one 30s interval.
    if (step !== activeStep) {
      activeStep = step;
      const request = ++generation;
      setBatch(null);
      void generate(step).then(codes => {
        if (request === generation && stepAt(Date.now()) === step && !document.hidden) {
          setBatch({ step, codes });
        }
      });
    }
    clearTimeout(timer);
    timer = setTimeout(tick, 1000 - now % 1000);
  }

  async function syncVisibility() {
    if (disposed) return;
    const check = ++visibilityCheck;
    if (document.hidden) return pause();
    // A hidden Tauri window can still have a visible document at startup.
    const [shown, minimized] = await Promise.all([
      nativeWindow.isVisible(), nativeWindow.isMinimized(),
    ]).catch(() => [document.hasFocus(), false]);
    if (check !== visibilityCheck) return;
    if (shown && !minimized) tick();
    else pause();
  }

  document.addEventListener("visibilitychange", syncVisibility);
  const unlisten = nativeWindow.onFocusChanged(syncVisibility).catch(() => undefined);
  window.addEventListener("focus", syncVisibility);
  window.addEventListener("blur", syncVisibility);
  setBatch(null);
  void syncVisibility();
  return () => {
    disposed = true;
    visibilityCheck++;
    generation++;
    clearTimeout(timer);
    void unlisten.then(stop => stop?.());
    document.removeEventListener("visibilitychange", syncVisibility);
    window.removeEventListener("focus", syncVisibility);
    window.removeEventListener("blur", syncVisibility);
  };
}
