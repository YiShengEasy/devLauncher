import { describe, expect, it } from "vitest";
import type { ClipboardEntry } from "@/types/actions";
import {
  clipboardEntryMeta,
  clipboardEntryPreview,
  clipboardEntryTitle,
  filterClipboardEntries,
  isClipboardFile,
  isFavoriteEntry,
  markdownFilename,
  resolveSelectedEntryId,
} from "./clipboardPanelModel";

const textEntry = (id: string, content: string): ClipboardEntry => ({
  kind: "text",
  id,
  content,
});

const imageEntry = (id: string, width = 1280, height = 720): ClipboardEntry => ({
  kind: "image",
  id,
  data: "abc123",
  width,
  height,
});

describe("clipboardPanelModel", () => {
  it("classifies native lists and full local paths while preserving the text action", () => {
    const entry: ClipboardEntry = { kind: "files", id: "files", paths: ["/demo/Q1.pdf", "/demo/Q2.pdf"] };
    expect(isClipboardFile(entry)).toBe(true);
    expect(clipboardEntryTitle(entry)).toBe("2 个文件");
    expect(clipboardEntryPreview(entry)).toBe("/demo/Q1.pdf\n/demo/Q2.pdf");
    expect(filterClipboardEntries([entry], "q2")).toEqual([entry]);
    expect(filterClipboardEntries([entry], "q3")).toEqual([]);
    for (const path of ["/tmp/文件 1.pdf\n/tmp/文件 2.pdf", "C:\\Work\\plan.pdf"]) {
      expect(isClipboardFile(textEntry("path", path))).toBe(true);
    }
    for (const note of ["// comment", "/* comment */", "./test", "/demo/file\nnotes", "https://example.test", ""]) {
      expect(isClipboardFile(textEntry("txt", note))).toBe(false);
    }
  });
  it("filters text entries by content and keeps images visible while searching", () => {
    const entries = [
      textEntry("a", "alpha build log"),
      textEntry("b", "beta deploy note"),
      imageEntry("img"),
    ];

    expect(filterClipboardEntries(entries, "deploy").map((entry) => entry.id)).toEqual(["b", "img"]);
  });

  it("returns all entries when the search text is blank", () => {
    const entries = [textEntry("a", "one"), imageEntry("img")];

    expect(filterClipboardEntries(entries, "   ")).toEqual(entries);
  });

  it("finds favorite notes even on history entries and filters unrelated favorite images", () => {
    const entries: ClipboardEntry[] = [
      textEntry("a", "npm run build"), imageEntry("b"), imageEntry("c"),
      { id: "d", kind: "files", paths: ["/demo/info.pdf"] },
    ];
    const notes = ["发布前检查", "登录页 Demo", "", "交付清单"];
    const saved = new Map(entries.map((entry, i) => [entry.id, { ...entry, note: notes[i] }]));
    for (const [term, id] of [["检查", "a"], ["build", "a"], ["登录页 dEMO", "b"], ["清单", "d"], ["info", "d"]]) {
      expect(filterClipboardEntries(entries, term, saved).map(entry => entry.id)).toEqual([id]);
    }
    expect(clipboardEntryPreview(saved.get("a")!)).toBe("npm run build");
  });

  it("derives text titles from the first non-empty line", () => {
    expect(clipboardEntryTitle(textEntry("a", "\n\n  npm run dev\nsecond line"))).toBe("npm run dev");
  });

  it("falls back to a text title when content is whitespace", () => {
    expect(clipboardEntryTitle(textEntry("a", "   "))).toBe("文本内容");
  });

  it("clamps long previews without removing line breaks from the source excerpt", () => {
    const preview = clipboardEntryPreview(textEntry("a", "line one\nline two\n" + "x".repeat(220)), 42);

    expect(preview.endsWith("...")).toBe(true);
    expect(preview.length).toBeLessThanOrEqual(45);
  });

  it("formats image titles and metadata", () => {
    const entry = imageEntry("img", 640, 480);

    expect(clipboardEntryTitle(entry)).toBe("图片 640x480");
    expect(clipboardEntryMeta(entry)).toBe("image");
  });

  it("formats text metadata by character count", () => {
    expect(clipboardEntryMeta(textEntry("a", "abcd"))).toBe("4 chars");
  });

  it("matches favorites by id", () => {
    expect(isFavoriteEntry(textEntry("a", "copy"), [textEntry("a", "copy")])).toBe(true);
    expect(isFavoriteEntry(textEntry("a", "copy"), [textEntry("b", "copy")])).toBe(false);
  });

  it("keeps the current selection when it is still visible", () => {
    const entries = [textEntry("a", "one"), textEntry("b", "two")];

    expect(resolveSelectedEntryId(entries, "b")).toBe("b");
  });

  it("selects the first visible entry when current selection disappeared", () => {
    const entries = [textEntry("a", "one"), textEntry("b", "two")];

    expect(resolveSelectedEntryId(entries, "missing")).toBe("a");
  });

  it("returns null when no entry is visible", () => {
    expect(resolveSelectedEntryId([], "missing")).toBeNull();
  });

  it("builds a safe markdown filename from the first meaningful line", () => {
    expect(markdownFilename(textEntry("a", "\n# 发布计划: v2/测试\n正文"))).toBe("发布计划 v2 测试.md");
  });

  it("uses a fallback markdown filename for blank text", () => {
    expect(markdownFilename(textEntry("a", " \n "))).toBe("clipboard-note.md");
  });
});
