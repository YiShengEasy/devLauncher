// Exercise the actual island bundle in a 490 x 88 viewport with in-memory Tauri IPC.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const dist = resolve(process.argv[2] ?? "app/dist");
const origin = "https://island.invalid";
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 490, height: 88 }, reducedMotion: "reduce", serviceWorkers: "block" });
  const errors = [];
  page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
  page.setDefaultTimeout(4500);
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const file = resolve(dist, "." + url.pathname);
    if (url.origin !== origin || !file.startsWith(dist + sep)) return route.abort();
    return route.fulfill({ path: file });
  });
  await page.addInitScript(() => {
    const callbacks = new Map();
    const events = new Map();
    let seq = 0;
    window.isTauri = true;
    window.projects = [
      { projectId: "device", name: "设备管理服务的超长项目名称", running: true, startedAt: Date.now() },
      { projectId: "cloud", name: "云平台", running: false, startedAt: Date.now(), failedRunId: "run-7" },
    ];
    window.queries = 0;
    window.opens = [];
    window.send = (event, payload) => callbacks.get(events.get(event))({ event, payload });
    window.subscribed = key => events.has(key);
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "island" }, currentWebview: { label: "island" } },
      transformCallback: callback => { callbacks.set(++seq, callback); return seq; },
      async invoke(cmd, args) {
        switch (cmd) {
          case "plugin:event|listen":
            events.set(args.event, args.handler);
            return args.handler;
          case "plugin:event|unlisten":
            if (events.get(args.event) === args.eventId) events.delete(args.event);
            callbacks.delete(args.eventId);
            return;
          case "operations_island_activity":
            window.queries++;
            return structuredClone(window.projects);
          case "operations_status": throw Error("unexpected health check");
          case "show_operations_window": window.opens.push(args); return;
        }
      },
    };
  });
  await page.goto(origin + "/index.html?entry=island");
  const keyboard = page.getByRole("button", { name: "打开虚拟键盘" });
  const running = page.getByRole("button", { name: /打开运行中的项目：设备管理/ });
  const failed = page.getByRole("button", { name: "查看最近失败详情：云平台" });
  const checkBounds = async () => {
    const bounds = await page.locator(".island-activity").boundingBox();
    const label = await page.locator(".launcher-island-keyboard span").boundingBox();
    assert.ok(bounds.x + bounds.width < label.x && bounds.height <= 24, "keyboard and activity overlap");
    assert.equal(await page.locator(".launcher-island-actions button").count(), 7);
    assert.equal(await page.getByRole("button", { name: "文件库" }).count(), 1);
  };
  await keyboard.waitFor();
  assert.equal(await page.evaluate(() => window.queries), 0);
  await keyboard.hover();
  await running.waitFor();
  await failed.waitFor();
  await checkBounds();
  if (process.env.LAUNCHER_PREVIEWS_DIR) await page.screenshot({
    path: resolve(process.env.LAUNCHER_PREVIEWS_DIR, "island-activity.png"), animations: "disabled",
  });
  await page.evaluate(() => window.send("tauri://drag-enter", { paths: ["sample.png"], position: { x: 35, y: 55 } }));
  await page.getByText("松开以智能归档").waitFor();
  await page.waitForFunction(() => !window.subscribed("workflow-run-status"));
  assert.equal(await page.locator(".island-activity").count(), 0);
  await page.evaluate(() => window.send("tauri://drag-leave"));
  await failed.click();
  await page.waitForFunction(() => window.opens.length === 1 && !window.subscribed("workflow-run-status"));
  await keyboard.hover();
  await running.waitFor();
  await page.evaluate(() => {
    window.projects.pop();
    window.send("workflow-run-status", {});
  });
  await failed.waitFor({ state: "detached" });
  await checkBounds();
  await running.click();
  await page.waitForFunction(() => window.opens.length === 2 && !window.subscribed("workflow-run-status"));
  assert.deepEqual(await page.evaluate(() => window.opens), [{ projectId: "cloud", runId: "run-7" }, { projectId: "device" }]);
  assert.deepEqual(errors, []);
  console.log("PASS island status, navigation, workflow refresh, file drag and collapsed idle");
} finally {
  await browser.close();
}
