// Run with a Vite build. All window, event and persistence calls are in-memory.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const dist = resolve(process.argv[2] ?? "app/dist");
const origin = "https://desktop.invalid";
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ locale:"zh-CN", viewport: { width: 1430, height: 620 }, reducedMotion: "reduce", serviceWorkers: "block" });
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
    const saved = [image];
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
          case "get_clipboard_favorites": return saved;
          case "add_favorite": saved.push(args.entry); return;
          case "set_clipboard_favorite_note":
            if (args.note === "failed") throw "模拟写入失败";
            saved.find(entry => entry.id === args.id).note = args.note;
            return;
          case "plugin:window|hide": window.calls.push([cmd]); return;
          case "plugin:event|listen": return 1;
          case "hub_import_clipboard":
            window.calls.push([cmd, args]);
            if (args.id === "path") throw "文件已移动";
            if (args.id === "img") return { ids: [23], undo: "", message: "已归档 1 个文件", errors: [] };
            return { ids: [11], undo: "undo", message: "已归档 1 个文件", errors: ["missing.txt · 文件不存在"] };
          case "hub_undo":
          case "show_filehub_window":
          case "copy_clipboard_image_text":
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
  await button("复制图片文字").click();
  await first.locator(".clipboard-tools [role=status]").waitFor();
  await button("存入文件库").click();
  await page.getByText("已归档 1 个文件").waitFor();
  assert.equal(await button("撤销").count(), 0);
  assert.deepEqual(await page.evaluate(() => window.calls), [
    ["hub_import_clipboard", { id: "native" }],
    ["show_filehub_window", { view: "archive:11" }],
    ["hub_undo", { token: "undo" }],
    ["copy_clipboard_files", { id: "native" }],
    ["hub_import_clipboard", { id: "path" }],
    ["copy_clipboard_image_text", { id: "img" }],
    ["hub_import_clipboard", { id: "img" }],
  ]);
  assert.deepEqual(errors, []);
  if (process.env.LAUNCHER_PREVIEWS_DIR) {
    await page.screenshot({ path: resolve(process.env.LAUNCHER_PREVIEWS_DIR, "clipboard-files.png") });
  }
  const note = page.getByRole("textbox", { name: "收藏备注" });
  const search = page.getByRole("textbox", { name: "搜索剪贴板" });
  await button("添加备注").click();
  await note.fill("登录页截图");
  await button("保存").click();
  await first.getByText("登录页截图").waitFor();
  await button("文本 2").click();
  const text = cards.filter({ hasText: "plain text" });
  await button("收藏", text).click();
  await button("添加备注", text).click();
  await note.fill("failed");
  await button("保存").click();
  await page.getByRole("alert").waitFor();
  assert.equal(await note.inputValue(), "failed");
  await note.fill("  每周同步模板  ");
  await note.press("Control+Enter");
  await text.getByText("每周同步模板").waitFor();
  await button("收藏 2").click();
  await search.fill("同步");
  assert.equal(await cards.count(), 1);
  await button("编辑备注").click();
  assert.equal(await note.inputValue(), "每周同步模板");
  await note.fill("不保存");
  await note.press("Escape");
  await note.waitFor({ state: "hidden" });
  await text.getByText("每周同步模板").waitFor();
  assert.equal(await page.evaluate(() => window.calls.length), 7);
  await text.getByText("plain text").click();
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), ["set_clipboard_text", { text: "plain text", suppressHistory: true }]);
  await search.fill("");
  await button("编辑备注", text).click();
  await note.fill("每周工作汇报");
  if (process.env.LAUNCHER_PREVIEWS_DIR) await page.screenshot({ path: resolve(process.env.LAUNCHER_PREVIEWS_DIR, "note-editor.png") });
  await button("保存").click();
  await text.getByText("每周工作汇报").waitFor();
  if (process.env.LAUNCHER_PREVIEWS_DIR) await page.screenshot({ path: resolve(process.env.LAUNCHER_PREVIEWS_DIR, "notes.png") });
  await button("编辑备注", text).click();
  await button("清空备注").click();
  await button("保存").click();
  await button("添加备注", text).waitFor();
  await button("文件 2").click();
  await button("收藏", first).click();
  await button("添加备注", first).click();
  await note.fill("客户文件");
  await button("保存").click();
  await first.getByText("客户文件").waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS clipboard, archive, favorite notes for images/text/files, search, errors, Escape, clear and original copy");
} finally {
  await browser.close();
}
