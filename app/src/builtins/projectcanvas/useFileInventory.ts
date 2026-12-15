import { useEffect, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { FileNode } from "./canvasModel";

const empty: FileNode[] = [];
interface Scan {
  key: string;
  entries: FileNode[];
  done: boolean;
  notice: string;
}

export function useFileInventory(enabled: boolean, locations: string[], revision: number) {
  const key = JSON.stringify([locations, revision]);
  const [scan, setScan] = useState<Scan>();
  const complete = scan?.key === key && scan.done;
  useEffect(() => {
    if (!enabled || !locations.length || complete) return;
    let live = true;
    const id = crypto.randomUUID();
    const entries: FileNode[] = [];
    let nextUpdate = 1;
    const channel = new Channel<FileNode[]>();
    channel.onmessage = batch => {
      if (!live) return;
      entries.push(...batch);
      if (entries.length >= nextUpdate) {
        setScan({ key, entries: entries.slice(), done: false, notice: "" });
        nextUpdate = entries.length * 2;
      }
    };
    const finish = (notice: string) => {
      if (live) setScan({ key, entries, done: true, notice });
    };
    invoke<number>("project_canvas_inventory", { roots: locations, id, channel })
      .then(skipped => finish(skipped ? skipped + " 项无法读取" : ""), error => finish(String(error)));
    return () => {
      live = false;
      void invoke("project_canvas_stop_inventory", { id }).catch(() => {});
    };
  }, [enabled, locations, key, complete]);
  return {
    entries: scan?.key === key ? scan.entries : empty,
    scanning: enabled && locations.length > 0 && !complete,
    notice: enabled && scan?.key === key ? scan.notice : "",
  };
}
