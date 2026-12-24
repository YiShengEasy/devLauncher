import { describe, expect, it } from "vitest";
import { archiveSelection, defaults, fileSize, filterFiles, initialCriteria, loadCollection, selectFile } from "./model";
import type { HubFile } from "./api";

const now = new Date(2026, 11, 15, 18);
const fixture: HubFile = {
  id: 1, path: "/tmp/a.docx", original: "", name: "a.docx", kind: "文档", project: "SL", source: "Codex",
  tags: ["交付"], note: "", summary: "", size: 1024 ** 2, used: 0, uses: 0, modified: +now,
  created: +new Date(2026, 11, 14, 23, 59, 59), added: +now, duplicate: false, archived: false, temporary: false,
  favorite: false, missing: false, version: "", indexed: true, sensitive: false, score: 1,
};
const files = [fixture, { ...fixture, id: 2, kind: "图片", project: "", created: +now, size: 0, used: +now, version: "照片" },
  { ...fixture, id: 3, name: "b.docx", favorite: true, temporary: true, duplicate: true, version: "文档", size: 100 * 1024 ** 2, created: +new Date(2026, 11, 9) }];

describe("file hub collections", () => {
  it("selects the archived batch when opened from the clipboard", () => {
    expect(initialCriteria("archive:9,12")).toMatchObject({ section: "archive", sort: "added" });
    expect(archiveSelection("archive:9,12,0,not-an-id,-5")).toEqual([9, 12]);
    expect(archiveSelection("project:9,12")).toEqual([]);
  });
  it("opens project-scoped lists and handles unknown view names", () => {
    expect(initialCriteria("project:SL: API")).toMatchObject({ section: "project", project: "SL: API" });
    expect(initialCriteria("temporary").section).toBe("temporary");
    expect(initialCriteria("toString")).toEqual(defaults);
  });
  it("combines project, tags and source with date and size ranges", () => {
    const filters = { ...defaults, source: "Codex", kind: "文档", project: "SL", tag: "交付", period: "yesterday", size: "medium" };
    const saved = loadCollection(JSON.stringify(filters));
    expect(filterFiles(files, saved, "list", now)).toEqual([fixture]);
    expect(filterFiles(files, { ...saved, period: "week", size: "large" }, "list", now)).toEqual([files[2]]);
    expect(filterFiles(files, { ...saved, source: "微信" }, "list", now)).toHaveLength(0);
    expect(filterFiles(files, { ...saved, period: "custom", start: "2026-12-14", end: "2026-12-14" }, "grid", now)).toEqual([fixture]);
  });
  it("updates relative collections after a day passes", () => {
    const saved = loadCollection('{"period":"yesterday"}');
    expect(filterFiles(files, saved, "list", now)).toEqual([fixture]);
    expect(filterFiles(files, saved, "list", new Date(2026, 11, 16))).toEqual([files[1]]);
  });
  it("restricts collection fields and rejects unknown sort keys", () => {
    expect(loadCollection('{"tag":false,"unknown":7}')).toEqual(defaults);
    expect(() => loadCollection('{"sort":"toString"}')).toThrow();
  });
  it("includes explicit references alongside archive copies without treating them as copies", () => {
    const linked = { ...fixture, referenced: true };
    expect(filterFiles([linked, ...files], { ...defaults, section: "archive" }, "list")).toEqual([linked]);
    expect(linked.archived).toBe(false);
  });

  it("separates recent, archive, duplicate and per-project lists without mutating inputs", () => {
    for (const section of ["favorite", "duplicates", "temporary"] as const) {
      expect(filterFiles(files, { ...defaults, section }, "list")).toEqual([files[2]]);
    }
    expect(filterFiles(files, { ...defaults, section: "project" }, "list")).toEqual([fixture, files[2]]);
    expect(filterFiles(files, { ...defaults, section: "archive" }, "list")).toEqual([]);
    expect(filterFiles(files, { ...defaults, section: "used" }, "list")).toEqual([files[1]]);
    expect(filterFiles(files, { ...defaults, section: "versions" }, "grid")).toHaveLength(2);
    expect(filterFiles(files, defaults, "timeline")).toEqual([files[1], fixture, files[2]]);
    expect(files[0]).toEqual(fixture);
  });
  it("keeps the shift anchor in either direction and toggles individual files", () => {
    expect(selectFile(files, [3], 1, true, false)).toEqual([3, 2, 1]);
    expect(selectFile(files, [3, 2, 1], 2, true, false)).toEqual([3, 2]);
    expect(selectFile(files, [3, 2], 3, false, true)).toEqual([2]);
    expect(selectFile(files, [2], 1, false, true)).toEqual([2, 1]);
    expect(selectFile(files, [4], 1, true, false)).toEqual([1]);
  });
  it("formats sizes at powers of two", () => {
    expect([0, 1024, 1536, 1024 ** 3].map(fileSize)).toEqual(["0 B", "1 KB", "1.5 KB", "1 GB"]);
  });
});
