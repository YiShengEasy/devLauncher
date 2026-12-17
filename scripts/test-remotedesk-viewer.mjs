// Run through cargo test --lib browser_loopback -- --ignored --nocapture.
// Uses the same embedded viewer and transport as the app, with a synthetic frame and input sink.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
const { chromium } = createRequire(import.meta.url)("playwright");
const { TEST_PORT, TEST_PIN, TEST_TOKEN, REMOTEDESK_PREVIEW_DIR } = process.env;
assert(TEST_PORT && TEST_PIN && TEST_TOKEN);
const origin = "http://127.0.0.1:" + TEST_PORT + "/";
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const errors = [];
async function setup(options) {
  const page = await browser.newPage(options);
  page.setDefaultTimeout(5000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", req => assert(!req.url().includes(TEST_TOKEN)));
  const commands = [];
  page.on("websocket", ws => {
    ws.on("framesent", ({ payload }) => {
      const data = JSON.parse(payload);
      if (data.type) commands.push(data);
    });
  });
  return { page, commands };
}
async function snapshot(page, name) {
  if (REMOTEDESK_PREVIEW_DIR) {
    await page.screenshot({ path: join(REMOTEDESK_PREVIEW_DIR, name + ".png") });
  }
}
async function ready(page) {
  await page.waitForFunction(() => {
    const canvas = document.querySelector("canvas");
    return canvas.width === 320 && canvas.getContext("2d").getImageData(75, 74, 1, 1).data[0] > 150;
  });
  assert.equal(page.url(), origin);
}
async function clicked(page) {
  await page.waitForFunction(() => document.querySelector("canvas").getContext("2d")
    .getImageData(78, 40, 1, 1).data[1] > 180);
}
try {
  const { page, commands } = await setup({ viewport: { width: 1200, height: 770 } });
  await page.goto(origin);
  await snapshot(page, "login");
  await page.fill("#pin", TEST_PIN === "111111" ? "000000" : "111111");
  await page.click("#connect");
  await page.getByText(/PIN 不正确/).waitFor();
  assert.equal(commands.length, 0);
  await page.fill("#pin", TEST_PIN);
  await page.press("#pin", "Enter");
  await ready(page);
  await snapshot(page, "desktop");
  await page.locator("canvas").click();
  await clicked(page);
  await page.keyboard.press("Control+a");
  await page.mouse.wheel(0, 120);
  await page.selectOption("#quality", "smooth");
  await page.waitForFunction(() => document.querySelector("#status").textContent.includes("ms"));
  assert(commands.some(c => c.type === "mousedown" && Math.abs(c.x - .5) < .01 && Math.abs(c.y - .5) < .01));
  assert(commands.some(c => c.type === "mouseup"));
  assert(commands.some(c => c.type === "wheel" && c.dy === 2));
  assert(commands.some(c => c.type === "keydown" && c.key === "Control"));
  assert(commands.some(c => c.type === "keyup" && c.code === "KeyA"));
  assert(commands.some(c => c.type === "quality" && c.mode === "smooth"));
  await page.click("#full");
  await page.click("#restore");
  await page.click("#leave");
  await page.locator("#pin").waitFor();
  assert.equal(await page.locator("#pin").inputValue(), "");
  await page.close();

  const { page: phone, commands: touch } = await setup({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true,
  });
  await phone.goto(origin + "#" + "Z".repeat(32));
  await phone.getByText(/链接已失效/).waitFor();
  await phone.goto(origin + "#" + TEST_TOKEN);
  await ready(phone);
  await snapshot(phone, "phone");
  await phone.locator("canvas").tap();
  await clicked(phone);
  assert(touch.some(c => c.type === "mousedown" && Math.abs(c.x - .5) < .01 && Math.abs(c.y - .5) < .01));
  const session = await phone.context().newCDPSession(phone);
  const screen = await phone.locator("canvas").boundingBox();
  const mid = Math.round(screen.y + screen.height / 2);
  const gesture = (type, ...points) => session.send("Input.dispatchTouchEvent", {
    type: "touch" + type, touchPoints: points.map(([x,y], id) => ({ x, y: mid + y, id })),
  });
  await gesture("Start", [120, 10]);
  await gesture("Move", [120, -60]);
  await gesture("End");
  await gesture("Start", [140, 0]);
  await phone.waitForTimeout(565);
  await gesture("End");
  await phone.tap("#drag");
  await gesture("Start", [110, 0]);
  await gesture("Move", [165, 30]);
  await gesture("Move", [205, 20]);
  await gesture("End");
  await phone.tap("#drag");
  await gesture("Start", [140, 0], [240, 0]);
  await gesture("Move", [90, 0], [290, 0]);
  await gesture("End");
  await phone.getByText("适应", { exact: true }).waitFor();
  assert((await phone.locator("canvas").boundingBox()).width > 600);
  await phone.tap("#scale");
  assert(touch.some(c => c.type === "wheel" && c.dy > 0));
  assert(touch.some(c => c.type === "mousedown" && c.button === 2));
  assert(touch.some(c => c.type === "mouseup" && c.x > .51));
  const pad = await phone.locator("#surface").boundingBox();
  const offset = pad.y + pad.height / 2 - mid;
  await gesture("Start", [100, offset]);
  await gesture("Move", [170, offset]);
  await gesture("End");
  await phone.tap('[data-button="2"]');
  await phone.locator("#pointer").waitFor();
  await snapshot(phone, "trackpad");
  assert(touch.some(c => c.type === "mouseup" && c.button === 2 && c.x > .7));
  await phone.tap("#keyboard");
  await phone.fill("#text", "你好，远程电脑 🖥️");
  await phone.tap("#typing button");
  await phone.tap('[data-key="Enter"]');
  await snapshot(phone, "keyboard");
  assert(touch.some(c => c.type === "text" && c.text === "你好，远程电脑 🖥️"));
  assert(touch.some(c => c.type === "keyup" && c.key === "Enter"));
  await phone.tap("#keyboard");
  await phone.setViewportSize({ width: 844, height: 390 });
  await phone.waitForFunction(() => document.getElementById("screen").getBoundingClientRect().height <= 390);
  await snapshot(phone, "landscape");
  await phone.context().setOffline(true);
  await phone.locator("#cancel").waitFor({ timeout: 14000 });
  await phone.context().setOffline(false);
  await ready(phone);
  await phone.tap("#leave");
  await phone.locator("#pin").waitFor();
  assert.deepEqual(errors, []);
  console.log("Desktop PIN, QR, incremental JPEG, keyboard, touch, zoom and reconnect passed.");
} finally {
  await browser.close();
}
