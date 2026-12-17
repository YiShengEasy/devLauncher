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
    window.stops = 0;
    window.recording = { phase: "recording", elapsedMs: 65000 };
    window.opens = [];
    window.send = (event, payload) => callbacks.get(events.get(event))({ event, payload });
    window.subscribed = key => events.has(key);
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "island" }, currentWebview: { label: "island" } },
      transformCallback: callback => { callbacks.set(++seq, callback); return seq; },
      async invoke(cmd, args) {
        switch (cmd) {
          case "load_config": return { theme: { iconSkin: "minimal" } };
          case "plugin:event|listen":
            events.set(args.event, args.handler);
            return args.handler;
          case "plugin:event|unlisten":
            if (events.get(args.event) === args.eventId) events.delete(args.event);
            callbacks.delete(args.eventId);
            return;
          case "screenrecord_status": return window.recording;
          case "screenrecord_stop":
            window.stops++;
            return window.recording = { phase: "stopping", elapsedMs: 66000 };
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
  await keyboard.locator('[data-glyph="keyboard"]').waitFor();
  await page.evaluate(() => window.send("theme-config-changed", { iconSkin: "classic" }));
  await keyboard.locator(".minimal-icon").waitFor({ state: "detached" });
  await page.evaluate(() => window.send("theme-config-changed", { iconSkin: "minimal" }));
  await keyboard.locator('[data-glyph="keyboard"]').waitFor();
  await page.getByRole("status", { name: "正在录屏" }).waitFor();
  const stop = page.getByRole("button", { name: "停止录屏并保存" });
  assert.equal(await stop.count(), 0);
  assert.equal(await page.evaluate(() => window.queries), 0);
  await keyboard.hover();
  await running.waitFor();
  await failed.waitFor();
  await checkBounds();
  const shortcuts = page.locator(".launcher-island-actions .minimal-icon");
  assert.deepEqual(await shortcuts.evaluateAll(nodes => nodes.map(node => node.dataset.glyph)),
    ["search", "clipboard", "screenshot", "screenrecord", "totp", "quickmemory", "operations"]);
  await page.evaluate(() => window.send("theme-config-changed", { iconSkin: "classic", keyboardSkin: "graphite" }));
  await shortcuts.first().waitFor({ state: "detached" });
  const panelColor = () => page.locator(".launcher-island").evaluate(el => getComputedStyle(el).backgroundColor);
  assert.equal(await panelColor(), "rgb(48, 52, 62)");
  assert.equal(await page.locator(".launcher-island .minimal-icon").count(), 0);
  assert.equal(await page.locator(".launcher-island-actions button > svg").count(), 7);
  await page.evaluate(() => window.send("theme-config-changed", { iconSkin: "minimal", keyboardSkin: "silver" }));
  await shortcuts.first().waitFor();
  assert.equal(await panelColor(), "rgb(250, 250, 250)");
  assert.equal(await shortcuts.count(), 7);
  await checkBounds();
  await stop.waitFor();
  assert.match(await stop.innerText(), /^01:\d\d$/);
  const hub = await page.getByRole("button", { name: "文件库" }).boundingBox();
  const stopBounds = await stop.boundingBox();
  const label = await page.locator(".launcher-island-keyboard span").boundingBox();
  assert.ok(label.x + label.width < stopBounds.x && stopBounds.x + stopBounds.width <= hub.x);
  if (process.env.LAUNCHER_PREVIEWS_DIR) await page.screenshot({
    path: resolve(process.env.LAUNCHER_PREVIEWS_DIR, "island-activity.png"), animations: "disabled",
  });
  await page.evaluate(() => window.send("tauri://drag-enter", { paths: ["sample.png"], position: { x: 35, y: 55 } }));
  await page.getByText("松开以智能归档").waitFor();
  assert.equal(await stop.count(), 0);
  await page.waitForFunction(() => !window.subscribed("project-run-summary"));
  assert.equal(await page.locator(".island-activity").count(), 0);
  await page.evaluate(() => window.send("tauri://drag-leave"));
  await stop.click();
  await page.getByText("保存中").waitFor();
  assert.equal(await page.evaluate(() => window.stops), 1);
  await page.evaluate(() => {
    window.recording = { phase: "saved", elapsedMs: 66000 };
    window.send("screenrecord-status", window.recording);
  });
  await page.getByText("保存中").waitFor({ state: "detached" });
  await failed.click();
  await page.waitForFunction(() => window.opens.length === 1 && !window.subscribed("project-run-summary"));
  await keyboard.hover();
  await running.waitFor();
  await page.evaluate(() => {
    window.projects.pop();
    window.send("project-run-summary", {});
  });
  await failed.waitFor({ state: "detached" });
  await checkBounds();
  await running.click();
  await page.waitForFunction(() => window.opens.length === 2 && !window.subscribed("project-run-summary"));
  assert.deepEqual(await page.evaluate(() => window.opens), [{ projectId: "cloud", runId: "run-7" }, { projectId: "device" }]);
  await page.evaluate(() => {
    window.projects.push({ name: "编译与检查", running: true, startedAt: Date.now(),
      progress: { runId: "job-4", step: 2, total: 4, waiting: false, startedAt: Date.now() } });
  });
  await keyboard.hover();
  const workflow = page.getByRole("button", { name: /编译与检查 · 执行 2\/4/ });
  await workflow.waitFor();
  await checkBounds();
  await page.evaluate(() => {
    window.projects[1].progress.waiting = true;
    window.send("project-run-summary", {});
  });
  await page.getByRole("button", { name: /编译与检查 · 等待 2\/4/ }).click();
  await page.waitForFunction(() => window.opens.length === 3);
  assert.deepEqual(await page.evaluate(() => window.opens[2]), { section: "tasks", runId: "job-4" });
  assert.deepEqual(errors, []);
  console.log("PASS island status, navigation, workflow refresh, file drag and collapsed idle");
} finally {
  await browser.close();
}
