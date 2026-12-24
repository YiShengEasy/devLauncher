// Built mobile app, in-memory file fixtures, HTTPS interception only.
// No real user grants, Mac files, or model connections.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const root = resolve(process.env.CODEX_REMOTE_TEST_DIST || fileURLToPath(new URL("../dist", import.meta.url)));
const origin = "https://files.invalid";
const browser = await chromium.launch({
  headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});
const state = {
  identity: "personal", host: "我的电脑", mode: "local", readOnly: false,
  models: [], requests: [], projects: [], threads: [],
  files: { version: "1", library: true, folders: true, upload: false },
};
const bytes = new Map();
function fixture(name, kind, text, project = "示例项目") {
  const ref = String(bytes.size + 1).padStart(43, "x");
  const raw = Buffer.from(text);
  bytes.set(ref, raw);
  return { ref, name, kind, project, modified: Date.now(), size: raw.length };
}
const a = fixture("会议纪要.txt", "文档", "周五开会 <script>window.alert(123)</script>");
const b = fixture("示例.ts", "代码", "const result = 42;");
const c = fixture("较大的文档.txt", "文档", "内容".repeat(96000), "比较长的项目名称用于检查折行");
const folder = { ...fixture("项目资料", "目录", ""), folder: true };
const nested = fixture("只在子目录.txt", "文档", "子目录内容");
const picked = Buffer.alloc(550000, 71);
const parts = [];
const lastChunk = Promise.withResolvers();
const staged = [];
const imported = [];
const imageParts = [];
let uploaded;
const errors = [];
const requests = [];
const receipts = [];
try {
  const context = await browser.newContext({ locale: "zh-CN",
    viewport: { width: 320, height: 660 }, isMobile: true, hasTouch: true,
    serviceWorkers: "block", acceptDownloads: true, reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("dialog", d => { errors.push("executable content"); void d.dismiss(); });
  await context.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    assert.equal(url.origin, origin);
    if (!url.pathname.startsWith("/api/")) {
      const path = resolve(root, url.pathname === "/" ? "index.html" : "." + url.pathname);
      assert(path.startsWith(root + sep));
      return route.fulfill({ path });
    }
    const op = url.pathname.slice(5);
    const params = Object.fromEntries(url.searchParams);
    if (op === "events") return route.fulfill({ status: 204 });
    if (op === "state") return route.fulfill({ json: state });
    assert.equal(req.headers()["x-codex-identity"], state.identity);
    if (op === "files") {
      requests.push(params);
      const views = {
        recent: uploaded ? [uploaded, a, b, c] : [...imported, a, b, c], favorite: [b], temporary: staged, archive: [a],
        folders: params.folder === folder.ref ? [nested] : [folder],
      };
      if (params.query === "错误") return route.fulfill({ status: 403, json: { error: "此文件夹不可用" } });
      const result = views[params.view].filter(item =>
        (!params.kind || item.kind === params.kind) &&
        (!params.query || (item.name + item.project).includes(params.query)));
      const start = Number(params.offset ?? 0);
      return route.fulfill({ json: { items: result.slice(start, start + 2), next: start + 2 < result.length ? start + 2 : undefined } });
    }
    if (op === "file") {
      const offset = Number(params.offset || 0);
      return route.fulfill({ contentType: "application/octet-stream",
        body: bytes.get(params.ref).subarray(offset, offset + 512 * 1024) });
    }
    if (op === "drop/received") {
      assert.equal(req.method(), "POST");
      assert.equal(req.postDataJSON().ref, state.drop.ref);
      receipts.push(state.drop.ref);
      delete state.drop;
      return route.fulfill({ json: { ok: true } });
    }
    assert.equal(op, "upload");
    assert(state.files.upload);
    const { name, size, offset, data, temporary } = req.postDataJSON();
    assert.equal(req.method(), "POST");
    if (temporary === true) {
      assert(state.files.library);
      assert.equal(offset, Buffer.concat(imageParts).length);
      imageParts.push(Buffer.from(data, "base64"));
      const end = offset + imageParts.at(-1).length;
      const saved = "手机截图-" + (staged.length + 1) + "." + name.split(".").at(-1).toLowerCase();
      if (end === size) staged.unshift(fixture(saved, "图片", Buffer.concat(imageParts.splice(0)), ""));
      return route.fulfill({ json: { token: "i".repeat(43), offset: end, done: end === size, name: saved } });
    }
    assert.equal(temporary, undefined);
    assert.equal(name, "手机资料.txt");
    assert.equal(size, picked.length);
    assert.equal(offset, Buffer.concat(parts).length);
    parts.push(Buffer.from(data, "base64"));
    const end = offset + parts.at(-1).length;
    if (end === size) {
      // Hold the final receipt until the test has left the file page and reopened the panel.
      await lastChunk.promise;
      uploaded = { ...fixture(name, "文档", picked, ""), inbox: true };
    }
    return route.fulfill({ json: { token: "k".repeat(43), offset: end, done: end === size } });
  });

  const button = name => page.getByRole("button", { name, exact: true });
  const upload = button("传到 Mac");
  const label = name => page.getByText(name, { exact: true });
  const search = page.getByRole("searchbox");
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  const fits = async () => assert.deepEqual(await page.evaluate(() =>
    [...document.querySelectorAll("body, header, main, nav, dialog, .file-library, .files-toolbar, .files-selection, .ant-drawer-body")]
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)), []);
  const fetchDownload = async trigger => {
    const [dl] = await Promise.all([page.waitForEvent("download"), trigger.click()]);
    return { name: dl.suggestedFilename(), data: await buffer(await dl.createReadStream()) };
  };
  await page.goto(origin);
  await button("文件").click();
  await label(a.name).waitFor();
  assert.equal(await upload.count(), 0);
  assert.equal(await page.locator("input[type=file]").count(), 0);
  await button("加载更多").click();
  await label(c.name).waitFor();
  // Another client drops a document into FileHub. No page navigation, grant
  // change or upload receipt is delivered to this browser.
  const incoming = fixture("另一台电脑拖入.txt", "文档", "同步");
  imported.push(incoming);
  await label(incoming.name).waitFor({ timeout: 9000 });
  await label(c.name).waitFor();
  assert.equal(await label(a.name).count(), 1);
  imported.length = 0;
  await fits();
  if (process.env.MOBILE_SHOTS) await page.screenshot({ path: resolve(process.env.MOBILE_SHOTS, "files.png") });
  await label(a.name).click();
  await label(bytes.get(a.ref).toString()).waitFor();
  await fits();
  await page.keyboard.press("Escape");
  await button("下载 " + a.name).waitFor();
  const single = await fetchDownload(button("下载 " + c.name));
  assert.equal(single.name, c.name);
  assert(single.data.equals(bytes.get(c.ref)));
  await button("多选").click();
  await label(a.name).click();
  await label(b.name).click();
  await fits();
  const zip = await fetchDownload(button("打包下载"));
  assert.match(zip.name, /\.zip$/i);
  assert.equal(zip.data.readUInt32LE(0), 0x04034b50);
  assert(zip.data.includes(Buffer.from(a.name)) && zip.data.includes(Buffer.from(b.name)));
  await label("暂存").click();
  await label("暂无文件").waitFor();
  assert.equal(await button("粘贴截图").count(), 0);
  assert.equal(await button("从相册选图").count(), 0);
  await label("收藏").click();
  await label(b.name).waitFor();
  await label("归档").click();
  await label(a.name).waitFor();
  await label("最近").click();
  await label(b.name).waitFor();
  await search.fill("比较长");
  await label(c.name).waitFor();
  assert.equal(await label(a.name).count(), 0);
  await search.fill("");
  await label(a.name).waitFor();
  await button("文件类型 全部").click();
  await page.getByRole("menuitem", { name: "代码" }).click();
  await label(a.name).waitFor({ state: "hidden" });
  await label(b.name).waitFor();
  assert.equal(requests.at(-1).kind, "代码");
  await label("目录").click();
  await label(folder.name).click();
  await label(nested.name).waitFor();
  assert.equal(requests.at(-1).folder, folder.ref);
  await button("全部目录").click();
  await label(folder.name).waitFor();
  await search.fill("错误");
  await label("此文件夹不可用").waitFor();
  state.files = { ...state.files, version: "2", upload: true };
  await refresh();
  await upload.click();
  await button("选择文件").waitFor();
  await fits();
  const [picker] = await Promise.all([page.waitForEvent("filechooser"), button("选择文件").click()]);
  const finalRequest = page.waitForRequest(req => req.url() === origin + "/api/upload" && req.postDataJSON().offset > 0);
  await picker.setFiles({ name: "手机资料.txt", mimeType: "text/plain", buffer: picked });
  await finalRequest;
  await button("收起").click();
  await button("桌面").click();
  await page.locator(".grant-help").waitFor();
  await upload.filter({ hasText: "95" }).waitFor();
  await upload.click();
  await button("收起").waitFor();
  await fits();
  lastChunk.resolve();
  await label("已存入收件夹").waitFor();
  await button("完成").click();
  assert.equal(parts.length, 2);
  assert(Buffer.concat(parts).equals(picked));
  await button("文件").click();
  await label("手机资料.txt").waitFor();
  await search.fill("手机资料");
  await page.locator(".file-library").getByText("收件夹", { exact: true }).waitFor();
  assert.equal(requests.at(-1).view, "recent");
  assert.equal(requests.at(-1).query, "手机资料");
  await fits();
  await page.evaluate(() => {
    window.reads = 0;
    Object.defineProperty(navigator, "clipboard", { value: {
      async read() {
        if (++window.reads === 1) throw new DOMException("denied", "NotAllowedError");
        return [{ types: ["text/plain", "image/png"], async getType(type) {
          if (type !== "image/png") throw new Error("Unexpected clipboard format");
          return new Blob(["screenshot"], { type });
        } }];
      },
    } });
  });
  await label("暂存").click();
  await label("暂无文件").waitFor();
  await search.fill("截图");
  await label("没有匹配的文件").waitFor();
  await upload.click();
  await button("粘贴截图").waitFor();
  await fits();
  assert.equal(await page.evaluate(() => window.reads), 0);
  await button("粘贴截图").click();
  await page.getByText(/无法读取剪贴板/).waitFor();
  assert.equal(staged.length, 0);
  await button("返回").click();
  await button("粘贴截图").click();
  await label("已存入暂存区").waitFor();
  assert.equal(bytes.get(staged[0].ref).toString(), "screenshot");
  await page.getByRole("dialog").getByText("手机截图-1.png").waitFor();
  await button("继续上传").click();
  const [album] = await Promise.all([page.waitForEvent("filechooser"), button("从相册选图").click()]);
  await album.setFiles([
    { name: "截图.JPG", mimeType: "image/jpeg", buffer: picked },
    { name: "第二张.png", mimeType: "image/png", buffer: Buffer.from("another") },
  ]);
  await label("已存入暂存区").waitFor();
  assert.deepEqual(await page.locator(".upload-results li").allTextContents(), ["手机截图-2.jpg", "手机截图-3.png"]);
  await button("完成").click();
  await label("手机截图-2.jpg").waitFor();
  await label("手机截图-3.png").waitFor();
  assert(bytes.get(staged[1].ref).equals(picked));
  assert.equal(await page.evaluate(() => window.reads), 2);
  assert.equal(await search.inputValue(), "截图");
  assert.equal(requests.at(-1).query, "截图");
  assert.equal(requests.at(-1).view, "temporary");
  await fits();
  await label("最近").click();
  await search.fill("");
  await label(a.name).click();
  await button("下载原件").waitFor();
  delete state.files;
  await refresh();
  await button("下载原件").waitFor({ state: "hidden" });
  await page.locator(".grant-help").waitFor();
  assert.equal(await button("文件").getAttribute("data-granted"), "false");
  assert.equal(await label(a.name).count(), 0);
  assert.equal(await upload.count(), 0);
  state.files = { version: "3", upload: true, library: false, folders: false };
  await refresh();
  await upload.click();
  await button("选择文件").waitFor();
  assert.equal(await button("粘贴截图").count(), 0);
  assert.equal(await button("从相册选图").count(), 0);
  delete state.files;
  await refresh();
  await button("选择文件").waitFor({ state: "hidden" });
  assert.equal(await upload.count(), 0);
  // Single-file delivery is independent of browsing the library. It must be
  // visible from Files even while the conversation list is hidden.
  const offer = { ...fixture("单独投递.txt", "文档", "仅此文件"), receipt: true };
  state.drop = offer;
  await refresh();
  const receive = button("接收 Mac 文件");
  await receive.waitFor();
  assert.equal(await page.locator(".file-library").count(), 0);
  assert.equal(await page.locator("nav [data-section=files] .ant-badge-count").count(), 1);
  const received = await fetchDownload(receive);
  assert.equal(received.name, offer.name);
  assert(received.data.equals(bytes.get(offer.ref)));
  await receive.waitFor({ state: "hidden" });
  assert.deepEqual(receipts, [offer.ref]);
  assert.deepEqual(errors, []);
  console.log("Files mobile passed · search, preview, downloads, ZIP, cross-tab upload, screenshot staging, grants and revocation");
} finally {
  lastChunk.resolve();
  await browser.close();
}
