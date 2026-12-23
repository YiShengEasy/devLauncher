import { readFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";

const root = new URL(".", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("plugin.json", root), "utf8"));
const html = await readFile(new URL("dist/index.html", root), "utf8");

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

assert(manifest.id === "devlauncher.tools.api-lab", "manifest id mismatch");
assert(manifest.kind === "webview", "manifest kind must be webview");
assert(manifest.entry === "dist/index.html", "manifest entry mismatch");
assert(manifest.actions?.[0]?.type === "webview", "manifest action must be webview");

for (const id of ["requestName", "method", "url", "send", "cancel", "envSelect", "resolvedUrl", "sidePanel", "requestPanel", "responsePanel"]) {
  assert(html.includes(`id="${id}"`), `missing #${id}`);
}

for (const token of [
  "localStorage",
  "fetch(",
  "AbortController",
  "buildRequest",
  "resolveVariables",
  "resolvedPreview",
  "authHeader",
  "Bearer Token",
  "Basic Auth",
  "copyText",
  "copy-body",
  "copy-headers",
  "runCollectionRequests",
  "run-collection",
  "集合自动化",
  "loadExampleRequest",
  "exportData",
  "importData",
  "saveDraftToCollection"
]) {
  assert(html.includes(token), `missing ${token}`);
}

const elements = {};
const node = () => ({ classList: { toggle() {}, add() {} }, addEventListener() {} });
const draft = { method: "POST", url: "https://example.org/demo", bodyMode: "text", body: "draft body" };
const document = {
  documentElement: { ...node(), dataset: { prefill: JSON.stringify(draft) } },
  getElementById: id => elements[id] ??= node(),
  querySelector: node, querySelectorAll: () => [], addEventListener() {},
};
let writes = 0, sends = 0, reads = 0;
const sandbox = vm.createContext({
  document, URL, Headers, fetch() { sends++; },
  localStorage: { setItem() { writes++; }, getItem() { reads++; } },
});
vm.runInContext(html.split("<script>")[1].split("</script>")[0], sandbox);
assert(elements.method.value === "POST" && elements.url.value === draft.url, "missing draft");
assert(elements.requestPanel.innerHTML.includes(draft.body), "missing body");
vm.runInContext("saveState()", sandbox);
assert(!writes && !sends && !reads, "temporary mode accessed storage or network");
assert(!document.documentElement.dataset.prefill, "draft attribute retained");
console.log(`API Lab smoke test passed at ${path.basename(new URL(".", root).pathname)}`);
