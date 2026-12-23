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
  const page = await browser.newPage({ locale: "zh-CN", ...options });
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
  await page.click("#quality"); await page.click('.picker-sheet [data-value="smooth"]');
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
  await phone.tap(".connection");
  await phone.locator("#stream-stats").waitFor();
  await phone.waitForFunction(() => ["ack", "capture", "draw", "queue", "rtt"].every(
    name => /^\d+ ms$/.test(document.getElementById("stat-" + name).textContent)
  ));
  assert.match(await phone.locator("#stat-rate").textContent(), /JPEG/);
  assert.equal(await phone.locator("#stat-target").textContent(), "—");
  await snapshot(phone, "phone-stats");
  await phone.tap("#stream-stats button");
  const bounds = selector => phone.locator(selector).boundingBox();
  assert((await bounds("#screen")).height > 320);
  assert((await bounds("#surface")).height > 310);
  const divider = await bounds("#splitter");
  const resize = async (x, y, dx, dy) => {
    await phone.mouse.move(x,y);
    await phone.mouse.down();
    await phone.mouse.move(x + dx, y + dy, { steps: 5 });
    await phone.mouse.up();
  };
  await resize(185, divider.y + 12, 0, -60);
  assert((await bounds("#surface")).height > 365);
  await resize(185, (await bounds("#splitter")).y + 12, 0, 60);
  await phone.tap("#scale");
  await phone.waitForFunction(() => document.querySelector("canvas").clientWidth === 390);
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
  await phone.tap("#pad-mode");
  await phone.locator("#desk.pad-only").waitFor();
  assert.equal(await phone.locator("#stage").isVisible(), false);
  const area = await phone.locator("#surface").boundingBox();
  assert(area.height > 500);
  const y = area.y + area.height/2 - mid;
  await gesture("Start", [90,y], [175,y]);
  await gesture("End");
  await gesture("Start", [90,y]);
  await gesture("Move", [135,y]);
  await gesture("End");
  await gesture("Start", [70,y], [150,y], [220,y]);
  await gesture("Move", [70,y-80], [150,y-80], [220,y-80]);
  await gesture("End");
  await gesture("Start", [70,y], [150,y], [220,y]);
  await phone.waitForTimeout(365);
  await gesture("Move", [110,y], [190,y], [260,y]);
  await gesture("End");
  await snapshot(phone, "pure-pad");
  await phone.tap("#preferences");
  await phone.locator("#options[open]").waitFor();
  await snapshot(phone, "gestures");
  await phone.tap("#options button");
  assert(touch.some(c => c.type === "display" && !c.enabled));
  assert(touch.some(c => c.type === "pad" && c.action === "up" && c.button === 2));
  assert(touch.some(c => c.type === "pad" && c.action === "move" && c.dx > 0));
  assert(touch.some(c => c.type === "pad" && c.action === "down" && c.button === 0));
  assert(touch.some(c => c.type === "pad" && c.action === "up" && c.button === 0));
  if (process.platform === "darwin") assert(touch.some(c => c.type === "gesture" && c.name === "mission"));
  await phone.tap("#keyboard");
  await phone.tap('[data-mod="Meta"]');
  await phone.tap('[data-mod="Shift"]');
  await phone.fill("#text","k");
  await phone.tap("#live");
  await phone.fill("#text","实时文字");
  await phone.tap("#keyboard");
  assert(touch.some(c => c.type === "text" && c.text === "实时文字"));
  const shortcut=touch.filter(c=>c.type==="keydown"||c.type==="keyup").slice(-6);
  assert.deepEqual(shortcut.map(c=>c.key),["Meta","Shift","k","k","Shift","Meta"]);
  await phone.tap("#pad-mode");
  // This session already clicked the synthetic desktop. On resume the full
  // blue frame returns, followed by green patches at a different offset.
  await phone.waitForFunction(() => {
    const c = document.querySelector("canvas");
    return c.width === 320 && c.getContext("2d").getImageData(8,8,1,1).data[2] > 90;
  });
  assert(touch.some(c => c.type === "display" && c.enabled));
  await phone.setViewportSize({ width: 844, height: 390 });
  await phone.waitForFunction(() => document.getElementById("screen").getBoundingClientRect().height <= 390);
  await phone.locator("#desk.split.side").waitFor();
  const side = await bounds("#surface");
  assert(side.width > 235 && side.height > 265);
  assert((await bounds("#screen")).width > 540);
  await snapshot(phone, "landscape");
  await resize((await bounds("#splitter")).x + 12, 130, -65, 0);
  assert((await bounds("#surface")).width > side.width + 50);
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
