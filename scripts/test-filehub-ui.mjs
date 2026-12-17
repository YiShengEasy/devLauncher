// Run against a Vite build, with in-memory Tauri commands and no filesystem access by the page.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const dist = resolve(process.argv[2] ?? "app/dist");
const origin = "https://filehub.invalid";
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1060, height: 698 }, serviceWorkers: "block" });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const file = resolve(dist, "." + url.pathname);
    if (url.origin !== origin || !file.startsWith(dist + sep)) return route.abort();
    return route.fulfill({ path: file });
  });
  await page.addInitScript(() => {
    const files = [1, 2, 3, 4].map(id => ({
      id, name: id + ".txt", path: "/demo/" + id + ".txt", kind: "文档", created: Date.now() - id * 1000,
      size: 200, project: "项目", tags: [], indexed: true, sensitive: id === 3, missing: id === 4,
    }));
    window.actions = [];
    window.requests = [];
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "filehub" }, currentWebview: { label: "filehub" } },
      transformCallback: () => 1,
      async invoke(cmd, args) {
        switch (cmd) {
          case "plugin:event|listen": return 1;
          case "hub_search": return files;
          case "hub_state": return { settings: { content: true, collections: [], folders: [] }, projects: [] };
          case "hub_action": window.actions.push(args); return;
          case "hub_preview":
            window.requests.push(args.id);
            if (args.id === 1) await new Promise(resolve => { window.finishFirst = resolve; });
            return { image: "", text: "内容 " + args.id };
        }
      },
    };
  });
  await page.goto(origin + "/index.html?view=filehub");
  const files = page.locator(".fh-file");
  const selected = page.locator('.fh-file[aria-selected="true"]');
  const menu = page.getByRole("menu");
  const command = name => page.getByRole("menuitem", { name });
  const button = name => page.getByRole("button", { name, exact: true });

  await files.first().click();
  await page.waitForFunction(() => !!window.finishFirst);
  await page.keyboard.press("ArrowDown");
  await page.getByText("内容 2").waitFor();
  await page.evaluate(() => window.finishFirst());
  await page.keyboard.press("Shift+F10");
  await menu.waitFor();
  assert.equal(await page.locator(".fh-excerpt").textContent(), "内容 2");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  await page.keyboard.press("Space");
  assert.deepEqual(await page.evaluate(() => window.actions.at(-1)), { ids: [2], action: "preview" });

  await page.keyboard.press("Shift+ArrowUp");
  await files.nth(1).click({ button: "right" });
  await command("复制路径").click();
  assert.deepEqual(await page.evaluate(() => window.actions.at(-1)), { ids: [2, 1], action: "path" });
  await files.nth(2).click({ button: "right" });
  assert.equal(await selected.count(), 1);
  assert.equal(await command("重新分析").getAttribute("aria-disabled"), "true");
  await command("移出文件库").click();
  await button("取消").click();
  assert.equal(await page.evaluate(() => window.actions.some(a => a.action === "forget")), false);
  await files.nth(3).click({ button: "right" });
  assert.equal(await command("打开").getAttribute("aria-disabled"), "true");
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => window.requests.some(id => id >= 3)), false);

  await page.setViewportSize({ width: 760, height: 500 });
  await files.nth(1).click();
  assert.equal(await page.locator(".fh-preview").count(), 0);
  await button("预览栏").click();
  await page.getByText("内容 2").waitFor();
  for (const selector of [".fh-results", ".fh-actions", ".fh-preview"]) {
    assert.ok(await page.locator(selector).evaluate(el => el.scrollWidth <= el.clientWidth), selector);
  }
  await button("更多操作").click();
  await command("详情").click();
  await page.getByLabel("备注").waitFor();
  assert.deepEqual(errors, []);
  console.log("File Hub preview, selection, context menu and narrow layout passed.");
} finally {
  await browser.close();
}
