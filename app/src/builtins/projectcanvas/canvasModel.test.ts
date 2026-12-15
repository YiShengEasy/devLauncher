import { describe, expect, it } from "vitest";
import { initialCanvas, layoutCanvas, parseCanvasState } from "./canvasModel";

describe("project file canvas", () => {
  const root = "/项目 A";
  const folder = { path: root + "/代码", name: "代码", directory: true };
  const file = { path: folder.path + "/README.md", name: "README.md", directory: false };
  const listings = { [root]: [folder], [folder.path]: [file] };

  it("shows a pinned original exactly once as local branches expand or collapse", () => {
    const state = initialCanvas(root);
    state.references.push(file);
    state.positions[file.path] = { x: 44, y: 68 };
    state.expanded.push(folder.path);
    const expanded = layoutCanvas(root, state, listings, {});
    expect(expanded.filter((n) => n.path === file.path)).toHaveLength(1);
    expect(expanded.find((n) => n.path === file.path)).toMatchObject({ parent: folder.path, x: 44, y: 68 });
    state.expanded = [root];
    const collapsed = layoutCanvas(root, state, listings, {});
    expect(collapsed.find((n) => n.path === file.path)).toMatchObject({ x: 44, y: 68 });
    expect(collapsed.find((n) => n.path === file.path)?.parent).toBeUndefined();
  });
  it("round trips notes and relationships and rejects damaged records before saving", () => {
    const state = initialCanvas(root);
    state.notes[file.path] = "原件备注";
    state.links.push({ from: file.path, to: folder.path, label: "审查依据" });
    expect(parseCanvasState(JSON.stringify(state), root)).toEqual(state);
    expect(() => parseCanvasState('{"notes":[]}', root)).toThrow();
  });
});

it("keeps nested project roots independent and allows equal filenames across projects", () => {
  const roots = ["/dev", "/dev/app"];
  const child = { path: roots[1], name: "app", directory: true };
  const state = initialCanvas(roots[0]);
  state.expanded = roots;
  const file = (path: string) => ({ path: path + "/README.md", name: "README.md", directory: false });
  const nodes = layoutCanvas(roots, state, { "/dev": [child, file(roots[0])], "/dev/app": [file(roots[1])] }, {});
  expect(nodes.filter((n) => !n.parent).map((n) => n.path)).toEqual(roots);
  expect(nodes.filter((n) => n.name === "README.md").map((n) => n.parent)).toEqual(roots);
});

it("preserves the world point under the pointer across continuous zoom steps", async () => {
  const { scaleAt } = await import("./useCanvasCamera");
  const start = { zoom: 0.8, x: -44, y: 135 };
  const anchor = { x: 391, y: 212 };
  const next = scaleAt(start, 1.037, anchor);
  expect(next.zoom).toBeCloseTo(0.8296);
  expect((anchor.x - next.x) / next.zoom).toBeCloseTo((anchor.x - start.x) / start.zoom);
  expect((anchor.y - next.y) / next.zoom).toBeCloseTo((anchor.y - start.y) / start.zoom);
});

it("keeps every visible node in place when a directory opens above another project", () => {
  const roots = ["/alpha", "/beta"];
  const dir = (path: string) => ({ path, name: path.split("/").pop()!, directory: true });
  const state = initialCanvas(roots[0]);
  const listings = { "/alpha": [dir("/alpha/one"), dir("/alpha/two")],
    "/alpha/one": [dir("/alpha/one/a"), dir("/alpha/one/b")] };
  const before = layoutCanvas(roots, state, listings, {});
  state.positions = Object.fromEntries(before.map(({ path, x, y }) => [path, { x, y }]));
  state.expanded.push("/alpha/one");
  const after = layoutCanvas(roots, state, listings, {});
  for (const node of before) expect(after.find((n) => n.path === node.path)).toEqual(node);
  expect(new Set(after.map((n) => [n.x, n.y].join(","))).size).toBe(after.length);
});

it("reclaims rows after closing project two and reopening project one, including legacy layouts", async () => {
  const { readWorkspace } = await import("./canvasModel");
  const roots = ["/one", "/two"];
  const files = (dir: string) => Array.from({ length: 30 }, (_, i) => ({ path: dir+"/"+i, name: String(i), directory: false }));
  const listings = { "/one": files("/one"), "/two": files("/two") };
  const old = { ...initialCanvas("/two"), roots, positions: {
    "/two/0": { x: 266, y: 67 }, "/two/1": { x: 267, y: 106 }, "/one/2": { x: 266, y: 1198 }
  }};
  const state = readWorkspace({getItem: (k: string) => k.endsWith("v2") ? JSON.stringify(old) : null} as Storage);
  expect(layoutCanvas(roots,state,listings,{}).find(n=>n.path==="/two/1")).toMatchObject({x:267,y:106});
  state.expanded = ["/one"];
  const rows = layoutCanvas(roots,state,listings,{}).filter(n=>n.parent==="/one");
  expect(rows.map(n=>n.y)).toEqual(rows.map((_,i)=>28+i*39));
});

