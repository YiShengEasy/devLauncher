// Run against a Vite build. All projects, key bindings and Tauri calls stay in memory.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const dist = resolve(process.argv[2] ?? "app/dist");
const origin = "https://launcher.invalid";
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ locale:"zh-CN", viewport: { width: 860, height: 520 }, serviceWorkers: "block" });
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
    const label = new URLSearchParams(location.search).get("entry") ?? "main";
    const base = { workflowId: "demo", group: "演示", color: "blue", favorite: false, services: [] };
    const projects = [
      { ...base, id: "atlas-test", name: "Atlas", environment: "test", ports: [8888], favorite: true,
        launchPlans: [{ id: "shared", name: "SL · 共享服务", target: { type: "workflow", workflowId: "demo" } }] },
      { ...base, id: "atlas-prod", name: "Atlas API", environment: "production", ports: [9001] },
      { ...base, id: "boreal", name: "Boreal", environment: "test", ports: [8888] },
    ];
    let config = {
      theme: { iconSkin: "minimal" },
      pages: [{ name: "开发", keys: {
        Q: { type: "builtin", name: "令牌生成器", feature: "totp" },
        E: { type: "builtin", name: "格式工具", feature: "json" },
        R: { type: "folder", name: "项目", target: "/demo", openWith: "explorer" },
        A: { type: "builtin", name: "快捷记忆", feature: "quickmemory" },
        D: { type: "system", name: "锁屏", command: "lock" },
        F: { type: "app", name: "计算器", target: "/usr/bin/open", args: ["-a", "Calculator"] },
        G: { type: "url", name: "文档站", target: "https://docs.invalid/manual" },
      } }],
      workflows: [{ id: "demo", name: "示例服务", enabled: true, steps: [] }],
    };
    window.calls = [];
    window.unexpected = [];
    const callbacks = new Map();
    let sequence = 0;
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label }, currentWebview: { label } },
      transformCallback: fn => { callbacks.set(++sequence, fn); return sequence; },
      async invoke(cmd, args) {
        window.calls.push([cmd, args]);
        switch (cmd) {
          case "load_config": return structuredClone(config);
          case "extract_app_icons": {
            const canvas = document.createElement("canvas");
            canvas.height = canvas.width = 32;
            const ctx = canvas.getContext("2d");
            ctx.fillStyle = "#ffa530";
            ctx.fillRect(5, 2, 22, 28);
            ctx.fillStyle = "#fff";
            ctx.fillRect(8, 5, 16, 6);
            return { Calculator: canvas.toDataURL().split(",")[1] };
          }
          case "get_cached_favicons": return {};
          case "refresh_favicons": return {
            "https://docs.invalid": "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="#97eecc"/></svg>'),
          };
          case "get_window_pin_state": return { label, supported: true, pinned: false };
          case "plugin:event|emit":
            if (args.event === "interface-language") return;
            break;
          case "plugin:event|listen":
            if (args.event === "theme-config-changed") {
              window.switchSkin = iconSkin => callbacks.get(args.handler)({ event: args.event, payload: { iconSkin } });
            }
            return args.handler;
          case "plugin:event|unlisten": callbacks.delete(args.eventId); return;
          case "plugin:window|hide":
          case "show_operations_window":
          case "toggle_json_helper_window": return;
          case "hub_search":
            if (args.recent) return args.query && args.query !== "PDF" ? [] : [
              { id: 70, name: "上次查看.pdf", kind: "文档", created: 1, used: Date.now() },
            ];
            return args.query === "昨天的 PDF"
            ? [{ id: 72, name: "交付说明.pdf", project: "Atlas", kind: "文档", created: Date.now() }] : [];
          case "hub_action":
          case "copy_clipboard_entry":
          case "set_clipboard_text": return;
          case "search_clipboard_entries":
            return [
              { id: "c1", kind: "文本", title: "项目联调备忘", favorite: false },
              { id: "c2", kind: "图片", title: "图片 800 × 600", favorite: true },
              { id: "c3", kind: "文件", title: "报告.pdf", favorite: true },
            ].filter(item => (!args.favoritesOnly || item.favorite) && item.title.includes(args.query));
          case "load_quickmemory_data": return { customItems: [
            { id: "demo-command", category: "git", title: "查看本地修改", kind: "command",
              tags: ["变更"], value: "git diff --stat", detail: "本地改动" },
          ] };
          case "list_installed_plugins": return [];
          case "operations_search_project": {
            const project = projects.find(p => p.id === args.projectId);
            if (!project) throw Error("Unknown project");
            return [project, {projectId:project.id,ports:[],activeSessions:0}, 1];
          }
          case "operations_load": return { revision: 1, projects: structuredClone(projects) };
          case "operations_recent_projects": return [
            { projectId: "atlas-prod", startedAt: Date.now() - 6000 },
            { projectId: "boreal", startedAt: Date.now() - 2000 },
          ];
          case "operations_recent_failures": return [
            { projectId: "boreal", runId: "run-2", startedAt: Date.now() },
            { projectId: "atlas-test", runId: "run-1", startedAt: Date.now() - 5000 },
          ];
          case "sync_global_binding_shortcuts": return [];
          case "save_config":
            if (label === "main") return config = structuredClone(args.config);
            break;
        }
        // Capture even rejected calls caught by the UI. Only scoped status reads are allowed here. Never launch a service from a search query.
        window.unexpected.push(cmd);
        throw new Error("Unexpected command " + cmd);
      },
    };
  });
  const calls = cmd => page.evaluate(name => window.calls.filter(([c]) => c === name).map(([, args]) => args), cmd);
  const button = name => page.getByRole("button", { name, exact: true });
  const result = id => page.locator(`button[data-result-id="${id}"]`);
  const snapshot = async name => {
    if (process.env.LAUNCHER_PREVIEWS_DIR) await page.screenshot({
      path: resolve(process.env.LAUNCHER_PREVIEWS_DIR, name + ".png"), animations: "disabled",
    });
  };

  await page.goto(origin + "/index.html?entry=search");
  const input = page.getByLabel("搜索项目、文件、工具或键位", { exact: true });
  await result("project:atlas-test").waitFor();
  const projectFolder = result("project:atlas-test").locator('[data-glyph="folder"]');
  await projectFolder.waitFor();
  const initialReads = (await calls("load_config")).length;
  await page.evaluate(() => window.switchSkin("classic"));
  await projectFolder.waitFor({ state: "detached" });
  assert.equal(await page.locator(".launcher-search .minimal-icon").count(), 0);
  await page.evaluate(() => window.switchSkin("minimal"));
  await projectFolder.waitFor();
  assert.equal((await calls("load_config")).length, initialReads);
  assert.equal((await calls("plugin:event|listen")).filter(args => args.event === "theme-config-changed").length, 1);
  await snapshot("launcher");
  assert.deepEqual(await calls("operations_recent_projects"), []);
  assert.deepEqual(await calls("hub_search"), []);
  await button("最近文件").click();
  await result("file:70").waitFor();
  assert.deepEqual((await calls("hub_search")).at(-1), { query: "", recent: true });
  await input.fill("最近文件 PDF");
  await result("file:70").waitFor();
  assert.deepEqual((await calls("hub_search")).at(-1), { query: "PDF", recent: true });
  await input.press("Escape");
  assert.equal(await input.inputValue(), "");
  await input.press("Alt+2");
  await result("project:atlas-prod").waitFor();
  await result("project:atlas-test").waitFor({ state: "detached" });
  assert.equal(await page.locator(".launcher-result").first().getAttribute("data-result-id"), "project:boreal");
  await input.fill("最近项目 8888");
  await result("project:atlas-prod").waitFor({ state: "detached" });
  assert.equal((await calls("operations_recent_projects")).length, 1);
  await button("清空搜索").click();
  await result("project:atlas-test").waitFor();
  await input.fill("Atlas");
  await result("project:boreal").waitFor({ state: "detached" });
  await result("project:atlas-prod").waitFor();
  await input.fill("atlas 测试 8888");
  await result("project:atlas-prod").waitFor({ state: "detached" });
  await result("project:atlas-test").waitFor();
  assert.equal(await result("project:boreal").count(), 0);
  assert.deepEqual(await calls("operations_recent_failures"), []);
  assert.deepEqual(await calls("show_operations_window"), []);
  await input.press("Enter");
  assert.deepEqual(await calls("show_operations_window"), [{ projectId: "atlas-test" }]);
  await button("最近失败").click();
  await result("failure:boreal:run-2").waitFor();
  await result("failure:atlas-test:run-1").waitFor();
  await input.fill("Atlas 最近失败");
  await result("failure:boreal:run-2").waitFor({ state: "detached" });
  await result("failure:atlas-test:run-1").click();
  assert.equal((await calls("operations_recent_failures")).length, 1);
  assert.deepEqual(await calls("show_operations_window"), [
    { projectId: "atlas-test" }, { projectId: "atlas-test", runId: "run-1" },
  ]);
  await button("内置工具").click();
  await result("builtin:json").waitFor();
  await result("builtin:json").locator('[data-glyph="json"]').waitFor();
  for (const id of ["projecttasks", "webaccounts", "screenshotai"]) {
    assert.equal(await result("builtin:" + id).count(), 0);
  }
  await snapshot("tools");
  await input.fill("项目任务");
  await result("builtin:projecttasks").waitFor();
  await input.fill("格式工具");
  assert.equal(await result("builtin:json").count(), 1);
  await result("builtin:json").click();
  assert.equal((await calls("toggle_json_helper_window")).length, 1);
  assert.equal((await calls("plugin:window|hide")).length, 3);
  await input.fill("atlas sl");
  await result("project:atlas-test").getByText(/启动方案 · SL/).waitFor();
  await input.press("Enter");
  assert.deepEqual((await calls("show_operations_window")).at(-1), { projectId: "atlas-test", planId: "shared" });
  assert.deepEqual(await page.evaluate(() => window.unexpected), []);

  await input.fill("文件：昨天的 PDF");
  await result("file:72").waitFor();
  await input.press("Alt+Space");
  await input.press("Meta+Enter");
  await input.fill("昨天的 PDF");
  await result("file:72").waitFor();
  await input.press("Enter");
  assert.deepEqual(await calls("hub_action"), ["preview", "reveal", "open"].map(action => ({ ids: [72], action })));
  assert.deepEqual(await page.evaluate(() => window.unexpected), []);
  // Ordinary project, tool and file searches never fetch private history.
  assert.deepEqual(await calls("search_clipboard_entries"), []);
  assert.deepEqual(await calls("load_quickmemory_data"), []);
  const fileRequests = (await calls("hub_search")).length;
  await input.press("Alt+4");
  await result("clipboard:c1").waitFor();
  await button("仅收藏").click();
  await result("clipboard:c1").waitFor({ state: "detached" });
  await result("clipboard:c2").waitFor();
  assert.deepEqual((await calls("search_clipboard_entries")).at(-1), { query: "", favoritesOnly: true });
  assert.ok(await page.locator(".launcher-search-bar").evaluate(el => el.scrollWidth <= el.clientWidth));
  await snapshot("launcher-clipboard");
  await input.press("Enter");
  await button("剪贴记录").click();
  await result("clipboard:c3").click();
  await input.fill("剪贴板：联调");
  await result("clipboard:c1").waitFor();
  await input.press("Enter");
  assert.deepEqual(await calls("copy_clipboard_entry"), [{ id: "c2" }, { id: "c3" }, { id: "c1" }]);
  await input.press("Alt+5");
  await result("memory:linux-ls").waitFor();
  await input.fill("命令：查看本地修改");
  await result("memory:demo-command").waitFor();
  await snapshot("launcher-command");
  await input.press("Enter");
  assert.deepEqual(await calls("set_clipboard_text"), [{ text: "git diff --stat", suppressHistory: true }]);
  assert.equal((await calls("load_quickmemory_data")).length, 1);
  assert.equal((await calls("hub_search")).length, fileRequests);
  assert.doesNotMatch(await page.evaluate(() => localStorage.getItem("devlauncher.recentActions") || ""), /clipboard:|memory:|项目联调备忘|查看本地修改/);
  await input.press("Alt+4");
  await result("clipboard:c1").waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await result("clipboard:c1").waitFor({ state: "detached" });
  assert.equal(await input.inputValue(), "");
  assert.deepEqual(await page.evaluate(() => window.unexpected), []);
  await page.setViewportSize({ width: 920, height: 540 });
  await page.goto(origin + "/index.html");
  await button("项目工作台").click();
  const key = page.getByRole("button", { name: /^Q\b/ });
  await key.waitFor();
  const checkKeyboard = async () => {
    const keys = page.locator(".keyboard-key[data-key]");
    assert.equal(await keys.count(), 36);
    assert.ok(await keys.evaluateAll(nodes => nodes.every(node => {
      const r = node.getBoundingClientRect();
      return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight
        && node.clientHeight + 1 >= node.scrollHeight && node.clientWidth + 1 >= node.scrollWidth;
    })));
  };
  await checkKeyboard();
  assert.equal(await page.locator('.keyboard-actions [data-glyph="operations"]').count(), 1);
  assert.equal(await page.locator('.keyboard-key[data-key="A"] [data-glyph="quickmemory"]').count(), 1);
  assert.equal(await page.locator('.keyboard-key[data-key="E"] [data-glyph="json"]').count(), 1);
  assert.equal(await page.locator('.keyboard-key[data-key="D"] .minimal-icon').count(), 0);
  assert.equal(await page.locator('.keyboard-key[data-key="D"] .lucide-lock-keyhole').count(), 1);
  // Compare the actual raster too. A fixed DOM rect can hide a one-pixel jump
  // when the compositor promotes an SVG or bitmap into a separate layer.
  const pixels = async clip => {
    const png = await page.screenshot({ clip, scale: "device" });
    return page.evaluate(async bytes => {
      const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
      const canvas = new OffscreenCanvas(image.width, image.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      image.close();
      return Array.from(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
    }, [...png]);
  };
  const checkStableIcon = async control => {
    await page.mouse.move(1, 1);
    const art = control.locator(".launcher-icon");
    const settle = () => control.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)));
    await settle();
    const bounds = await control.boundingBox();
    const clip = await art.boundingBox();
    const before = await pixels(clip);
    const compare = async () => {
      assert.deepEqual(await art.boundingBox(), clip);
      assert.deepEqual(await control.boundingBox(), bounds);
      const after = await pixels(clip);
      // The translucent key surface may change behind the artwork.
      const delta = after.reduce((max, value, i) => Math.max(max, Math.abs(before[i] - value)), 0);
      assert.ok(delta <= 38, "icon pixel shift or brightness jump: " + delta);
    };
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height - 1);
    assert.equal(await control.evaluate(el => el.matches(":hover") && getComputedStyle(el).filter === "none"), true);
    assert.deepEqual(await art.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.opacity, style.transform, style.filter, el.getAnimations({ subtree: true }).length];
    }), ["1", "none", "none", 0]);
    await compare();
    await settle();
    await compare();
    await page.mouse.move(1, 1);
    await settle();
    await compare();
  };
  for (const id of ["F", "G"]) {
    const img = page.locator('.keyboard-key[data-key="' + id + '"] img.launcher-icon');
    await img.evaluate(el => el.decode());
    assert.ok((await img.getAttribute("src")).startsWith(id === "F" ? "data:image/png;" : "data:image/svg+xml;"));
  }
  for (const id of ["R", "D", "F", "G"]) await checkStableIcon(page.locator('.keyboard-key[data-key="' + id + '"]'));
  assert.deepEqual(await calls("extract_app_icons"), [{ targets: ["Calculator"] }]);
  assert.deepEqual(await calls("refresh_favicons"), [{ requests: [{ origin: "https://docs.invalid" }] }]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await checkStableIcon(page.locator('.keyboard-key[data-key="A"]'));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  console.log("PASS native images and stable rendered icon pixels during hover and exit.");
  const emptyKey = page.locator('.keyboard-key[data-key="W"]');
  await emptyKey.click();
  const dialog = page.getByRole("dialog", { name: "绑定按键 W" });
  const types = dialog.getByRole("navigation", { name: "绑定类型" });
  const typeButton = name => types.getByRole("button", { name, exact: true });
  await dialog.waitFor();
  assert.equal(await types.getByRole("button").count(), 6);
  const args = dialog.getByLabel("启动参数（每行一个）");
  assert.equal(await args.isVisible(), false);
  assert.equal(await types.locator(".minimal-icon").count(), 5);
  await page.waitForFunction(() => document.querySelector(".binding-dialog").style.opacity === "1");
  await snapshot("binding-app");
  for (const name of ["应用程序", "文件夹", "文件", "网址", "内置"]) {
    await checkStableIcon(typeButton(name));
  }
  await dialog.getByLabel("程序路径").fill("/Applications/Demo.app");
  await dialog.getByLabel("显示名称").fill("Demo");
  await dialog.getByText("启动参数", { exact: true }).click();
  await args.fill("--debug");
  await typeButton("网址").click();
  assert.equal(await dialog.getByLabel("网址", { exact: true }).inputValue(), "");
  assert.equal(await dialog.getByLabel("显示名称").inputValue(), "");
  await typeButton("更多").click();
  await typeButton("工作流").waitFor();
  await typeButton("系统").click();
  assert.equal(await dialog.locator(".binding-presets .minimal-icon").count(), 0);
  await dialog.getByRole("button", { name: "锁屏" }).click();
  await typeButton("应用程序").click();
  assert.equal(await dialog.getByLabel("程序路径").inputValue(), "/Applications/Demo.app");
  assert.equal(await args.inputValue(), "--debug");
  await dialog.getByRole("button", { name: "取消" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal((await calls("save_config")).length, 0);
  await page.setViewportSize({ width: 1160, height: 648 });
  await key.hover();
  await page.locator(".keyboard-readout").getByText("令牌生成器").waitFor();
  await checkKeyboard();
  const size = await key.boundingBox();
  assert.ok(size.width >= 94 && size.height >= 92);
  await snapshot("keyboard");
  await key.click({ button: "right" });

  const group = page.getByRole("radiogroup", { name: "内置工具" });
  await group.waitFor();
  assert.ok(await group.getByRole("radio", { name: "令牌生成器" }).isChecked());
  await page.waitForFunction(() => {
    const dialog = document.querySelector(".binding-dialog");
    return dialog.style.opacity === "1" && dialog.querySelector(".builtin-picker").style.opacity === "1";
  });
  await snapshot("binding");
  await checkStableIcon(group.locator("label").filter({ hasText: "项目工作台" }));
  await group.getByText("项目工作台", { exact: true }).click();
  await button("保存").click();
  await group.waitFor({ state: "detached" });
  const [save] = await calls("save_config");
  assert.equal(save.base.pages[0].keys.Q.feature, "totp");
  assert.deepEqual(save.config.pages[0].keys.Q, { type: "builtin", feature: "operations", name: "项目工作台" });
  assert.deepEqual(save.config.pages[0].keys.E, save.base.pages[0].keys.E);
  await page.keyboard.press("q");
  assert.equal((await calls("show_operations_window")).length, 2);
  await key.dragTo(page.locator('[data-key="E"]'));
  await page.getByRole("button", { name: "E 项目工作台" }).waitFor();
  const swap = (await calls("save_config")).at(-1);
  assert.equal(swap.config.pages[0].keys.Q.feature, "json");
  assert.equal(swap.config.pages[0].keys.E.feature, "operations");
  assert.equal((await calls("show_operations_window")).length, 2);
  assert.deepEqual(await page.evaluate(() => window.unexpected), []);
  assert.deepEqual(errors, []);
  console.log("PASS clipboard and command copy, project and failure search, lazy history, tool aliases, no service execution, keyboard binding and launch.");
} finally {
  await browser.close();
}
