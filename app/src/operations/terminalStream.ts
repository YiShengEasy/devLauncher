import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { planTerminalChunk } from "@/components/workflowTerminal";

interface Chunk { offset: number; data: string }
interface Snapshot extends Chunk { active: boolean }

export function subscribeTerminal(sessionId: string, receive: (bytes: Uint8Array) => void,
  active: (value: boolean) => void, onError: () => void) {
  let closed = false;
  let exited = false;
  let offset = 0;
  let syncing = true;
  const pending: Chunk[] = [];
  const stops: UnlistenFn[] = [];
  const append = (chunk: Chunk) => {
    const bytes = Uint8Array.from(atob(chunk.data), c => c.charCodeAt(0));
    const plan = planTerminalChunk(offset, chunk.offset, bytes.length);
    if (plan.gap) return false;
    offset = plan.nextOffset;
    if (plan.skipBytes < bytes.length) receive(bytes.subarray(plan.skipBytes));
    return true;
  };
  const sync = async () => {
    syncing = true;
    try {
      const result = await invoke<Snapshot>("terminal_snapshot", { sessionId });
      if (closed) return;
      append({ data: result.data, offset: 0 });
      active(result.active && !exited);
    } catch { if (!closed) onError(); }
    if (closed) return;
    syncing = false;
    for (const chunk of pending.splice(0).sort((a, b) => a.offset - b.offset)) {
      if (!append(chunk)) onError();
    }
  };
  const register = async (subscription: Promise<UnlistenFn>) => {
    try {
      const stop = await subscription;
      if (closed) stop();
      else stops.push(stop);
    } catch { if (!closed) onError(); }
  };
  // Register first. Bytes that also arrive in the initial snapshot are skipped.
  void Promise.all([
    register(listen<Chunk>("terminal-data-v2-" + sessionId, ({ payload }) => {
      if (closed) return;
      if (syncing) pending.push(payload);
      else if (!append(payload)) { pending.push(payload); void sync(); }
    })),
    register(listen("terminal-exit-" + sessionId, () => {
      exited = true;
      if (!closed) active(false);
    })),
  ]).then(() => { if (!closed) void sync(); });
  return () => {
    closed = true;
    for (const stop of stops) stop();
  };
}
