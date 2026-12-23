import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const decoder = new TextDecoder("utf-8", { fatal: true });
const violations = [];

// JSX <Select> is a component. In HTML, tag names are case-insensitive.
// Scan literal markup too, including templates in the standalone viewers.
function check(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!["node_modules", "dist", "runtime"].includes(entry.name)) check(path);
      continue;
    }
    if (!entry.isFile() || !/\.(?:html?|[cm]?[jt]sx?)$/i.test(entry.name)) continue;
    if (path === join(root, "codex-remote", "phone.html")) continue; // generated pairing page
    const source = decoder.decode(readFileSync(path));
    const tag = /\.html?$/i.test(path) ? /<select(?=[\s/>])/gi : /<select(?=[\s/>])/g;
    const creation = /\bcreateElement(?:NS\s*\(\s*[^,]+,|\s*\()\s*["'`]select["'`]/gi;
    for (const match of [...source.matchAll(tag), ...source.matchAll(creation)]) {
      const line = source.slice(0, match.index).split("\n").length;
      violations.push(relative(root, path) + ":" + line);
    }
  }
}

for (const dir of ["src", "codex-remote", "src-tauri/src/codex_remote/native"]) check(join(root, dir));
if (violations.length) {
  console.error("发现原生下拉框，请按 docs/desktop-controls.md 复用 Select、MobilePicker 或 openPicker。");
  console.error(violations.join("\n"));
  process.exitCode = 1;
}
