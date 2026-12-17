// Run after a Vite build: node scripts/test-screenrecord-ui.mjs <dist-directory>
// Uses Playwright from the test environment. No server, Tauri, or desktop access.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";
import { access } from "node:fs/promises";

const { chromium } = createRequire(import.meta.url)("playwright");
const dist = resolve(process.argv[2] ?? "app/dist");
await access(resolve(dist, "index.html"));
const origin = "https://screenrecord.invalid";
const path = "/mock/Movies/DevLauncher/双屏验证.mov";
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});

try {
  const page = await browser.newPage({
    viewport: { width: 520, height: 466 }, serviceWorkers: "block",
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    const file = resolve(dist, "." + url.pathname);
    if (url.origin !== origin || !file.startsWith(dist + sep)) return route.abort();
    await route.fulfill({ path: file });
  });
  await page.addInitScript(() => {
    const callbacks = new Map();
    const listeners = new Map();
    const screens = [
      { id: "10:retina", primary: true, name: "内建显示器", x: 0, y: 0,
        width: 2880, height: 1800, layoutWidth: 1440, layoutHeight: 900 },
      { id: "20:external", primary: false, name: "外接显示器", x: 1440, y: 0,
        width: 1920, height: 1080, layoutWidth: 1920, layoutHeight: 1080 },
    ];
    const mock = window.recorder = {
      calls: [], connected: true,
      status: { phase: "idle", displayId: null, elapsedMs: 0, path: null, error: null },
      change(patch) {
        this.status = { ...this.status, ...patch };
        const event = "screenrecord-status";
        const id = listeners.get(event);
        callbacks.get(id)({ event, id, payload: this.status });
      },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "screenrecord" }, currentWebview: { label: "screenrecord" } },
      transformCallback(callback) {
        const id = callbacks.size + 1;
        callbacks.set(id, callback);
        return id;
      },
      async invoke(cmd, args) {
        mock.calls.push([cmd, args]);
        switch (cmd) {
          case "load_config": return { pages: [] };
          case "plugin:event|listen":
            listeners.set(args.event, args.handler);
            return args.handler;
          case "screenrecord_displays": return mock.connected ? screens : screens.slice(0, 1);
          case "screenrecord_status": return mock.status;
          case "screenrecord_start":
            mock.change({ phase: "starting", displayId: args.displayId, elapsedMs: 0, path: null, error: null });
            return mock.status;
          case "screenrecord_stop":
            mock.change({ phase: "stopping" });
            return mock.status;
          case "plugin:window|hide":
          case "plugin:window|show":
          case "control_main_window":
          case "plugin:opener|reveal_item_in_dir":
          case "open_macos_permission_settings":
          case "set_clipboard_text":
            return;
          default: throw new Error("Unexpected Tauri command " + cmd);
        }
      },
    };
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const calls = cmd => page.evaluate(name => window.recorder.calls.filter(([c]) => c === name), cmd);
  const change = patch => page.evaluate(data => window.recorder.change(data), patch);
  const snapshot = async name => {
    if (process.env.SCREENRECORD_PREVIEWS_DIR) {
      await page.screenshot({ animations: "disabled", path: resolve(process.env.SCREENRECORD_PREVIEWS_DIR, name + ".png") });
    }
  };
  await page.goto(origin + "/index.html?view=screenrecord");
  const main = button("选择显示器 1 内建显示器");
  const external = button("选择显示器 2 外接显示器");
  await external.waitFor();
  assert.equal(await main.getAttribute("aria-pressed"), "true");
  const [a, b] = await Promise.all([main.boundingBox(), external.boundingBox()]);
  assert.ok(a.x + a.width < b.x && a.width < b.width);
  await page.getByText("2880 × 1800", { exact: true }).waitFor();
  await external.click();
  assert.equal(await external.getAttribute("aria-pressed"), "true");
  await snapshot("selected");

  await page.evaluate(() => { window.recorder.connected = false; });
  await button("刷新显示器").click();
  await page.getByText(/原显示器已断开/).waitFor();
  assert.equal(await main.getAttribute("aria-pressed"), "false");
  assert.ok(await button("开始录制").isDisabled());
  assert.deepEqual(await calls("screenrecord_start"), []);
  await snapshot("disconnected");

  await page.evaluate(() => { window.recorder.connected = true; });
  await button("刷新显示器").click();
  await page.getByRole("button", { name: /副屏.*外接显示器/ }).click();
  await button("开始录制").click();
  await page.getByText("正在准备", { exact: true }).waitFor();
  assert.deepEqual(await calls("screenrecord_start"), [["screenrecord_start", { displayId: "20:external" }]]);
  assert.equal((await calls("plugin:window|hide")).length, 1);
  assert.deepEqual(await calls("control_main_window"), [["control_main_window", { action: "hide" }]]);
  await change({ phase: "recording", elapsedMs: 73_000 });
  await page.getByText("00:01:13").waitFor();
  assert.ok(await main.isDisabled() && await external.isDisabled());
  await snapshot("recording");
  await button("停止并保存").click();
  await page.getByText("正在保存", { exact: true }).waitFor();
  assert.ok(await button("正在保存…").isDisabled());
  assert.equal((await calls("screenrecord_stop")).length, 1);
  await change({ phase: "saved", path });
  await page.getByText("录制已保存", { exact: true }).waitFor();
  await snapshot("saved");
  await page.setViewportSize({ width: 420, height: 390 });
  assert.ok(await button("复制路径").evaluate(el =>
    el.getBoundingClientRect().bottom <= document.querySelector("footer").getBoundingClientRect().top));
  await snapshot("saved-compact");
  await button("在访达中显示").click();
  await button("复制路径").click();
  await button("路径已复制").waitFor();
  assert.deepEqual(await calls("plugin:opener|reveal_item_in_dir"),
    [["plugin:opener|reveal_item_in_dir", { paths: [path] }]]);
  assert.deepEqual(await calls("set_clipboard_text"),
    [["set_clipboard_text", { text: path, suppressHistory: true }]]);

  await change({ phase: "error", error: "请在系统设置「隐私与安全性 → 屏幕与系统音频录制」允许 DevLauncher 录屏，必要时重新打开应用", path: null });
  assert.ok(await button("打开系统设置").evaluate(el => {
    const bounds = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
  }));
  await button("打开系统设置").click();
  assert.deepEqual(await calls("open_macos_permission_settings"),
    [["open_macos_permission_settings", { permission: "screenRecording" }]]);
  await snapshot("permission");
  assert.equal(await page.locator(".rec-content").evaluate(el => el.scrollWidth > el.clientWidth), false);
  assert.deepEqual(errors, []);
  console.log("PASS: Retina layout, secondary display, disconnect, start, stop, save, reveal, copy, permission");
} finally {
  await browser.close();
}