it("stores personal colors by full path, limits folder scope, and reads existing workspaces without marks", async () => {
  const { applyMark, inScope } = await import("./colorMarks");
  const { readWorkspace, workspaceKey } = await import("./canvasModel");
  const node = (path: string) => ({ path, name: "README.md", directory: false });
  const a = node("/项目/src/README.md"), b = node("/项目/src-other/README.md");
  const storage = (data: object) => ({getItem: (k:string) => k === workspaceKey ? JSON.stringify(data) : null}) as Storage;
  const workspace = { ...initialCanvas("/项目"), roots:["/项目"] };
  expect(readWorkspace(storage(workspace)).marks).toEqual({});
  const marks = applyMark(applyMark({}, [a,b],"blue"),[b],"purple");
  expect(readWorkspace(storage({...workspace,marks})).marks).toEqual(marks);
  expect(inScope(a.path,"/项目/src")).toBe(true);
  expect(inScope(b.path,"/项目/src")).toBe(false);
  expect(Object.keys(applyMark(marks,[b],null))).toEqual([a.path]);
});

describe("canvas color filters", () => {
  const node = (path: string, directory = false) => ({ path, name: path.split("/").pop()!, directory });
  const a = node("/a", true), b = node("/b", true), folder = node("/a/src", true);
  const first = node("/a/src/README.md"), second = node("/b/README.md");
  const other = node("/a/src/000.txt"), deep = node("/a/src/child/deep.txt");
  it("orders marked siblings and branches first in the recursively expanded graph", async () => {
    const { filteredCanvas } = await import("./filteredCanvas");
    const { applyMark } = await import("./colorMarks");
    const entries = [b,a,node("/a/.build",true),folder,other,first,second];
    const marks = applyMark({}, [first], "red");
    const graph = filteredCanvas("all", entries, [b.path,a.path], marks, "", "", new Set());
    expect(graph.nodes.map(n=>n.path)).toEqual([a.path, folder.path, first.path, other.path, "/a/.build", b.path, second.path]);
    expect(graph.nodes[2]).toMatchObject({parent: folder.path, y:graph.nodes[1].y});
    const collapsed = filteredCanvas("all", entries, [a.path,b.path], marks, "", "", new Set([folder.path]));
    expect(collapsed.count).toBe(entries.length);
    expect(collapsed.nodes.some(n=>n.path===first.path)).toBe(false);
  });
  it("shows only matching marks as file nodes, with the nearest visible ancestor and per-project anchors", async () => {
    const { filteredCanvas } = await import("./filteredCanvas");
    const { applyMark } = await import("./colorMarks");
    const marks = applyMark(applyMark({}, [first,folder,deep], "red"), [second], "blue");
    const graph = filteredCanvas("marked", [], [a.path,b.path], marks, "", "", new Set());
    expect(graph.nodes.filter(n=>n.contextOnly).map(n=>n.path)).toEqual([a.path,b.path]);
    expect(graph.nodes.find(n=>n.path===deep.path)?.parent).toBe(folder.path);
    expect(graph.count).toBe(4);
    expect(graph.nodes.filter(n=>!n.contextOnly && n.name==="README.md")).toHaveLength(2);
    const red = filteredCanvas("marked", [], [folder.path], marks, "readme", "red", new Set());
    expect(red.nodes.filter(n=>!n.contextOnly).map(n=>n.path)).toEqual([first.path]);
    expect(filteredCanvas("marked", [], [a.path], marks, "", "blue", new Set()).nodes).toEqual([]);
  });
});

it("restores named selections by path, preserves legacy data and rejects invalid views before saving", async () => {
  const { captureNodes } = await import("./workViews");
  const { readWorkspace, workspaceKey } = await import("./canvasModel");
  const base = { ...initialCanvas("/a"), roots: ["/a"], notes: { "/a/report": "原件备注" } };
  const read = (value: object) => readWorkspace({getItem: (k: string) => k === workspaceKey ? JSON.stringify(value) : null} as Storage);
  const folder = { path: "/a", name: "a", directory: true, x: 20, y: 28 };
  const file = { path: "/a/report", name: "report", directory: false, x: 266, y: 28, parent: "/a" };
  const pair = { id: "one", name: "复核", nodes: captureNodes([folder, file]) };
  const single = { id: "two", name: "交付", nodes: captureNodes([file]) };
  expect(read(base).workViews).toEqual([]);
  expect(pair.nodes[1].parent).toBe(folder.path);
  expect(single.nodes[0].parent).toBeUndefined();
  expect(single.nodes[0].path).toBe(pair.nodes[1].path);
  const state = read({ ...base, workViews: [pair, single] });
  expect(state.workViews).toEqual([pair,single]);
  expect(read({ ...state, workViews: [single] }).notes).toEqual(base.notes);
  expect(() => read({ ...base, workViews: [pair,pair] })).toThrow();
});
