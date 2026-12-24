export { classifyText, textLimit } from "./contentRegistry";

// Keep original number tokens (e.g. snowflake IDs), escapes and key order.
// Input is validated by classifyText before any action is offered.
export function renderJson(text: string, pretty: boolean) {
  const parts: string[] = [];
  let depth = 0, last = "";
  const line = () => pretty ? "\n" + "  ".repeat(depth) : "";
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:"]+/g)) {
    const close = token === "}" || token === "]";
    if (close) depth--;
    const opened = last === "{" || last === "[";
    if ((close && !opened) || (!close && opened) || last === ",") parts.push(line());
    parts.push(token === ":" && pretty ? ": " : token);
    if (token === "{" || token === "[") depth++;
    if (depth > 64 || parts.length > 120000) throw Error();
    last = token;
  }
  return parts.join("");
}

// Resolve one level at a time so extracted subtrees retain their original bytes.
function fields(text: string, rejectDuplicates = false) {
  const out = new Map<string, string>();
  const array = text.startsWith("[");
  if (!array && !text.startsWith("{")) return out;
  let depth = 0, start = 1, key = "";
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\],:]/g)) {
    const ch = match[0], pos = match.index!;
    if (depth === 1 && ch === ":") {
      key = JSON.parse(text.slice(start, pos));
      start = pos + 1;
    }
    if (depth === 1 && (ch === "," || ch === "}" || ch === "]")) {
      const raw = text.slice(start, pos).trim();
      if (raw && !array && rejectDuplicates && out.has(key)) throw Error();
      if (raw) out.set(array ? String(out.size) : key, raw);
      start = pos + 1;
    }
    if (ch === "{" || ch === "[") depth++;
    if (ch === "}" || ch === "]") depth--;
  }
  return out;
}

export function extractJson(text: string, path: string) {
  const keys = path.trim().replace(/\[(\d+)\]/g, ".$1").replace(/^\./, "").split(".");
  if (keys.length > 32 || !path.trim()) return;
  for (const key of keys) {
    const value = fields(text).get(key);
    if (value === undefined) return;
    text = value;
  }
  return text;
}

export function changedFields(before: string, after: string) {
  const a = fields(renderJson(before, false)), b = fields(renderJson(after, false));
  return [...new Set([...a.keys(), ...b.keys()])].filter(key => a.get(key) !== b.get(key));
}

export interface JsonChange { path: string; before?: string; after?: string }

// Compare container fields by path without converting number tokens to JS numbers.
// Bound traversal and DOM work independently. Repeated keys are ambiguous in JSON.
export function jsonChanges(before: string, after: string): JsonChange[] {
  const changes: JsonChange[] = [];
  let pathBudget = 2 * 1024 * 1024;
  function visit(a: string | undefined, b: string | undefined, path: string) {
    if (a === b) return;
    if (a && b && a[0] === b[0] && (a[0] === "{" || a[0] === "[")) {
      const left = fields(a, true), right = fields(b, true);
      for (const key of new Set([...left.keys(), ...right.keys()])) {
        const segment = a[0] === "[" ? "[" + key + "]" : /^[a-zA-Z_$][\w$]*$/.test(key)
          ? "." + key : "[" + JSON.stringify(key) + "]";
        visit(left.get(key), right.get(key), path + segment);
      }
    } else {
      // A single huge key shared by many changed descendants can multiply output size.
      pathBudget -= path.length;
      if (pathBudget < 0) throw Error();
      changes.push({ path, before: a, after: b });
    }
  }
  visit(renderJson(before, false), renderJson(after, false), "$");
  return changes;
}
