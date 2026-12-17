import { describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { clipboardTerms, commandRecords, searchClipboard } from "./copySearch";
import { recentSearchFilter, searchActionRecords } from "./actionIndex";
import { executeLauncherAction } from "./actionExecutor";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("copy from the launcher", () => {
  it("requires explicit scopes and keeps the existing tools searchable", () => {
    for (const query of ["命令速查", "剪贴板", "剪切板", "查找 剪贴记录", "我的常用命令", "文件：剪贴记录"]) {
      expect(recentSearchFilter(query)).toBeUndefined();
    }
    expect(recentSearchFilter("剪贴板：收藏 报告")).toEqual({ filter: "剪贴记录", term: "收藏 报告" });
    expect(recentSearchFilter("剪贴记录 最近项目")).toEqual({ filter: "剪贴记录", term: "最近项目" });
    expect(recentSearchFilter("CMD:git diff")).toEqual({ filter: "常用命令", term: "git diff" });
    expect(clipboardTerms("收藏夹")).toEqual({ favoritesOnly: false, query: "收藏夹" });
  });

  it("requests only summaries and copies the selected entry by ID", async () => {
    vi.mocked(invoke).mockResolvedValueOnce([{ id: "a", title: "图片 10 × 10", favorite: true, kind: "图片" }]);
    const [clip] = await searchClipboard("收藏 图片");
    expect(invoke).toHaveBeenCalledWith("search_clipboard_entries", { favoritesOnly: true, query: "图片" });
    expect(clip.favorite).toBe(true);
    const copy = vi.fn();
    await executeLauncherAction(clip, { invoke: copy });
    expect(copy).toHaveBeenCalledExactlyOnceWith("copy_clipboard_entry", { id: "a" });
  });

  it("shows a favorite note alongside the original clipboard summary", async () => {
    vi.mocked(invoke).mockResolvedValueOnce([{ id: "a", title: "npm run build", note: "部署前检查", favorite: true, kind: "文本" }]);
    const [clip] = await searchClipboard("收藏 部署");
    expect(clip).toMatchObject({ title: "部署前检查", subtitle: "收藏 · 文本 · npm run build", clipboardId: "a" });
  });

  it("indexes built-in and custom commands and copies verbatim without executing", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ customItems: [{
      id: "diffstat", category: "git", kind: "command", title: "查看本地修改",
      value: "git diff --stat", tags: ["变更"], detail: "本地改动",
    }] });
    const records = await commandRecords();
    expect(records.some(r => r.id === "memory:linux-ls")).toBe(true);
    const [hit] = searchActionRecords(records, "变更");
    expect(hit.record.id).toBe("memory:diffstat");
    const copy = vi.fn();
    await executeLauncherAction(hit.record, { invoke: copy });
    expect(copy).toHaveBeenCalledExactlyOnceWith("set_clipboard_text", { text: "git diff --stat", suppressHistory: true });
  });
});
