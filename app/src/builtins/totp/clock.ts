import { t as trUi } from "../../i18n";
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
  generate: (() => Promise<CodeBatch>) | null,
  setBatch: (batch: CodeBatch | null) => void,
  setRemaining: (seconds: number) => void,
  onError: (message: string) => void,
  onHidden: () => void,
) {
  const nativeWindow = getCurrentWindow();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeStep: number | undefined;
  let generation = 0;
  let pending = false;
  let failed = false;
  let visibilityCheck = 0;
  let disposed = false;

  function pause() {
    clearTimeout(timer);
    generation++;
    activeStep = undefined;
    pending = false;
    setBatch(null);
    onHidden();
  }

  function tick() {
    if (document.hidden) return pause();
    if (!generate || failed) return;
    const now = Date.now();
    const step = stepAt(now);
    setRemaining(30 - Math.floor(now / 1000) % 30);
    // The countdown changes each second, but all tokens share one 30s interval.
    if (step !== activeStep && !pending) {
      pending = true;
      const request = ++generation;
      setBatch(null);
      void generate().then(batch => {
        if (request !== generation || document.hidden) return;
        pending = false;
        const current = stepAt(Date.now());
        if (current !== batch.step) {
          // A delayed response can outlive a time step. Never relabel an old code.
          if (current === step) throw new Error(trUi("验证码时间不同步，请检查系统时间", "Codes out of sync. Check the system clock."));
          return;
        }
        activeStep = current;
        setBatch(batch);
      }).catch(reason => {
        if (request !== generation || document.hidden) return;
        clearTimeout(timer);
        failed = true;
        onError(String(reason));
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
