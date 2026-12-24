import { invoke } from "@tauri-apps/api/core";
import { describe, expect, it, vi } from "vitest";
import { batchOptions, fileOptions, prefer, primaryOption } from "./fileOptions";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("fileOptions", () => {
  it("only submits the library record id on explicit choice", async () => {
    const png = fileOptions({ id: 3, name: "a.png" });
    const video = fileOptions({ id: 4, name: "video.MOV" });
    expect(invoke).not.toHaveBeenCalled();
    await png[0].run();
    expect(invoke).toHaveBeenCalledWith("copy_image_text", { fileId: 3 });
    await video[0].run();
    expect(invoke).toHaveBeenCalledWith("open_video_file", { fileId: 4 });
  });

  it("matches extensions without reading files or running SQL", async () => {
    vi.mocked(invoke).mockClear();
    const sql = fileOptions({id:5, name:"query.SQL"});
    expect(sql.map(o=>o.id)).toEqual(["mysql","postgres"]);
    expect(primaryOption({id:1,name:"a.MD"})?.id).toBe("markdown-pdf");
    expect(fileOptions({id:1,name:"a.json"}).map(o=>o.id)).toEqual(["json-pretty","json-minify"]);
    expect(fileOptions({id:1,name:"a.zip"}).map(o=>o.id)).toEqual(["zip-list","zip-extract"]);
    expect(invoke).not.toHaveBeenCalled();
    await sql[1].run();
    expect(invoke).toHaveBeenCalledWith("run_file_action",{action:"postgres",fileIds:[5],argument:undefined});
  });

  it("respects extension preferences and ignores unsupported handlers", () => {
    const file={id:1,name:"view.Vue"};
    const storage = new Map();
    vi.stubGlobal("localStorage",{getItem:storage.get.bind(storage),setItem:storage.set.bind(storage),removeItem:storage.delete.bind(storage)});
    try {
      prefer(file,"cursor");
      prefer(file,"shell");
      expect(primaryOption(file)?.id).toBe("cursor");
      expect(fileOptions({...file,sensitive:true})).toEqual([]);
      expect(fileOptions(file).map(o=>o.id)).toEqual(["cursor","code"]);
      prefer(file,"");
      expect(primaryOption(file)?.id).toBe("code");
    } finally { vi.unstubAllGlobals(); }
  });

  it("only offers merge for 2–32 PDFs and blocks mixed restricted selections", () => {
    const a={id:1,name:"A.PDF"}, b={id:2,name:"B.pdf"};
    expect(batchOptions([a,b]).map(o=>o.id)).toEqual(["pdf-merge","pack","rename"]);
    expect(batchOptions([a,{...b,name:"b.jpg"}]).map(o=>o.id)).toEqual(["pack","rename"]);
    expect(batchOptions([a,{...b,sensitive:true}])).toEqual([]);
    expect(batchOptions([a,{...b,missing:true}])).toEqual([]);
    expect(batchOptions(Array(101).fill(a))).toEqual([]);
  });

  it("skips unsafe or unsupported records", () => {
    expect(fileOptions({ id: 1, name: "a.png", sensitive: true })).toEqual([]);
    expect(fileOptions({ id: 2, name: "a.mov", missing: true })).toEqual([]);
    expect(fileOptions({ id: 3, name: "a.mov.sh" })).toEqual([]);
  });
});
