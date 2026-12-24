import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { HubFile } from "@/builtins/filehub/api";
import { IslandShelf, projectLabel, shelfCards } from "./IslandShelf";

const when = 1780000000000;
const text = { id: when.toString(16) + "1", kind: "text" as const, content: "hello" };
const file = { id: 2, created: when - 1, used: 0, added: 0 } as HubFile;

describe("island shelf", () => {
  it("shows primary and additional project names on file cards", () => {
    expect(projectLabel({ ...file, project: "A", relatedProjects: ["B"] })).toBe("A · B");
    expect(projectLabel({ ...file, project: "", relatedProjects: ["B"] })).toBe("B");
  });

  it("merges native clip IDs and file times, excluding unavailable files", () => {
    const cards = shelfCards("recent", [file, { ...file, id: 1, used: when + 1 },
      { ...file, missing: true }, { ...file, sensitive: true }], [text], [{ ...text, note: "important" }]);
    expect(cards.map(c => c.key)).toEqual(["file-1", "clip-" + text.id, "file-2"]);
    expect(cards[1]).toMatchObject({ time: when, saved: true, note: "important" });
  });

  it("surfaces a newly imported older file", () => {
    const list = shelfCards("recent", [{ ...file, added: when + 1 }], [text], []);
    expect(list[0].key).toBe("file-2");
  });

  it("keeps favorites absent from history and preserves file filter ordering", () => {
    expect(shelfCards("saved", [], [], [text])[0].clip).toEqual(text);
    const ordered = [file, { ...file, id: 1, used: when + 1 }];
    expect(shelfCards("files", ordered, [], []).map(c => c.file)).toEqual(ordered);
  });

  it("only shows file filters in the library", () => {
    const props = { onClose() {}, openHub() {}, openClipboard() {} };
    expect(renderToStaticMarkup(<IslandShelf {...props} view="files"/>)).toContain("最近生成");
    expect(renderToStaticMarkup(<IslandShelf {...props} view="recent"/>)).not.toContain("最近生成");
  });
});
