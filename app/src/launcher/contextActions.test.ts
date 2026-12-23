import { describe, it, expect } from "vitest";
import { jsonEntries, jsonPair } from './clipboardJson';
import { jsonChanges, classifyText, renderJson, changedFields, extractJson, textLimit } from "./contextActions";

describe("context actions", () => {
  it("only offers plain web URLs and real JSON", () => {
    for (const input of ["javascript:alert(1)", "http://a:b@example.org", "https://", "https://a b", "{bad}", " ".repeat(textLimit) + "{}"]) {
      expect(classifyText(input)).toBeUndefined();
    }
    expect(classifyText(" https://example.org/?a=1 " )?.kind).toBe("url");
    expect(classifyText("curl -I https://example.org")?.kind).toBe("curl");
  });
  it("distinguishes seconds and milliseconds", () => {
    expect(classifyText("1700000000")).toEqual({kind:"time", date:new Date(1700000000000)});
    expect(classifyText("1700000000")).toEqual(classifyText("1700000000000"));
  });
  it("retains IDs, escapes, empty objects and quoted delimiters", () => {
    const source = '{"a":[{"id":9007199254740993},{}],"b":"a, \\": ]","n":1.200}';
    expect(classifyText(source)?.kind).toBe("json");
    const pretty = renderJson(source, true);
    expect(renderJson(pretty, false)).toBe(source);
    expect(extractJson(pretty, "a[0].id")).toBe("9007199254740993");
    expect(extractJson(pretty, "b")).toBe(JSON.stringify(JSON.parse(source).b));
    expect(extractJson(pretty, "constructor")).toBeUndefined();
    expect(changedFields(source, pretty)).toEqual([]);
    expect(changedFields('{"b":1,"c":true}', '{"a":1,"b":2}')).toEqual(["b","c","a"]);
    expect(() => renderJson("[".repeat(80) + "]".repeat(80), true)).toThrow();
  });
});

describe("clipboard JSON comparison", () => {
  it("keeps both sides tied to their IDs when history changes and includes favorites", () => {
    const json = (id: string) => ({ kind: "text" as const, id, content: '{"id":"' + id + '"}' });
    const history = [json("a"), { ...json("b"), content: "text" }, json("c")];
    const snapshot = jsonEntries(history, [json("a"), json("d")]);
    history.unshift(json("e"));
    history[1].content = "{}";
    expect(snapshot.map(x => x.id)).toEqual(["a", "c", "d"]);
    const pair = jsonPair(snapshot, "a");
    expect(pair.right.text).toBe('{"id":"a"}');
    expect(pair.left.id).toBe("c");
    expect(jsonPair(snapshot, "d").left.id).toBe("c");
    expect(jsonPair(snapshot.slice(0, 1), "a").left).toBeUndefined();
  });
  it("shows nested changed values, additions, removals, and unrounded IDs", () => {
    expect(jsonChanges('{"rows":[{"id":9007199254740992}],"old":null}', '{"rows":[{"id":9007199254740993}],"ok":false}'))
      .toEqual([
        { path: "$.rows[0].id", before: "9007199254740992", after: "9007199254740993" },
        { path: "$.old", before: "null", after: undefined },
        { path: "$.ok", before: undefined, after: "false" },
      ]);
    expect(jsonChanges('{"a.b":"x","a":{"b":1}}', '{"a.b":"y","a":{"b":2}}').map(r => r.path)).toEqual(['$["a.b"]', '$.a.b']);
    expect(jsonChanges('{"a":1, "b":[]}', '{"b":[],"a":1}')).toEqual([]);
    expect(jsonChanges('[]', '{}')).toEqual([{ path: "$", before: "[]", after: "{}" }]);
    expect(() => jsonChanges('{"x":4,"x":5}', '{"x":5}')).toThrow();
    expect(() => jsonChanges("[".repeat(200) + "]".repeat(200), "[]")).toThrow();
    const wide = (n: number) => JSON.stringify({ ["x".repeat(3000)]: Array(1000).fill(n) });
    expect(() => jsonChanges(wide(0), wide(1))).toThrow();
  });
});
