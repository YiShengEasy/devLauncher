import { t as trUi } from "../../i18n";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

type Console = {
  cols: number;
  rows: number;
  write: (value: string | Uint8Array) => void;
  focus: () => void;
};

export function connectConsole(term: Console, sessionId: string) {
  let disposed = false;
  let subscribed = false;
  let active = false;
  let dirty = false;
  let pending: Promise<void> | undefined;
  let exited = false;

  function failure(error: unknown) {
    if (!disposed) term.write(trUi(`\r\n\x1b[31m[终端启动失败] ${error}，按回车重试\x1b[0m\r\n`, `\r\n\x1b[31m[Terminal failed to start] ${error}. Press Enter to retry.\x1b[0m\r\n`));
  }

  async function flush() {
    do {
      dirty = false;
      exited = false;
      try {
        await invoke("terminal_ready", { sessionId, cols: term.cols, rows: term.rows });
        active = !exited;
      } catch (error) {
        active = false;
        failure(error);
      }
    } while (dirty && !disposed);
    pending = undefined;
  }

  function wake() {
    if (disposed || !subscribed) return;
    if (pending) dirty = true;
    else pending = flush();
  }

  // An exit, command event or early output can occur before spawn resolves.
  // Mount is also a wake-up, closing the gap before these listeners existed.
  const listeners = [
    listen<string>(`terminal-data-${sessionId}`, ({ payload }) => {
      if (!disposed) term.write(Uint8Array.from(atob(payload), c => c.charCodeAt(0)));
    }),
    listen(`terminal-exit-${sessionId}`, () => {
      if (disposed) return;
      exited = true;
      active = false;
      term.write(trUi("\r\n\x1b[90m[进程已退出] 按回车重新打开终端\x1b[0m\r\n", "\r\n\x1b[90m[Process exited] Press Enter to reopen.\x1b[0m\r\n"));
    }),
    listen("terminal-commands-ready", wake),
  ];
  const registration = Promise.all(listeners).then(() => {
    if (disposed) return;
    subscribed = true;
    wake();
  }).catch(failure);

  function onFocus() {
    term.focus();
    if (!active && !pending) wake();
  }
  window.addEventListener("focus", onFocus);
  return {
    async input(data: string) {
      if (!subscribed) await registration;
      if (disposed || !subscribed) return;
      if (!active && !pending) {
        if (data === "\r") wake();
        return;
      }
      if (!active) await pending;
      if (disposed || !active) return;
      const bytes = new TextEncoder().encode(data);
      const encoded = btoa(Array.from(bytes, b => String.fromCharCode(b)).join(""));
      await invoke("terminal_write", { sessionId, data: encoded }).catch(console.error);
    },
    dispose() {
      disposed = true;
      window.removeEventListener("focus", onFocus);
      for (const listener of listeners) void listener.then(stop => stop()).catch(console.error);
      // Defer teardown until an in-flight spawn has actually registered its PTY.
      if (subscribed) void Promise.resolve(pending).then(() => invoke("terminal_kill", { sessionId })).catch(console.error);
    },
  };
}
