// Run with a Vite build. All window, event and persistence calls are in-memory.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const dist = resolve(process.argv[2] ?? "app/dist");
const origin = "https://desktop.invalid";
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1430, height: 620 }, reducedMotion: "reduce", serviceWorkers: "block" });
  page.setDefaultTimeout(4500);
  const errors = [];
  page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const file = resolve(dist, "." + url.pathname);
    if (url.origin !== origin || !file.startsWith(dist + sep)) return route.abort();
    return route.fulfill({ path: file });
  });
  await page.addInitScript(() => {
    const label = new URLSearchParams(location.search).get("view") || "main";
    window.calls = [];
    const files = { kind: "files", id: "native", paths: ["/example/report.txt", "/example/missing.txt"] };
    const image = { kind: "image", id: "img", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", width: 1, height: 1 };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label }, currentWebview: { label } },
      transformCallback: () => 1,
      async invoke(cmd, args) {
        switch (cmd) {
          case "load_config": return { pages: [] };
          case "get_window_pin_state": return { label, supported: true, pinned: true };
          case "get_clipboard_history": return [files, { kind: "text", id: "path", content: "/demo/file with spaces.zip" },
            { kind: "text", id: "other", content: "plain text" }, image];
          case "get_clipboard_favorites": return [image];
          case "plugin:event|listen": return 1;
          case "hub_import_clipboard":
            window.calls.push([cmd, args]);
            if (args.id === "path") throw "文件已移动";
            if (args.id === "img") return { ids: [23], undo: "", message: "已归档 1 个文件", errors: [] };
            return { ids: [11], undo: "undo", message: "已归档 1 个文件", errors: ["missing.txt · 文件不存在"] };
          case "hub_undo":
          case "show_filehub_window":
          case "copy_clipboard_files":
          case "set_clipboard_text":
          case "set_clipboard_image":
            window.calls.push([cmd, args]); return;
        }
      },
    };
  });
  await page.goto(origin + "/index.html?view=clipboard");
  const button = (name, root = page) => root.getByRole("button", { name, exact: true });
  const cards = page.locator("[data-clipboard-card]");
  await button("文件 2").click();
  assert.equal(await cards.count(), 2);
  const first = cards.first();
  await button("存入文件库", first).press("Enter");
  await first.getByText(/missing.txt · 文件不存在/).waitFor();
  if (process.env.LAUNCHER_PREVIEWS_DIR) {
    await page.screenshot({ path: resolve(process.env.LAUNCHER_PREVIEWS_DIR, "clipboard-archive.png") });
  }
  await button("查看", first).click();
  await button("撤销", first).click();
  await first.getByText("已撤销归档").waitFor();
  await first.getByText("/example/report.txt", { exact: true }).click();
  await first.getByText("已复制").waitFor();
  await button("存入文件库", cards.nth(1)).click();
  await cards.nth(1).getByText("文件已移动").waitFor();
  await button("收藏 1").click();
  await button("存入文件库").click();
  await page.getByText("已归档 1 个文件").waitFor();
  assert.equal(await button("撤销").count(), 0);
  assert.deepEqual(await page.evaluate(() => window.calls), [
    ["hub_import_clipboard", { id: "native" }],
    ["show_filehub_window", { view: "archive:11" }],
    ["hub_undo", { token: "undo" }],
    ["copy_clipboard_files", { id: "native" }],
    ["hub_import_clipboard", { id: "path" }],
    ["hub_import_clipboard", { id: "img" }],
  ]);
  assert.deepEqual(errors, []);
  if (process.env.LAUNCHER_PREVIEWS_DIR) {
    await page.screenshot({ path: resolve(process.env.LAUNCHER_PREVIEWS_DIR, "clipboard-files.png") });
  }
  console.log("PASS clipboard file list, archive, partial failures, undo, native copy, missing path and favorite image");
} finally {
  await browser.close();
}
