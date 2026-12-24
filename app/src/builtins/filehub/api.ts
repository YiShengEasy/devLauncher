import { invoke } from "@tauri-apps/api/core";

export type Mode = "archive" | "favorite" | "project" | "temporary";
export interface HubFile {
  id: number;
  path: string;
  original: string;
  name: string;
  kind: string; // 文档 表格 图片 视频 音频 压缩包 代码 其他
  source: string;
  project: string;
  relatedProjects?: string[];
  tags: string[];
  note: string;
  summary: string;
  created: number; // milliseconds
  modified: number;
  added: number;
  used: number;
  uses: number;
  size: number;
  favorite: boolean;
  temporary: boolean;
  archived: boolean;
  referenced?: boolean;
  duplicate: boolean;
  version: string; // nonempty for files grouped as versions
  missing: boolean;
  indexed: boolean;
  sensitive: boolean;
  score: number; // query relevance
}
export interface HubFolder { path: string; source: string; project: string }
export interface HubSettings {
  root: string;
  folders: HubFolder[];
  collections: { name: string; filter: string }[];
  content: boolean;
  ai: boolean;
  ocr: boolean;
}
export interface HubState {
  settings: HubSettings;
  projects: string[];
  busy: boolean;
  message: string;
}
export interface ImportResult { ids: number[]; errors: string[]; undo: string; message: string }
export const hub = {
  state: () => invoke<HubState>("hub_state"),
  search: (query = "", recent = false) => invoke<HubFile[]>("hub_search", recent ? { query, recent } : { query }),
  save: (settings: HubSettings) => invoke<void>("hub_settings", { settings }),
  scan: () => invoke<void>("hub_scan"),
  add: (paths: string[], mode: Mode | "reference" = "archive", project = "") =>
    invoke<ImportResult>("hub_import", { paths, mode, project }),
  fromClipboard: (id: string) => invoke<ImportResult>("hub_import_clipboard", { id }),
  undo: (token: string) => invoke<void>("hub_undo", { token }),
  update: (id: number, patch: Partial<Pick<HubFile, "favorite" | "temporary" | "tags" | "project" | "note" | "source" | "version">>) =>
    invoke<void>("hub_update", { id, patch }),
  action: (ids: number[], action: "open" | "preview" | "reveal" | "copy" | "path" | "drag" | "forget" | "analyze") =>
    invoke<void>("hub_action", { ids, action }),
  preview: (id: number) => invoke<{ text: string; image: string }>("hub_preview", { id }),
  thumbnail: (id: number) => invoke<string>("hub_thumbnail", { id }),
  show: (view = "") => invoke<void>("show_filehub_window", { view }),
};
