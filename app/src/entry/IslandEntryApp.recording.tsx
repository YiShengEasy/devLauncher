import { t as tr } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Square } from "lucide-react";
import { Button } from "@/components/ui/controls";
import { clock, type Recording } from "@/builtins/screenrecord/model";

type Sample = Pick<Recording, "phase" | "elapsedMs"> & { received: number };

export function recordingTime(sample: Sample, now = performance.now()) {
  const elapsed = sample.elapsedMs + (sample.phase === "recording" ? Math.max(0, now - sample.received) : 0);
  return clock(elapsed).replace(/^00:/, "");
}

// Listen even when collapsed so the red dot reflects recordings started from the
// tray. Never poll for time or retain a file path. Events win over late IPC replies.
export function watchRecording(render: (sample: Sample) => void, stopFailed: () => void) {
  let generation = 0;
  let disposed = false;
  let stopping = false;

  function receive(status: Recording) {
    if (disposed || !status?.phase) return;
    generation++;
    render({ phase: status.phase, elapsedMs: status.elapsedMs, received: performance.now() });
  }

  async function sync() {
    if (disposed || document.hidden) return;
    const ticket = ++generation;
    try {
      const status = await invoke<Recording>("screenrecord_status");
      if (ticket === generation) receive(status);
    } catch { /* Hosts without recording still support all other shortcuts. */ }
  }

  const unlisten = listen<Recording>("screenrecord-status", event => receive(event.payload))
    .catch(() => undefined);
  void unlisten.then(sync);
  document.addEventListener("visibilitychange", sync);
  return {
    async stop() {
      if (disposed || stopping) return;
      stopping = true;
      const ticket = ++generation;
      try {
        const status = await invoke<Recording>("screenrecord_stop");
        if (ticket === generation) receive(status);
      } catch {
        if (!disposed && ticket === generation) {
          stopFailed();
          void sync();
        }
      } finally {
        stopping = false;
      }
    },
    dispose() {
      disposed = true;
      generation++;
      document.removeEventListener("visibilitychange", sync);
      void unlisten.then(stop => stop?.());
    },
  };
}

export function useIslandRecording() {
  const [sample, setSample] = useState<Sample>();
  const [failed, setFailed] = useState(false);
  const watcher = useRef<ReturnType<typeof watchRecording> | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    const api = watchRecording(setSample, () => setFailed(true));
    watcher.current = api;
    return () => api.dispose();
  }, []);
  useEffect(() => {
    if (!failed) return;
    const timer = setTimeout(() => setFailed(false), 2500);
    return () => clearTimeout(timer);
  }, [failed]);
  const active = sample?.phase === "starting" || sample?.phase === "recording" || sample?.phase === "stopping";
  return { sample: active ? sample : undefined, failed, stop: () => void watcher.current?.stop() };
}

export function RecordingControl({ sample, stop, failed }: ReturnType<typeof useIslandRecording>) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (sample?.phase !== "recording") return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const sync = () => {
      clearInterval(timer);
      if (!document.hidden) timer = setInterval(() => tick(n => n + 1), 1000);
    };
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [sample?.phase]);

  if (!sample) return null;
  const saving = sample.phase === "stopping";
  const title = saving ? tr("正在保存录屏", "Saving recording") : failed ? tr("停止失败，点击重试", "Stop failed. Click to retry") : tr("停止录屏并保存", "Stop and save recording");
  return <Button variant="plain" className="island-recording-stop" title={title} aria-label={title}
    disabled={saving} onClick={stop}>
    {!saving && <Square size={10} fill="currentColor" aria-hidden />}
    {saving ? tr("保存中", "Saving") : failed ? tr("停止失败", "Stop failed") : sample.phase === "starting" ? tr("准备中", "Preparing") : recordingTime(sample)}
  </Button>;
}
