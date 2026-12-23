// In-memory desktop viewer with a mock socket, no host, credentials or user traffic.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");
const root = new URL("../app/src/builtins/remotedesk/viewer/", import.meta.url);
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  for (const locale of ["zh-CN", "en-US"]) {
    const page = await browser.newPage({locale, viewport:{width:320,height:640}, isMobile:true});
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(3000);
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== "https://fixture.invalid" || !/^\/[a-z.]*$/.test(url.pathname)) return route.abort();
      return route.fulfill({path:fileURLToPath(new URL(url.pathname.slice(1) || "index.html",root))});
    });
    await page.addInitScript(() => {
      const network = Object.assign(new EventTarget(),{type:"wifi", saveData:true});
      Object.defineProperty(navigator, "connection", {value:network});
      window.historyOfCommands = [];
      window.WebSocket = class {
        static OPEN = 1;
        readyState = 0;
        constructor() {
          window.current = this;
          setTimeout(() => { this.readyState = 1; this.onopen(); }, 10);
        }
        close() { this.readyState = 3; this.onclose?.(); }
        send(raw) {
          const msg = JSON.parse(raw);
          window.historyOfCommands.push(msg.type === "quality" ? msg.mode : msg.type || "login");
          if (msg.token) this.onmessage({ data: JSON.stringify({type:"hello", mac:true, screen_w:800, screen_h:600}) });
        }
      };
    });
    await page.goto("https://fixture.invalid/#" + "x".repeat(32));
    await page.locator("#desk").waitFor();
    const commands = () => page.evaluate(() => window.historyOfCommands.filter(x => x !== "ping"));
    assert.deepEqual(await commands(), ["login","smooth"]);
    assert.ok(await page.locator("header").evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.click("#quality"); await page.click('.picker-sheet [data-value="sharp"]');
    await page.evaluate(() => {
      navigator.connection.saveData = false;
      navigator.connection.dispatchEvent(new Event("change"));
      window.dispatchEvent(new Event("offline"));
    });
    await page.locator("#cancel").waitFor();
    assert.match(await page.locator("#connect").innerText(), /网络已断开|Offline/);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.locator("#desk").waitFor();
    assert.deepEqual(await commands(), ["login","smooth","sharp","login","sharp"]);
    await page.click("#quality"); await page.click('.picker-sheet [data-value="auto"]');
    await page.evaluate(() => {
      navigator.connection.type = "cellular";
      navigator.connection.dispatchEvent(new Event("change"));
    });
    await page.waitForFunction(() => window.historyOfCommands.filter(x => x === "login").length === 3);
    assert.equal((await commands()).at(-1), "auto");
    await page.evaluate(() => {
      window.current.onmessage({data:JSON.stringify({error:"expired"})});
      window.dispatchEvent(new Event("online"));
    });
    await page.locator("#pin").waitFor();
    assert.equal((await commands()).filter(x => x === "login").length,3);
    assert.deepEqual(errors,[]);
    await page.close();
  }
  console.log("PASS viewer offline/online, network switch, data saver, override, expiry, Chinese and English");
} finally { await browser.close(); }
