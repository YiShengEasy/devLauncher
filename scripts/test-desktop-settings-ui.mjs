// Run with a Vite build. All window, event and persistence calls are in-memory.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const dist = resolve(process.argv[2] ?? "app/dist");
const origin = "https://desktop.invalid";
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1160, height: 648 }, reducedMotion: "reduce", serviceWorkers: "block" });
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
    let config = JSON.parse(localStorage.getItem("demo") ?? '{"pages":[{"name":"开发","keys":{}}]}');
    let snapshot = { tokens: [{ id: "a", name: "演示账号" }], revision: "1" };
    const callbacks = new Map();
    let sequence = 0;
    let restoreHandler, settingsHandler;
    window.openAccounts = () => callbacks.get(settingsHandler)({event: "open-settings", payload: "webaccounts"});
    window.restoreTokens = () => {
      snapshot = { tokens: [{ id: "cloud", name: "云端账号" }], revision: "restored" };
      callbacks.get(restoreHandler)({ event: "totp-restored", payload: null });
    };
    window.scales = [];
    window.saves = 0;
    window.changes = [];
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label }, currentWebview: { label } },
      transformCallback: callback => { callbacks.set(++sequence, callback); return sequence; },
      async invoke(cmd, args) {
        switch (cmd) {
          case "load_config": return structuredClone(config);
          case "get_window_pin_state": return { label, supported: true, pinned: false };
          case "plugin:event|listen":
            if (args.event === "open-settings") settingsHandler = args.handler;
            if (args.event === "totp-restored") restoreHandler = args.handler;
            return args.handler;
          case "plugin:event|unlisten": callbacks.delete(args.eventId); return;
          case "plugin:window|is_visible": return true;
          case "plugin:window|is_minimized": return false;
          case "list_installed_plugins":
          case "sync_global_binding_shortcuts": return [];
          case "save_config":
            window.saves++;
            config = structuredClone(args.config);
            localStorage.setItem("demo", JSON.stringify(config));
            return config;
          case "set_keyboard_scale": window.scales.push(args.scale); return;
          case "load_totp_tokens": return structuredClone(snapshot);
          case "totp_codes": return { step: Math.floor(Date.now() / 30000), codes: { a: "123456", local: "345678", cloud: "654321" } };
          case "change_totp_tokens": {
            if (args.revision !== snapshot.revision) throw Error("stale");
            const { kind, id, name, secret } = args.change;
            window.changes.push({ kind, id, name, hasSecret: secret !== undefined });
            if (kind === "add") snapshot.tokens.push({ id: "local", name });
            else if (kind === "edit") snapshot.tokens.find(token => token.id === id).name = name;
            else if (kind === "delete") snapshot.tokens = snapshot.tokens.filter(token => token.id !== id);
            else throw Error("unexpected change");
            snapshot.revision += "1";
            return structuredClone(snapshot);
          }
        }
      },
    };
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const shot = async name => {
    if (process.env.LAUNCHER_PREVIEWS_DIR) await page.screenshot({
      path: resolve(process.env.LAUNCHER_PREVIEWS_DIR, name + ".png"), animations: "disabled",
    });
  };
  await page.goto(origin + "/index.html");
  await button("设置").click();
  const size = page.getByRole("group", { name: "键盘大小" });
  const slider = size.getByRole("slider", { name: "自定义键盘大小" });
  await size.getByRole("button", { name: "大", exact: true }).click();
  await page.waitForFunction(() => window.scales[0] === 115);
  await shot("size");
  const box = await slider.boundingBox();
  await page.mouse.move(box.x + box.width * .7, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * .2, box.y + box.height / 2, { steps: 12 });
  assert.equal(await page.evaluate(() => window.saves), 1);
  await page.mouse.up();
  await page.waitForFunction(() => window.scales.length === 2);
  assert.equal(await page.evaluate(() => window.saves), 2);
  const saved = await page.evaluate(() => window.scales.at(-1));
  assert.ok(saved >= 80 && saved < 100);
  await page.reload();
  await button("设置").click();
  assert.equal(await slider.inputValue(), String(saved));
  await page.evaluate(() => window.openAccounts());
  await page.getByText("Chrome 自动填入设置").click();
  await page.getByText("com.devlauncher.webaccounts", { exact: true }).waitFor();
  assert.equal(await button("网页账号").getAttribute("aria-pressed"), "true");
  await shot("accounts");
  await button("外观").click();
  await page.evaluate(() => window.openAccounts());
  await page.getByText("Chrome 自动填入设置").waitFor();
  await page.setViewportSize({ width: 400, height: 560 });
  await page.goto(origin + "/index.html?view=totp");
  await page.getByText("123 456").waitFor();
  await page.getByText("令牌密钥随云端快照上传和恢复").waitFor();
  await shot("tokens");
  await button("编辑 演示账号").click();
  assert.equal(await page.locator('input[type="password"]').inputValue(), "");
  await page.locator('input[name="name"]').fill("演示二");
  await button("保存").click();
  await button("删除 演示二").click();
  assert.equal(await page.evaluate(() => window.changes.at(-1).hasSecret), false);
  await button("取消").click();
  assert.equal(await page.evaluate(() => window.changes.length), 1);
  await button("删除 演示二").click();
  await button("删除令牌").click();
  await page.getByText("暂无令牌").waitFor();
  await button("添加令牌").click();
  await page.locator('input[name="name"]').fill("本地账号");
  await page.locator('input[type="password"]').fill("ABCD2345");
  await button("添加").click();
  await page.getByText("345 678").waitFor();
  assert.equal(await page.evaluate(() => window.changes.at(-1).hasSecret), true);
  await button("编辑 本地账号").click();
  await page.evaluate(() => window.restoreTokens());
  await page.getByText("654 321").waitFor();
  assert.equal(await page.locator("form").count(), 0);
  assert.equal(await page.getByText("本地账号").count(), 0);
  await button("编辑 云端账号").click();
  await page.locator('input[name="name"]').fill("已恢复账号");
  await button("保存").click();
  await button("编辑 已恢复账号").waitFor();
  assert.deepEqual(await page.evaluate(() => window.changes.map(c => c.kind)), ["edit", "delete", "add", "edit"]);
  assert.deepEqual(errors, []);
  console.log("PASS size preset, drag-once, reload, token CRUD and refresh after cloud restore");
} finally {
  await browser.close();
}
