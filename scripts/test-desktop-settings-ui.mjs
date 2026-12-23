// Run with a Vite build. All window, event and persistence calls are in-memory.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const dist = resolve(process.argv[2] ?? "app/dist");
const origin = "https://desktop.invalid";
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1160, height: 648 }, reducedMotion: "no-preference", serviceWorkers: "block" });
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
    let config = JSON.parse(localStorage.getItem("demo") ?? '{"pages":[{"name":"开发","keys":{}},{"name":"网站","keys":{}}]}');
    let snapshot = { tokens: [{ id: "a", name: "演示账号" }], revision: "1" };
    const callbacks = new Map();
    let sequence = 0;
    let restoreHandler, settingsHandler, themeHandler;
    window.switchTheme = payload => callbacks.get(themeHandler)({ event: "theme-config-changed", payload });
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
          case "get_clipboard_history": {
            window.previewRequest = args.previews;
            const data = document.createElement("canvas").toDataURL("image/jpeg").split(",")[1];
            return [{ kind: "image", id: "original", width: 1920, height: 1080, data }];
          }
          case "get_clipboard_favorites": return [];
          case "add_favorite": window.favoriteRequest = args; return;
          case "copy_clipboard_entry": window.copyRequest = args; return;
          case "load_config": return structuredClone(config);
          case "check_environment": {
            (window.scopes ??= []).push(args.scope);
            const ids = args.scope === "startup" ? ["node", "codex"] : ["node", "npm", "codex", "workbuddy"];
            if (args.scope === "all") ids.push("screen", "accessibility", "input", "docker",
              "podman", "chrome", "translation", "freerdp", "ffmpeg", "ngrok");
            return ids.map(id => {
              if (window.installed?.includes(id)) return { id, state: "ready", detail: "已安装" };
              if (id === "node") return { id, state: "outdated", detail: "v20.18.0 · 需升级" };
              if (id === "screen" && window.granted) return { id, state: "ready", detail: "已授权" };
              if (id === "npm") return { id, state: "ready", detail: "已找到 npm" };
              return { id, state: "missing", detail: ["screen", "accessibility", "input"].includes(id) ? "未授权" : "未检测到" };
            });
          }
          case "open_macos_permission_settings": window.granted = args.permission === "screenRecording"; return;
          case "plugin:opener|open_url": window.opened = args.url; return;
          case "codex_lan_acceleration": {
            (window.accelerationCalls ??= []).push(args.install);
            if (args.install) {
              if (!localStorage.preset && window.accelerationCalls.filter(Boolean).length === 1) throw "下载失败";
              window.accelerationInstalled = true;
            }
            return { installed: !!window.accelerationInstalled, legacy: !!localStorage.preset, arch: "arm64" };
          }
          case "codex_remote_control":
            if (args.request.action === "start") {
              (window.starts ??= []).push(args.request.options);
              return { running: false, stopping: false };
            }
            if (args.request.action !== "status") throw new Error("Unexpected remote action");
            return { running: false, stopping: false, suggestedIp: "192.168.1.8",
              background: { installed: !!localStorage.preset },
              suggestedFrpc: localStorage.preset ? { origin: "https://preset.invalid", frpc: "/demo/frpc", frpcConfig: "/demo/frpc.toml" } : undefined };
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
          case "set_keyboard_scale":
            window.scales.push(args.scale);
            window.keyboardSkin = args.keyboardSkin;
            return;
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
  const checkSurface = async (selector, skin) => {
    await page.locator('html[data-keyboard-skin="' + skin + '"] ' + selector).first().waitFor();
    const [bg, text] = await page.locator(selector).first().evaluate(el => {
      const style = getComputedStyle(el);
      return [style.backgroundColor, style.color];
    });
    assert.deepEqual([bg, text], skin === "silver"
      ? ["rgb(237, 237, 237)", "rgb(37, 37, 37)"]
      : ["rgb(37, 41, 50)", "rgb(241, 244, 249)"], selector + " " + skin);
  };
  const checkPageFeedback = async () => {
    const target = page.locator('.keyboard-key[data-key="A"]');
    const iconBounds = () => target.locator(".launcher-icon").evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()));
    const initialIcons = await iconBounds();
    const surface = () => target.evaluate(el => {
      const key = getComputedStyle(el);
      const layer = getComputedStyle(el, "::before");
      return { border: key.borderColor, rim: layer.borderWidth, face: key.backgroundColor, tint: layer.backgroundColor };
    });
    await page.mouse.move(2, 2);
    const idle = await surface();
    await target.hover();
    await target.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)));
    const over = await surface();
    assert.equal(over.border, idle.border);
    assert.equal(over.rim, "0px");
    assert.notDeepEqual(over, idle);
    await button("网站").hover();
    assert.deepEqual(await surface(), idle);
    await button("网站").click();
    await page.mouse.move(2, 2);
    assert.equal(await button("网站").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(".keyboard-pages button:focus").count(), 0);
    await page.keyboard.press("Tab");
    assert.equal(await button("开发").getAttribute("aria-pressed"), "true");
    assert.deepEqual(await iconBounds(), initialIcons);
    assert.equal(await page.locator('.keyboard-pages [aria-pressed="false"]:focus-visible').count(), 0);
    assert.equal(await page.locator('.keyboard-key[data-hover="true"]').count(), 0);
  };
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
  await checkPageFeedback();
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
  await size.getByRole("button", { name: "标准" }).click();
  await button("实体键帽 · 雾银").click();
  await page.waitForFunction(() => window.keyboardSkin === "silver");
  await page.setViewportSize({ width: 984, height: 490 });
  const opacity = page.getByRole("slider", { name: "面板不透明度" });
  assert.equal(await opacity.inputValue(), "88");
  await checkSurface(".theme-dialog-surface", "silver");
  await shot("keycap-settings");
  const opacityBox = await opacity.boundingBox();
  const saves = await page.evaluate(() => window.saves);
  await page.mouse.move(opacityBox.x + opacityBox.width * .5, opacityBox.y + opacityBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(opacityBox.x + opacityBox.width * .72, opacityBox.y + opacityBox.height / 2, { steps: 10 });
  assert.equal(await page.evaluate(() => window.saves), saves);
  await page.mouse.up();
  await page.waitForFunction(n => window.saves === n + 1, saves);
  const savedOpacity = await opacity.inputValue();
  assert.notEqual(savedOpacity, "88");
  await page.evaluate(() => {
    const config = JSON.parse(localStorage.demo);
    config.pages[0].keys = {
      A: { type: "builtin", name: "快捷记忆", feature: "quickmemory" },
      D: { type: "builtin", name: "JSON 助手", feature: "json" },
      Q: { type: "builtin", name: "动态口令", feature: "totp" },
      W: { type: "folder", name: "项目", target: "/demo" },
      E: { type: "builtin", name: "截图", feature: "screenshot" },
      R: { type: "builtin", name: "录屏", feature: "screenrecord" },
      C: { type: "builtin", name: "剪贴板", feature: "clipboard" },
      F: { type: "app", name: "应用", target: "Demo.app", icon: "/devlauncher-icon.png" },
    };
    localStorage.demo = JSON.stringify(config);
  });
  await page.reload();
  const key = id => page.locator('.keyboard-key[data-key="' + id + '"]');
  const icons = page.locator(".keyboard-key .launcher-icon");
  const positions = () => icons.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  for (const skin of ["silver", "graphite"]) {
    await page.locator('.keyboard-shell[data-keycap="' + skin + '"]').waitFor();
    await key("F").locator('img[src="/devlauncher-icon.png"]').waitFor();
    await page.mouse.move(2, 2);
    await page.waitForFunction(() => {
      const shell = document.querySelector(".keyboard-shell");
      return shell.style.opacity === "1" && new DOMMatrix(getComputedStyle(shell).transform).isIdentity;
    });
    await shot("keycap-" + skin);
    await checkPageFeedback();
    await key("S").click();
    await checkSurface(".binding-dialog", skin);
    await page.waitForFunction(() => document.querySelector(".binding-dialog")?.style.opacity === "1");
    await shot("binding-" + skin);
    await page.keyboard.press("Escape");
    await page.locator(".binding-dialog").waitFor({ state: "detached" });
    assert.equal(await icons.count(), 8);
    const before = await positions();
    const bounds = await key("A").boundingBox();
    assert.ok(Math.abs(bounds.width - 84) < 1 && Math.abs(bounds.height - 80) < 1);
    for (const id of ["A", "F", "D", "S"]) {
      await key(id).hover();
      assert.equal(await key(id).getAttribute("data-hover"), "true");
      assert.deepEqual(await positions(), before);
      assert.ok(await icons.evaluateAll(nodes => nodes.every(n => !n.getAnimations({ subtree: true }).length)));
      assert.equal(await key(id).evaluate(el => getComputedStyle(el).filter), "none");
      assert.equal(await key(id).evaluate(el => getComputedStyle(el).transform), "none");
    }
    await page.keyboard.down("s");
    assert.equal(await key("S").getAttribute("data-pressed"), "true");
    assert.deepEqual(await positions(), before);
    await page.keyboard.up("s");
    assert.equal(await key("S").getAttribute("data-pressed"), null);
    await key("A").hover();
    await page.mouse.down();
    assert.deepEqual(await positions(), before);
    await key("D").hover();
    await page.locator('.keyboard-ghost[data-keycap="' + skin + '"]').waitFor();
    await page.mouse.up();
    await key("D").locator('[data-glyph="' + (skin === "silver" ? "quickmemory" : "json") + '"]').waitFor();
    await button("设置").click();
    await checkSurface(".theme-dialog-surface", skin);
    assert.equal(await opacity.inputValue(), savedOpacity);
    if (skin === "silver") {
      await button("实体键帽 · 石墨").click();
      await page.waitForFunction(() => window.keyboardSkin === "graphite");
      await button("关闭设置").click();
    }
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 840, height: 420 });
  await classic.click();
  const labels = page.getByRole("switch", { name: "显示图标下方的名称" });
  await labels.click();
  await button("关闭设置").click();
  await key("A").hover();
  assert.equal(await page.locator(".keyboard-key .key-name, .keyboard-key .minimal-icon").count(), 0);
  assert.ok(await key("A").evaluate(el => parseFloat(getComputedStyle(el, "::before").transitionDuration) <= .001));
  await shot("keycap-compact");
  await button("设置").click();
  await minimal.click();
  await labels.click();
  await button("原版").click();
  await page.waitForFunction(() => window.keyboardSkin === "original");
  assert.equal(await page.locator("html").evaluate(el => getComputedStyle(el).getPropertyValue("--theme-bg-solid")), "#17130f");
  await page.setViewportSize({ width: 1160, height: 648 });
  assert.equal(await page.locator(".keyboard-shell").getAttribute("data-keycap"), null);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.demo).theme.bgColor), "#17130f");
  assert.equal(await minimal.getAttribute("aria-pressed"), "true");
  console.log("PASS physical keyboard skins, reload, stable icon geometry, drag and original theme");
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
  await page.evaluate(() => window.switchTheme({ iconSkin: "classic", keyboardSkin: "silver" }));
  await tokenIcon.waitFor({ state: "detached" });
  await checkSurface(".totp-panel", "silver");
  await shot("tokens-silver");
  await page.evaluate(() => window.switchTheme({ iconSkin: "minimal", keyboardSkin: "graphite" }));
  await tokenIcon.waitFor();
  await checkSurface(".totp-panel", "graphite");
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
  await page.evaluate(() => { localStorage.demo = JSON.stringify({ pages: [], theme: { keyboardSkin: "silver" } }); });
  await page.setViewportSize({ width: 984, height: 490 });
  await page.goto(origin + "/index.html");
  await button("创建键盘").waitFor();
  assert.equal(await page.evaluate(() => window.scopes), undefined);
  await page.waitForFunction(() => document.querySelector(".keyboard-shell").style.opacity === "1");
  await shot("welcome");
  await button("检查环境与权限").click();
  await page.getByText("可选 · AI 会话与兼容服务",{exact:true}).click();
  await page.locator('[data-check="node"][data-state="outdated"]').waitFor();
  assert.equal(await page.locator("[data-check]").count(), 14);
  await page.waitForTimeout(300);
  await shot("environment");
  await page.locator('[data-check="node"] button').click();
  assert.equal(await page.evaluate(() => window.opened), "https://nodejs.org/en/download");
  await page.locator('[data-check="screen"] button').click();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.locator('[data-check="screen"][data-state="ready"]').waitFor();
  await button("配置连接 →").click();
  await page.waitForFunction(() => document.querySelector("#cr-ip")?.value === "192.168.1.8");
  await shot("local-network");
  assert.equal(await page.evaluate(() => window.accelerationCalls), undefined);
  assert.equal(await page.locator(".cr-acceleration").count(), 0);
  await button("公网 HTTPS").click();
  assert.ok(await page.locator(".cr-start button").isDisabled());
  await page.locator("#cr-origin").fill("https://demo.invalid");
  assert.equal(await page.evaluate(()=>window.accelerationCalls), undefined);
  await button("兼容模式").click();
  await page.locator(".cr-optional summary").click();
  await button("安装直连组件").waitFor();
  assert.deepEqual(await page.evaluate(() => window.accelerationCalls), [false]);
  await button("安装直连组件").click();
  await page.locator(".cr-acceleration [role=alert]").waitFor();
  assert.ok(await button("开启服务").isEnabled());
  await button("重试安装").click();
  await page.locator(".cr-acceleration .cr-ok").waitFor();
  assert.deepEqual(await page.evaluate(() => window.accelerationCalls), [false, true, true]);
  assert.equal(await page.evaluate(() => window.starts), undefined);
  assert.equal(await page.evaluate(() => localStorage.getItem("codex-remote-settings-v1")), null);
  assert.equal(await page.locator("#cr-origin").inputValue(), "https://demo.invalid");
  await shot("lan-acceleration");
  assert.ok(await page.locator(".cr-start button").isEnabled());
  assert.ok(await page.evaluate(() => window.scopes.every(scope => scope === "all")));
  await button("开启服务").click();
  await button("重新检查并启动").waitFor();
  assert.deepEqual(await page.locator("[data-dependency]").evaluateAll(rows => rows.map(row => row.dataset.dependency)), ["node", "codex"]);
  assert.equal(await page.evaluate(() => window.scopes.at(-1)), "startup");
  assert.equal(await page.evaluate(() => window.starts), undefined);
  await button("重新检查并启动").scrollIntoViewIfNeeded();
  await shot("on-demand");
  await page.locator('[data-dependency="codex"] button').click();
  assert.equal(await page.evaluate(() => window.opened), "https://openai.com/codex/");
  await page.locator(".cr-checks summary").click();
  await page.waitForFunction(() => window.scopes.at(-1) === "remote");
  assert.equal(await page.evaluate(() => localStorage.getItem("codex-remote-settings-v1")), null);
  await page.evaluate(() => { window.installed = ["node", "codex"]; });
  await button("重新检查并启动").click();
  await page.waitForFunction(() => window.starts?.length === 1);
  assert.equal(await page.evaluate(() => window.starts[0].origin), "https://demo.invalid");
  assert.equal(await page.locator(".cr-requirements").count(), 0);
  await button("关闭设置").click();
  await button("创建键盘").click();
  await page.locator("button.keyboard-key").first().waitFor();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.demo).pages[0].name), "常用");
  const savedRemote = JSON.stringify({ options: { mode: "public", origin: "https://custom.invalid",
    frpc: "/demo/custom", frpcConfig: "/demo/custom.toml", codex: "/demo/cli", port: 48000 } });
  await page.evaluate(value => { localStorage.preset = "yes"; localStorage.setItem("codex-remote-settings-v1", value); }, savedRemote);
  await page.reload();
  await button("设置").click();
  await button("Codex 远程访问").click();
  await page.locator(".cr-background").waitFor();
  assert.equal(await page.locator("#cr-origin").inputValue(), "https://custom.invalid");
  await page.locator(".cr-optional summary").click();
  await button("复用已有组件").click();
  await page.locator(".cr-acceleration .cr-ok").waitFor();
  assert.deepEqual(await page.evaluate(() => window.accelerationCalls), [false, true]);
  assert.equal(await page.evaluate(() => window.starts), undefined);
  assert.ok((await page.locator("input").evaluateAll(inputs => inputs.map(i => i.value))).includes("/demo/custom.toml"));
  assert.equal(await page.evaluate(() => localStorage.getItem("codex-remote-settings-v1")), savedRemote);
  assert.equal(await page.evaluate(() => window.scopes), undefined);
  await page.evaluate(() => { window.installed = ["node"]; });
  await button("开启服务").click();
  await page.waitForFunction(() => window.starts?.length === 1);
  assert.equal(await page.evaluate(() => window.starts[0].codex), "/demo/cli");
  assert.equal(await page.evaluate(() => window.starts[0].frpcConfig), "/demo/custom.toml");
  console.log("PASS first launch, permission refresh, downloads, LAN and advanced remote settings");
  await page.goto(origin + "/index.html?view=clipboard");
  const image = page.locator('img[alt="剪贴板图片"]');
  await image.waitFor();
  assert.equal(await page.evaluate(() => window.previewRequest), true);
  await page.getByTitle("加入收藏").click();
  await page.waitForFunction(() => window.favoriteRequest?.fromHistory);
  const favorite = await page.evaluate(() => window.favoriteRequest.entry);
  assert.equal(favorite.id, "original");
  assert.equal(favorite.data, "");
  await image.click();
  await page.waitForFunction(() => window.copyRequest?.id === "original");
  console.log("PASS clipboard uses thumbnails and requests originals by ID");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(origin + "/index.html?entry=pet&view=pet");
  await page.waitForFunction(() => document.querySelector(".pet-siamese-frame img")?.naturalWidth > 0);
  const frame = page.locator(".pet-siamese-frame img");
  const first = await frame.getAttribute("src");
  assert.match(first, /\.webp\?/);
  await page.waitForFunction(src => document.querySelector(".pet-siamese-frame img").getAttribute("src") !== src, first);
  console.log("PASS pet frame decoding and playback");
  assert.deepEqual(errors, []);
  console.log("PASS size preset, drag-once, reload, token CRUD and refresh after cloud restore");
} finally {
  await browser.close();
}
