// Run against app/dist. The gateway and control actions are fixtures only.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";
const { chromium } = createRequire(import.meta.url)("playwright");
const dist = resolve("app/dist");
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: {width:580,height:660} });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const path = resolve(dist, "." + url.pathname);
    if (url.origin !== "https://test.invalid" || !path.startsWith(dist + sep)) return route.abort();
    return route.fulfill({ path });
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { value: "MacIntel" });
    const label = "remotedesk";
    const device = {name:"Phone",id:"personal",desktop:false};
    window.writes = [];
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata:{currentWindow:{label},currentWebview:{label}},
      transformCallback: () => 1,
      async invoke(cmd, args) {
        if (cmd === "load_config") return {pages:[]};
        if (cmd === "get_remotedesk_host_status") return {running:false};
        if (cmd.startsWith("start_")) window.writes.push(cmd);
        if (cmd === "codex_remote_control") {
          const {request} = args;
          if (request.action !== "status") window.writes.push(request);
          if (request.action === "desktop") device.desktop = request.enabled;
          return {origin:"https://codex-remote.example.com",running:true,supported:true,durations:true,
            frp:"online",devices:[{...device}]};
        }
      }
    };
  });
  await page.goto("https://test.invalid/index.html?view=remotedesk");
  await page.getByText("https://codex-remote.example.com").waitFor();
  assert.deepEqual(await page.evaluate(()=>window.writes), []);
  assert.equal(await page.locator(".rd-details").first().getAttribute("open"), null);
  await page.getByText("开启外网远控").click();
  assert.deepEqual(await page.evaluate(()=>window.writes), []);
  await page.getByRole("button",{name:"允许远控",exact:true}).click();
  await page.getByText("停止远控").click();
  await page.getByText("开启外网远控").waitFor();
  assert.deepEqual(await page.evaluate(()=>window.writes), [
    {action:"desktop",id:"personal",enabled:true,minutes:15},
    {action:"desktop",id:"personal",enabled:false}
  ]);
  assert.deepEqual(errors, []);
  console.log("PASS default FRP, explicit grant, revoke, no automatic sharing");
} finally { await browser.close(); }
