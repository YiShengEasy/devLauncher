// Run after a Vite build: node scripts/test-screenshot-ui.mjs <dist-directory>
// Only a synthetic image and mock Tauri events are used. No native capture or clipboard access.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { access } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { testScreenshotReport } from "./test-screenshot-report.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const dist = resolve(process.argv[2] ?? "app/dist");
await access(resolve(dist, "index.html"));
const origin = "https://screenshot.invalid";
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});

try {
  const page = await browser.newPage({
    viewport: { width: 1080, height: 720 }, deviceScaleFactor: 2, serviceWorkers: "block",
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
    const shot = window.shot = {
      calls: [], images: [], workflow: null, failCopy: false, failRecorder: false,
      emit(event, payload) {
        if (event === "screenshot-ready" || event === "screenshot-error") {
          shot.pending = { payload, failed: event === "screenshot-error" };
          payload = null;
        }
        const id = listeners.get(event);
        if (id) callbacks.get(id)({ event, id, payload });
      },
      ready() {
        const picture = document.createElement("canvas");
        picture.width = innerWidth * devicePixelRatio;
        picture.height = innerHeight * devicePixelRatio;
        const ctx = picture.getContext("2d");
        ctx.scale(devicePixelRatio, devicePixelRatio);
        ctx.fillStyle = "#dae4ee";
        ctx.fillRect(0, 0, innerWidth, innerHeight);
        for (let i = 0; i < 6; i++) {
          ctx.fillStyle = i === 1 ? "#5998dc" : "#8caac8";
          ctx.fillRect(120 + i * 145, 150, 84, 120 + i * 26);
        }
        if (shot.pattern) {
          ctx.fillStyle = "#000";
          ctx.fillRect(501, 207, 2, 2);
        }
        shot.emit("screenshot-ready", picture.toDataURL().split(",")[1]);
      },
    };
    // Simulate the native frame arriving before the lazy screenshot view mounts.
    if (location.search === "?view=screenshot") shot.ready();
    Object.defineProperty(navigator, "clipboard", { value: undefined });
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "screenshot" }, currentWebview: { label: "screenshot" } },
      transformCallback(handler) {
        const id = callbacks.size + 1;
        callbacks.set(id, handler);
        return id;
      },
      async invoke(cmd, args) {
        shot.calls.push(cmd);
        switch (cmd) {
          case "load_config": return { pages: [] };
          case "plugin:event|emit":
          case "show_screenshotai_window": return;
          case "show_screenshot_editor_window":
            if (shot.failEditor) throw new Error("请先完成当前工作流截图");
            return;
          case "plugin:event|listen":
            listeners.set(args.event, args.handler);
            if (args.event === "screenshot-error") shot.subscribed = true;
            return args.handler;
          case "plugin:window|hide":
          case "plugin:window|show":
          case "plugin:window|set_focus": return;
          case "get_pending_screenshot": {
            const frame = shot.pending;
            shot.pending = null;
            return frame;
          }
          case "get_active_screenshot_workflow_request": return shot.workflow;
          case "cancel_screenshot_workflow_capture":
            shot.cancelled = args.requestId;
            shot.workflow = null;
            shot.emit("screenshot-workflow-ended", args.requestId);
            return;
          case "show_screenshot_window": return shot.ready();
          case "toggle_screenrecord_window":
            if (shot.failRecorder) throw new Error("mock recorder unavailable");
            return;
          case "plugin:dialog|save": return "/mock/screenshot.png";
          case "set_clipboard_text": shot.text = args.text; return;
          case "ocr_recognize_image_layout": {
            const image = new Image();
            image.src = "data:image/png;base64," + args.data;
            await image.decode();
            const canvas = document.createElement("canvas");
            canvas.width = image.width;
            canvas.height = image.height;
            const ctx = canvas.getContext("2d");
            ctx.drawImage(image, 0, 0);
            shot.ocr = {
              marker: Array.from(ctx.getImageData(160, 200, 1, 1).data),
              covered: ctx.getImageData(423, 175, 1, 1).data[0],
            };
            return { text: "Test", width: image.width, height: image.height, lines: [
              { id: 1, text: "Test", rect: { x: 80, y: 40, width: 120, height: 34 } },
            ] };
          }
          case "translate_text": return { targetText: "测试" };
          case "complete_screenshot_workflow_capture":
          case "hub_stage_screenshot":
          case "screenshot_write_file":
          case "set_clipboard_image": {
            if (cmd === "set_clipboard_image" && shot.failCopy) throw new Error("mock clipboard unavailable");
            const image = new Image();
            image.src = "data:image/png;base64," + args.data;
            await image.decode();
            const canvas = document.createElement("canvas");
            canvas.width = image.width;
            canvas.height = image.height;
            const ctx = canvas.getContext("2d");
            ctx.drawImage(image, 0, 0);
            const line = ctx.getImageData(0, 200, canvas.width, 1).data;
            const firstRed = line.findIndex((v, i) => i % 4 === 0 && v > 245 && line[i + 1] < 75);
            shot.images.push({
              cmd, width: image.width, height: image.height, firstRed: firstRed < 0 ? -1 : firstRed / 4,
              path: args.path ?? "", request: args.requestId ?? "", copied: args.copiedToClipboard ?? null,
            });
            return "/mock/screenshot.png";
          }
          default: throw new Error("Unexpected Tauri command " + cmd);
        }
      },
    };
  });

  const key = value => page.keyboard.press(value);
  const calls = () => page.evaluate(() => window.shot.calls);
  const image = async count => {
    await page.waitForFunction(n => window.shot.images.length === n, count);
    return page.evaluate(() => window.shot.images.at(-1));
  };
  const drag = async (x, y, toX, toY) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(toX, toY, { steps: 8 });
    await page.mouse.up();
  };
  const preview = async name => {
    if (process.env.SCREENSHOT_PREVIEWS_DIR) await page.screenshot({
      path: resolve(process.env.SCREENSHOT_PREVIEWS_DIR, name + ".png"), scale: "css",
    });
  };
  const recorder = page.getByRole("button", { name: "录屏", exact: true });
  const toolbar = page.locator('.shot-toolbar[aria-busy="false"]');
  const checkControls = async () => {
    const hidden = await toolbar.locator("button").evaluateAll(buttons => buttons.filter(button => {
      const { top, bottom, left, right, width, height } = button.getBoundingClientRect();
      const target = document.elementFromPoint(left + width / 2, top + height / 2);
      return !button.contains(target) || left < 0 || right > innerWidth || top < 0 || bottom > innerHeight;
    }).map(button => button.title));
    assert.deepEqual(hidden, []);
  };
  await page.goto(origin + "/index.html?view=screenshot");
  await page.waitForFunction(() => window.shot.subscribed);
  await recorder.waitFor();
  assert.equal(await page.evaluate(() => window.shot.pending), null);
  await preview("initial");
  await page.mouse.move(266, 152);
  await preview("loupe");
  await key("c");
  await page.waitForFunction(() => window.shot.text === "#5998DC");
  await page.mouse.move(1079, 719);
  await preview("corner");
  await key("Space");
  await page.waitForFunction(() => window.shot.calls.includes("show_screenshot_window"));
  await recorder.waitFor();
  await drag(170, 120, 570, 380);
  await toolbar.waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await toolbar.waitFor();
  await key("r");
  await drag(250, 180, 395, 270);
  await checkControls();
  await preview("annotated");
  await key("Meta+c");
  const copied = await image(1);
  assert.deepEqual(copied, { cmd: "set_clipboard_image", width: 800, height: 520, firstRed: 158,
    path: "", request: "", copied: null });
  await toolbar.waitFor();
  await page.getByRole("button", { name: "暂存", exact: true }).click();
  assert.deepEqual(await image(2), { ...copied, cmd: "hub_stage_screenshot" });
  await page.getByText(/已放入文件库暂存区/).waitFor();
  await toolbar.waitFor();
  await page.getByRole("button", { name: "重选", exact: true }).click();
  await page.getByText("返回选区", { exact: false }).waitFor();
  await key("Escape");
  await toolbar.waitFor();
  await key("Control+s");
  assert.deepEqual(await image(3), { ...copied, cmd: "screenshot_write_file", path: "/mock/screenshot.png" });
  await toolbar.waitFor();
  await key("d");
  await drag(150, 100, 570, 400);
  await toolbar.waitFor();
  // Resize across the toolbar to verify pointer capture, then adjust one real image pixel.
  await drag(570, 400, 630, 485);
  await key("ArrowRight");
  await key("Shift+ArrowDown");
  await key("Control+c");
  assert.deepEqual(await image(4), { ...copied, width: 960, height: 770, firstRed: 197 });
  await toolbar.waitFor();
  await key("Meta+z");
  await page.evaluate(() => { window.shot.failCopy = true; });
  await key("Enter");
  await page.getByText(/复制失败/).waitFor();
  await toolbar.waitFor();
  await page.evaluate(() => { window.shot.failCopy = false; });
  await key("Enter");
  assert.equal((await image(5)).firstRed, -1);
  await page.locator(".shot-toolbar").waitFor({ state: "detached" });
  await testScreenshotReport({ page, drag, key });
  await page.setViewportSize({ width: 620, height: 450 });
  await page.evaluate(() => {
    window.shot.workflow = { requestId: "wf", copyToClipboard: false };
    window.shot.emit("screenshot-error", "捕获失败");
  });
  await page.getByRole("button", { name: "重试" }).click();
  await page.getByText(/工作流截图/).waitFor();
  assert.equal(await recorder.count(), 0);
  await key("f");
  await toolbar.waitFor();
  await preview("workflow-compact");
  assert.equal(await toolbar.getByText("暂存").count(), 0);
  await checkControls();
  const grip = toolbar.locator(".shot-grip");
  const start = await grip.boundingBox();
  await drag(start.x + 10, start.y + 10, 50, 60);
  assert.ok((await grip.boundingBox()).y < 70);
  await grip.dblclick();
  assert.equal((await grip.boundingBox()).y, start.y);
  await page.getByRole("button", { name: "完成", exact: true }).click();
  assert.deepEqual(await image(6), { cmd: "complete_screenshot_workflow_capture", width: 1240, height: 900,
    request: "wf", copied: false, path: "", firstRed: -1 });
  await page.locator(".shot-toolbar").waitFor({ state: "detached" });
  await page.evaluate(() => {
    window.shot.workflow = { requestId: "cancel", copyToClipboard: false };
    window.shot.emit("screenshot-error", "捕获失败");
  });
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await page.waitForFunction(() => window.shot.cancelled === "cancel");
  await page.evaluate(() => {
    window.shot.workflow = { requestId: "expires", copyToClipboard: true };
    window.shot.ready();
  });
  await page.getByText(/工作流截图/).waitFor();
  await page.evaluate(() => window.shot.emit("screenshot-workflow-ended", "previous"));
  await key("f");
  await toolbar.waitFor();
  await page.evaluate(() => window.shot.emit("screenshot-workflow-ended", "expires"));
  await page.locator(".shot-toolbar").waitFor({ state: "detached" });
  await page.evaluate(() => { window.shot.workflow = null; window.shot.failRecorder = true; window.shot.ready(); });
  await recorder.click();
  await page.getByText(/打开录屏失败/).waitFor();
  assert.deepEqual((await calls()).slice(-4), ["plugin:window|hide", "toggle_screenrecord_window",
    "plugin:window|show", "plugin:window|set_focus"]);
  await page.evaluate(() => { window.shot.failRecorder = false; });
  await recorder.click();
  await page.locator(".shot-start").waitFor({ state: "detached" });
  assert.deepEqual((await calls()).slice(-2), ["plugin:window|hide", "toggle_screenrecord_window"]);
  await page.setViewportSize({ width: 1080, height: 720 });
  await page.evaluate(() => window.shot.ready());
  await recorder.waitFor();
  await drag(170, 120, 570, 380);
  await toolbar.waitFor();
  await key("r");
  await drag(250, 180, 395, 270);
  await key("v");
  await drag(250, 220, 270, 220);
  await preview("selected");
  await key("Meta+c");
  assert.deepEqual(await image(7), { ...copied, firstRed: 198 });
  await toolbar.waitFor();
  await key("ArrowRight");
  await page.getByTitle(/线宽 2/).click();
  await key("Control+c");
  assert.deepEqual(await image(8), { ...copied, firstRed: 197 });
  await toolbar.waitFor();
  await key("Backspace");
  await key("Control+c");
  assert.equal((await image(9)).firstRed, -1);
  await toolbar.waitFor();
  await page.getByTitle(/撤销标注/).click();
  await key("Meta+Shift+z");
  await key("Control+c");
  assert.equal((await image(10)).firstRed, -1);
  await toolbar.waitFor();
  await key("Meta+z");
  await key("t");
  await page.mouse.click(549, 361);
  const input = page.getByLabel("标注文字", { exact: true });
  await input.waitFor();
  assert.ok(await input.evaluate(field => field === document.activeElement));
  await page.keyboard.insertText("这里是边缘文字");
  await key("Shift+Enter");
  await page.keyboard.insertText("第二行");
  await preview("typing");
  const inputBounds = await input.boundingBox();
  assert.ok(inputBounds.y + inputBounds.height < (await toolbar.boundingBox()).y);
  await key("Enter");
  await input.waitFor({ state: "detached" });
  assert.ok(await page.getByTitle(/重做标注/).isDisabled());
  await key("v");
  await page.mouse.dblclick(524, 345);
  assert.equal(await input.inputValue(), "这里是边缘文字\n第二行");
  await input.fill("丢弃的修改");
  await input.press("Escape");
  await page.mouse.dblclick(524, 345);
  assert.equal(await input.inputValue(), "这里是边缘文字\n第二行");
  await input.fill("重新编辑的说明");
  await input.press("Enter");
  await key("n");
  await page.mouse.click(190, 145);
  await page.getByLabel("标注说明", { exact: true }).fill("核对数值");
  await key("Enter");
  await preview("edited");
  await key("Meta+z");
  await page.getByTitle(/重做标注/).click();
  await key("Enter");
  assert.equal((await image(11)).firstRed, 197);
  await page.locator(".shot-toolbar").waitFor({ state: "detached" });
  await page.evaluate(() => { window.shot.pattern = true; window.shot.ready(); });
  await recorder.waitFor();
  await page.mouse.move(501, 207);
  await key("c");
  await page.waitForFunction(() => window.shot.text === "#000000");
  await drag(170, 120, 570, 380);
  await toolbar.waitFor();
  await key("r");
  await drag(250, 180, 395, 270);
  await key("m");
  await drag(480, 180, 550, 250);
  await page.getByTitle("识别截图文字", { exact: true }).click();
  await page.getByText("未拖选时处理全文").waitFor();
  assert.equal(await page.getByLabel("识别原文").textContent(), "Test");
  const ocr = await page.evaluate(() => window.shot.ocr);
  assert.deepEqual(ocr.marker, [218, 228, 238, 255], "OCR excludes drawn strokes");
  assert.ok(ocr.covered > 100, "OCR keeps the mosaic covering the black pixel");
  assert.ok(await toolbar.isHidden());
  await page.getByRole("button", { name: "复制", exact: true }).click();
  assert.equal(await page.evaluate(() => window.shot.text), "Test");
  await page.getByRole("button", { name: "译成中文" }).click();
  await page.getByText("测试", { exact: true }).waitFor();
  await preview("ocr");
  await key("Escape");
  await toolbar.waitFor();
  await page.getByTitle("取消截图").click();
  await page.setViewportSize({ width: 390, height: 480 });
  await page.evaluate(() => window.shot.ready());
  await recorder.waitFor();
  await key("f");
  await toolbar.waitFor();
  await checkControls();
  await preview("narrow");
  assert.ok((await toolbar.boundingBox()).height < 120);
  await key("Escape");
  await page.locator(".shot-toolbar").waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  console.log("PASS: Retina crop, color, reselect, resize, move, nudge, width, delete, undo/redo, text, report round-trip, compact toolbar, save, copy retry, workflow retry/cancel/expiry, mosaic, OCR input and recorder handoff");
} finally {
  await browser.close();
}
