// node scripts/measure-desktop-startup.mjs baseline-dir candidate-dir [rounds]
// Each directory contains dist/ and tauri.conf.json. The candidate can use
// the current checkout's config. No actual Tauri commands or services run.
import assert from "node:assert/strict";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const { chromium } = createRequire(import.meta.url)("playwright");
const [before, after, count = "3"] = process.argv.slice(2);
const rounds = Number(count);
assert(before && after && Number.isInteger(rounds) && rounds > 0 && rounds <= 30,
  "Expected two build directories and optionally 1-30 rounds");
const origin = "https://startup.invalid";
const ready = {
  main: ".keyboard-header [aria-label=设置]",
  clipboard: "input[aria-label=搜索剪贴板]",
  "json-helper": "textarea[aria-label=输出结果]",
  totp: ".totp-body[aria-busy=false]",
  remotedesk: "text=新建",
  terminal: ".xterm",
  screenshotai: "textarea[aria-label=当前操作]",
  screenshot: "#root canvas",
  webaccounts: "h1:text-is('网页账号')",
  quickmemory: "input[aria-label='搜索命令、快捷键、标签']",
  // The original preloaded plugin host has no plugin arguments until opened.
  "plugin-host": ".theme-window-surface",
  search: ".launcher-search input",
};

function build(dir, name) {
  const local = resolve(dir, "tauri.conf.json");
  const config = name === "candidate" && !existsSync(local) ? resolve("app/src-tauri/tauri.conf.json") : local;
  const windows = JSON.parse(readFileSync(config, "utf8")).app.windows.filter(w => w.create !== false);
  assert(windows.length && windows.every(w => Object.hasOwn(ready, w.label)), "Add readiness checks for configured windows");
  return { name, config, dist: realpathSync(resolve(dir, "dist")), windows, samples: [] };
}

function mockDesktop({ label, visible = true }) {
  Object.defineProperties(document, {
    hidden: { value: !visible },
    visibilityState: { value: visible ? "visible" : "hidden" },
    hasFocus: { value: () => visible },
  });
  let next = 0;
  const callbacks = new Map();
  window.metrics = { ipc: 0, unknown: [] };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label }, currentWebview: { label } },
    transformCallback(fn) { callbacks.set(++next, fn); return next; },
    async invoke(command, args) {
      window.metrics.ipc++;
      switch (command) {
        case "load_config": return { pages: [{ name: "开发", keys: {} }], workflows: [] };
        case "get_window_pin_state": return { label, supported: true, pinned: false };
        case "plugin:event|listen": return args.handler;
        case "plugin:event|unlisten": callbacks.delete(args.eventId); return;
        case "plugin:window|is_visible": return visible;
        case "plugin:window|is_minimized": return false;
        case "plugin:window|is_focused": return visible;
        case "load_totp_tokens": return { tokens: [], revision: "" };
        case "load_quickmemory_data": return { customItems: [] };
        case "operations_load": return { revision: 1, projects: [] };
        case "get_clipboard_history":
        case "get_clipboard_favorites":
        case "load_remotedesk_profiles":
        case "sync_global_binding_shortcuts":
        case "list_installed_plugins": return [];
        case "get_rdp_capabilities": return { recommendedClient: null };
        case "get_pending_screenshot":
        case "terminal_take_pending_cmd": return null;
        case "get_default_shell": return ["/bin/zsh", []];
        case "terminal_resize":
        case "terminal_spawn": return;
        default: window.metrics.unknown.push(command);
      }
    },
  };
}

async function openWindow(browser, variant, spec, errors) {
  // A separate context per window keeps heap and CPU counters independent.
  const page = await browser.newPage({ serviceWorkers: "block", reducedMotion: "reduce",
    viewport: { width: spec.width, height: spec.height } });
  const fail = msg => errors.push(spec.label + ": " + msg);
  page.on("pageerror", e => fail(e.message));
  page.on("crash", () => fail("crash"));
  page.on("console", msg => { if (msg.type() === "error") fail(msg.text()); });
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    try {
      assert.equal(url.origin, origin);
      const file = realpathSync(resolve(variant.dist, "." + decodeURIComponent(url.pathname)));
      assert(file.startsWith(variant.dist + sep));
      await route.fulfill({ path: file });
    } catch {
      fail("blocked or missing resource " + url.pathname);
      await route.abort();
    }
  });
  await page.routeWebSocket("**/*", socket => { fail("blocked websocket"); return socket.close(); });
  await page.addInitScript(mockDesktop, spec);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable", { timeDomain: "threadTicks" });
  const scripts = async () => (await cdp.send("Performance.getMetrics")).metrics.find(m => m.name === "ScriptDuration").value;
  const initial = await scripts();
  return {
    async navigate() {
      await page.goto(new URL(spec.url || "index.html", origin).href, { waitUntil: "domcontentloaded", timeout: 15000 });
      await page.locator(ready[spec.label]).first().waitFor({ state: "attached", timeout: 8000 });
    },
    async sample() {
      const cpu = (await scripts()) - initial;
      const { ipc, unknown } = await page.evaluate(() => window.metrics);
      if (unknown.length) fail("unmocked IPC " + [...new Set(unknown)].join(", "));
      const { id } = await cdp.send("Runtime.getIsolateId");
      await cdp.send("HeapProfiler.collectGarbage");
      const heap = await cdp.send("Runtime.getHeapUsage");
      return { id, ipc, scriptCpuMs: cpu * 1000, retainedHeapMiB: heap.usedSize / 1048576 };
    },
  };
}

async function measure(variant) {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  try {
    const errors = [];
    const windows = await Promise.all(variant.windows.map(w => openWindow(browser, variant, w, errors)));
    const start = performance.now();
    await Promise.all(windows.map(w => w.navigate()));
    const readyMs = performance.now() - start;
    await delay(350); // Include initial effects, exclude forced GC from script timing.
    const rows = await Promise.all(windows.map(w => w.sample()));
    assert.deepEqual(errors, []);
    assert.equal(new Set(rows.map(r => r.id)).size, rows.length, "V8 isolates were shared");
    const sum = key => rows.reduce((acc, row) => acc + row[key], 0);
    assert(sum("scriptCpuMs") > 0 && sum("retainedHeapMiB") > 0);
    return { readyMs, scriptCpuMs: sum("scriptCpuMs"), retainedHeapMiB: sum("retainedHeapMiB"), ipc: sum("ipc") };
  } finally {
    await browser.close();
  }
}

const builds = [build(before, "baseline"), build(after, "candidate")];
for (let round = 0; round < rounds; round++) {
  for (const variant of round % 2 ? [...builds].reverse() : builds) {
    const sample = await measure(variant);
    variant.samples.push(sample);
    console.error(variant.name, round + 1, JSON.stringify(sample));
  }
}
const report = builds.map(({ name, windows, samples, config }) => {
  const median = {};
  for (const key of Object.keys(samples[0])) {
    const values = samples.map(s => s[key]).sort((a, b) => a - b);
    median[key] = +((values[Math.floor((rounds - 1) / 2)] + values[Math.floor(rounds / 2)]) / 2).toFixed(2);
  }
  return { name, config, count: windows.length, windows: windows.map(w => w.label), median };
});
console.log(JSON.stringify({
  scope: "Headless Chromium with mock IPC. Concurrent navigation to UI attachment in pre-created pages. Post-GC V8 heap and thread script time only. Excludes native process startup, memory and CPU.",
  rounds, builds: report,
}, null, 2));
