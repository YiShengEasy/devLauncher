import { open } from "@tauri-apps/plugin-dialog";

export async function pickLocalPaths(kind: "file" | "folder", title: string, multiple = false, defaultPath?: string): Promise<string[]> {
  const result = await open({ title, directory: kind === "folder", multiple, defaultPath });
  return result === null ? [] : Array.isArray(result) ? result : [result];
}
