// Run with a Vite build. All window, event and persistence calls are in-memory.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const dist = resolve(process.argv[2] ?? "app/dist");
const origin = "https://desktop.invalid";
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1160, height: 648 }, reducedMotion: "no-preference", serviceWorkers: "block" });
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
    Object.defineProperty(navigator, "platform", { value: "MacIntel" });
    const label = new URLSearchParams(location.search).get("view") || "main";
    let config = JSON.parse(localStorage.getItem("demo") ?? '{"pages":[{"name":"开发","keys":{}}]}');
    let snapshot = { tokens: [{ id: "a", name: "演示账号" }], revision: "1" };
    const callbacks = new Map();
    let sequence = 0;
    let restoreHandler, settingsHandler, themeHandler;
    window.switchSkin = iconSkin => callbacks.get(themeHandler)({ event: "theme-config-changed", payload: { iconSkin } });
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
          case "set_window_pin_state": return { label: args.label, supported: true, pinned: args.pinned };
          case "plugin:event|listen":
            if (args.event === "open-settings") settingsHandler = args.handler;
            if (args.event === "totp-restored") restoreHandler = args.handler;
            if (args.event === "theme-config-changed") themeHandler = args.handler;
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
  // Reduced motion hides the key lift and shortens the global filter transition.
  await button("置顶").waitFor();
  await page.locator("button.keyboard-key").first().waitFor();
  await page.mouse.move(2, 2);
  await page.waitForFunction(() => {
    const shell = document.querySelector(".keyboard-shell");
    return shell.style.opacity === "1" && new DOMMatrix(getComputedStyle(shell).transform).isIdentity;
  });
  const controls = await page.locator(".keyboard-actions button, .keyboard-pages button").all();
  for (const target of [...controls, page.locator("button.keyboard-key").first()]) {
    const before = await target.boundingBox();
    const x = Math.floor(before.x + before.width / 2);
    const y = Math.ceil(before.y + before.height) - 1;
    await page.mouse.move(x, y);
    await target.evaluate(async el => {
      await Promise.all(el.getAnimations().map(animation => animation.finished));
    });
    await page.mouse.move(x + 1, y);
    const name = await target.getAttribute("title") ?? "keyboard key";
    assert.deepEqual(await target.boundingBox(), before, name + " moved on hover");
    assert.equal(await target.evaluate(el => el.matches(":hover")), true, name + " lost hover");
    assert.equal(await target.evaluate(el => getComputedStyle(el).filter), "none", name + " changed filter");
  }
  console.log("PASS stable keyboard toolbar and key edges on hover");
  const pin = button("置顶");
  const settingsBox = await button("设置").boundingBox();
  const pinBox = await pin.boundingBox();
  assert.equal(pinBox.width, settingsBox.width);
  assert.equal(pinBox.height, settingsBox.height);
  assert.equal(pinBox.y, settingsBox.y);
  assert.equal(await pin.getAttribute("aria-pressed"), "false");
  await pin.click();
  await page.locator('.window-pin-button[aria-pressed="true"][title="取消置顶"]').waitFor();
  assert.deepEqual(await pin.boundingBox(), pinBox);
  assert.equal(await pin.locator("path").first().getAttribute("fill"), "currentColor");
  await pin.click();
  await page.locator('.window-pin-button[aria-pressed="false"]').waitFor();
  assert.equal(await pin.locator("path").first().getAttribute("fill"), "none");
  console.log("PASS pin alignment, active and inactive states");
  await page.emulateMedia({ reducedMotion: "reduce" });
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
  const skins = page.getByRole("group", { name: "图标皮肤" });
  const classic = skins.getByRole("button", { name: "经典", exact: true });
  const minimal = skins.getByRole("button", { name: "简约", exact: true });
  assert.equal(await minimal.getAttribute("aria-pressed"), "true");
  assert.equal(await minimal.locator(".minimal-icon").count(), 3);
  await button("网页账号").locator('[data-glyph="webaccounts"]').waitFor();
  await classic.click();
  await page.waitForFunction(() => JSON.parse(localStorage.demo).theme.iconSkin === "classic");
  assert.equal(await page.locator(".dl-settings-nav .minimal-icon, .keyboard-actions .minimal-icon").count(), 0);
  await button("暖棕").click();
  await page.waitForFunction(() => JSON.parse(localStorage.demo).theme.bgColor === "#17130f");
  await page.reload();
  await button("设置").click();
  assert.equal(await classic.getAttribute("aria-pressed"), "true");
  assert.equal(await slider.inputValue(), String(saved));
  await minimal.click();
  await page.waitForFunction(() => JSON.parse(localStorage.demo).theme.iconSkin === "minimal");
  await button("插件").locator('[data-glyph="plugin"]').waitFor();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.demo).theme.bgColor), "#17130f");
  await shot("minimal-settings");
  console.log("PASS default skin, switching, independent theme preset and reload");
  await button("入口").click();
  const twoKeys = page.getByRole("switch", { name: "使用 Ctrl 两键快捷键" });
  assert.equal(await twoKeys.getAttribute("aria-checked"), "true");
  await twoKeys.click();
  await page.waitForFunction(() => JSON.parse(localStorage.demo).macCtrlShortcuts === false);
  await page.reload();
  await page.locator(".keyboard-hints kbd").filter({ hasText: "⌘ ⌥ + 按键" }).waitFor();
  await button("设置").click();
  await button("入口").click();
  assert.equal(await twoKeys.getAttribute("aria-checked"), "false");
  await twoKeys.click();
  await page.waitForFunction(() => JSON.parse(localStorage.demo).macCtrlShortcuts === true);
  await button("关闭设置").click();
  await page.locator(".keyboard-hints kbd").filter({ hasText: "Ctrl + 按键" }).waitFor();
  console.log("PASS macOS Ctrl shortcuts, legacy preference and reload");
  await button("设置").click();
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
  const tokenIcon = page.locator('[data-glyph="totp"]');
  await tokenIcon.waitFor();
  await page.evaluate(() => window.switchSkin("classic"));
  await tokenIcon.waitFor({ state: "detached" });
  await page.evaluate(() => window.switchSkin("minimal"));
  await tokenIcon.waitFor();
  assert.equal((await pin.boundingBox()).width, 24);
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
