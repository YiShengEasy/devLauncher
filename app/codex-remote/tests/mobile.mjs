// Run after building the mobile UI, with Playwright on NODE_PATH. The browser
// never contacts the real bridge, a real host or any external resource.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolve, sep } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({
  headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});
const origin = "https://remote.invalid";
const root = process.env.CODEX_REMOTE_TEST_DIST || fileURLToPath(new URL("../dist", import.meta.url));
const directory = "/Workspace/Ink";
const thread = {
  id: "live", status: "active", cwd: directory, projectCwd: directory,
  title: "修复登录后菜单定位错误", branch: "main", updatedAt: Date.now(), turnId: "turn", control: "direct",
};
const state = {
  identity: "owner",
  host: "MacBook Pro", mode: "shared", readOnly: false,
  projects: [{ name: "Ink", cwd: directory }, { name: "Desk", cwd: "/Workspace/Desk" }],
  threads: [
    thread,
    { ...thread, id: "ask", title: "检查移动端登录页构建结果", status: "waiting" },
    { ...thread, id: "desk", title: "更新出勤日历的时区", cwd: "/Workspace/Desk", projectCwd: "/Workspace/Desk", control: "queue" },
    { ...thread, id: "done", title: "优化搜索速度", status: "completed", turnId: undefined },
    { ...thread, id: "fail", title: "检查静态资源路径", status: "failed", control: "view", turnId: undefined },
  ],
  models: [{ id: "sample", name: "示例模型", efforts: ["low", "medium"] }],
  requests: [
    { id: "confirm", threadId: "ask", title: "确认运行测试", kind: "approval", detail: "npm test" },
    { id: "question", threadId: "ask", title: "选择测试范围", kind: "input", detail: "",
      questions: [{ id: "what", question: "需要测试什么？", options: [{ label: "仅登录", description: "运行登录测试" }] }] },
  ],
};
const items = [
  { id: "1", kind: "user", text: "帮我检查登录页在移动设备上的布局。" },
  { id: "2", kind: "assistant", text: "找到了 **2 处** 布局问题，正在检查修改。\n![不可加载](https://invalid.example/a)\n<script>alert(1)</script>" },
  { id: "3", kind: "command", text: "npm run build", detail: "build succeeded" },
  { id: "3b", kind: "tool", text: "搜索网页" },
  { id: "3c", kind: "command", text: "echo " + "hello\n".repeat(45), status: "failed" },
  { id: "4", kind: "file", text: "src/layout.css", detail: "+ padding: 12px;" },
  { id: "5", kind: "command", text: "npm run lint", status: "inProgress" },
];
const errors = [], posts = [];
const guestMessages = [];
const echoes = new Map();
// Pause exactly one request while leaving other reads and writes independent.
const delays = new Map();
function hold(op) {
  const { promise, resolve } = Promise.withResolvers();
  delays.set(op, promise);
  return resolve;
}
let pendingQueue;
let retryState = false, revoke = false, missing = false, dropSend = false;
try {
  const context = await browser.newContext({ locale: "zh-CN",
    viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", dialog => dialog.accept());
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      errors.push(url.origin);
      return route.abort();
    }
    if (!url.pathname.startsWith("/api/")) {
      const path = resolve(root, url.pathname === "/" ? "index.html" : "." + url.pathname);
      assert(path.startsWith(root.endsWith(sep) ? root : root + sep));
      return route.fulfill({ path });
    }
    const op = url.pathname.slice(5);
    if (op === "events") return route.fulfill({ status: 204 });
    const identity = request.headers()["x-codex-identity"];
    if (identity && identity !== state.identity) return route.fulfill({ status: 401, json: { error: "请重新配对" } });
    if (!["state", "pair"].includes(op)) assert.equal(identity, state.identity);
    if (op === "ping") return route.fulfill({ json: { route: "lan" } });
    if (op === "connect" && request.method() === "GET") return route.fulfill({ json: { enabled: false } });
    const delay = delays.get(op);
    delays.delete(op);
    const respond = async data => {
      const json = structuredClone(data);
      if (delay) await delay;
      return route.fulfill({ json });
    };
    if (op === "state") {
      if (revoke) return route.fulfill({ status: 401, json: { error: "请重新配对" } });
      if (retryState) {
        retryState = false;
        return route.fulfill({ status: 502, body: "Portal temporarily unavailable" });
      }
      return respond(state);
    }
    if (op === "thread") {
      if (missing) return route.fulfill({ status: 404, json: { error: "会话不存在或未授权" } });
      const thread = state.threads.find(t => t.id === url.searchParams.get("id"));
      if (state.guest) {
        assert(thread);
        return respond({ thread, items: guestMessages });
      }
      const recent = [...items, ...(echoes.get(thread.id) || [])];
      if (pendingQueue?.threadId === thread.id) recent.push(pendingQueue);
      const page = url.searchParams.has("cursor")
        ? { thread, items: [{ id: "0", kind: "user", text: "更早的内容" }] }
        : { thread, items: recent, nextCursor: "before" };
      return respond(page);
    }
    assert.equal(request.headers()["x-codex-remote"], "1", request.method() + " " + op);
    const body = request.postDataJSON();
    posts.push({ op, body });
    if (delay) await delay;
    if (op === "send" && dropSend) {
      dropSend = false;
      return route.abort("connectionreset");
    }
    if (op === "pair") {
      if (body.code === "GUEST1234567") Object.assign(state, {
        identity: "visitor", guest: true, host: "Codex", readOnly: false,
        projects: [], threads: [], models: [], requests: [],
      });
      return route.fulfill({ json: { ok: true, identity: state.identity } });
    }
    if (op === "send" && state.guest) {
      if (!body.threadId) state.threads.push({
        id: "guest-thread", title: "我的第一条对话", status: "active", turnId: "reply",
        cwd: "", projectCwd: "", updatedAt: Date.now(), control: "direct",
      });
      else Object.assign(state.threads[0], { status: "active", turnId: "next", updatedAt: Date.now() });
      const userMessageId = String(guestMessages.length);
      guestMessages.push({ id: userMessageId, kind: "user", text: body.text });
      return route.fulfill({ json: { threadId: "guest-thread", userMessageId, serverMs: 2 } });
    }
    if (op === "interrupt" && state.guest) Object.assign(state.threads[0], {
      status: "interrupted", turnId: undefined, updatedAt: Date.now(),
    });
    if (op === "respond") state.requests = state.requests.filter(p => p.id !== body.id);
    if (op === "send" && (body.queue || body.queueIfLocked)) {
      const message = [body.text, ...(body.files ?? []).map(() => "[图片]")].filter(Boolean).join("\n");
      pendingQueue = { threadId: body.threadId, id: "queued-" + posts.length, kind: "info", text: "排队中 · " + message };
      return route.fulfill({ json: { threadId: body.threadId, queued: true, queueId: pendingQueue.id,
        userMessageId: "message-" + posts.length, serverMs: 3 } });
    }
    if (op === "send") {
      const threadId = body.threadId || "done";
      const text = body.text + (body.files?.length ? "\n手机附件（临时文件） /tmp/test.txt" : "");
      const userMessageId = "post-" + posts.length;
      echoes.set(threadId, [...(echoes.get(threadId) || []), { id: "row-" + posts.length, kind: "user", text, userMessageId }]);
      return route.fulfill({ json: { threadId, userMessageId, serverMs: 4 } });
    }
    return route.fulfill({ json: { ok: true } });
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const click = name => button(name).click();
  // The navigation strip and its sheet repeat the question from the transcript.
  const text = name => page.getByText(name, { exact: true }).and(page.locator(":not(.qnav *, .qsheet *)"));
  const visible = name => text(name).waitFor();
  const timer = "查看发送耗时";
  const timings = page.getByRole("region", { name: "最近一次发送耗时" });
  const metrics = async () => (await timings.locator("dd").allInnerTexts()).map(value =>
    value === "—" ? null : parseFloat(value) * (value.includes("毫秒") ? 1 : 1000));
  const checkTiming = async () => {
    await timings.locator("dd").last().filter({ hasText: /秒/ }).waitFor();
    const [confirmed, question, first, painted] = await metrics();
    assert(confirmed != null && question != null && first != null && painted != null);
    assert(question <= first + 5 && first <= painted + 5);
    return painted;
  };
  const activity = page.locator(".activity-toggle");
  const folded = async () => {
    await visible("2 条命令 · 1 次工具调用");
    assert.equal(await activity.count(), 2);
    assert.equal(await page.locator('.activity-toggle[aria-expanded="true"]').count(), 0);
    assert.equal(await page.locator(".activity-items").count(), 0);
    await visible("src/layout.css");
    await visible("1 项失败");
    await activity.last().getByText("执行中").waitFor();
  };
  const last = () => posts.at(-1);
  const check = async name => {
    const layout = await page.evaluate(() =>
      [...document.querySelectorAll("body, .screen, main, nav, header, .composer, .toolbar")].map(
        el => [el.className, el.scrollWidth - el.clientWidth],
      ));
    assert.deepEqual(layout.filter(([, overflow]) => overflow > 1), [], name);
    if (process.env.MOBILE_SHOTS) await page.screenshot({ path: resolve(process.env.MOBILE_SHOTS, name + ".png") });
  };
  await page.goto(origin + "/#pair=ABCDEF123456");
  await visible(thread.title);
  assert.equal(page.url(), origin + "/");
  assert.equal(posts[0].body.code, "ABCDEF123456");
  await check("tasks");
  await text(thread.title).click();
  await folded();
  assert.equal(await page.locator(".status.active svg").evaluate(el => getComputedStyle(el).animationIterationCount), "infinite");
  assert.equal(await page.locator(".activity-toggle .running").first().evaluate(
    el => getComputedStyle(el, "::before").animationIterationCount), "infinite");
  await check("chat");
  assert.equal(await button(timer).count(), 0);
  await activity.first().click();
  await visible("npm run build");
  await visible("搜索网页");
  assert(!await text("build succeeded").isVisible());
  assert(!await text("npm run lint").isVisible());
  await text("npm run build").click();
  await visible("build succeeded");
  await check("commands");
  const longCommand = page.locator(".activity-items summary").filter({ hasText: "echo hello" });
  assert((await longCommand.boundingBox()).height < 60);
  await longCommand.click();
  assert((await longCommand.boundingBox()).height > 300);
  await longCommand.click();
  // Preserve the open group and its output across fresh history snapshots.
  const updated = page.waitForResponse(r => r.url().includes("/thread?id=live"));
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await updated;
  await visible("build succeeded");
  await click("加载更早的记录");
  await visible("更早的内容");
  await visible("build succeeded");
  await activity.first().click();
  await folded();
  await activity.last().click();
  await visible("npm run lint");
  assert(!await text("npm run build").isVisible());
  await click("查看变更");
  assert.equal(await activity.count(), 0);
  assert.equal(await text("npm run build").count(), 0);
  await text("src/layout.css").click();
  await visible("+ padding: 12px;");
  await page.getByLabel("消息", { exact: true }).fill("再检查一下桌面端");
  // A lost reply is ambiguous. Reconnect by reading the state and never replay a write.
  dropSend = true;
  const failSend = hold("send");
  await click("追加指令");
  await visible("发送中…");
  await visible("再检查一下桌面端");
  assert.equal(await page.locator("textarea").inputValue(), "");
  assert(await button("追加指令").isDisabled());
  failSend();
  await visible("连接中断或超时，请刷新确认结果");
  assert.equal(await button(timer).count(), 0);
  assert.equal(await page.locator(".outgoing").count(), 0);
  assert.equal(await page.locator("textarea").inputValue(), "再检查一下桌面端");
  await click("关闭提示");
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await visible("网络已断开，联网后将自动重连");
  assert(await button("追加指令").isDisabled());
  retryState = true;
  const reopened = page.waitForRequest(request => request.url().endsWith("/events"));
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.getByText(/正在自动重连/).waitFor();
  await page.getByText(/正在自动重连/).waitFor({ state: "hidden" });
  await reopened;
  assert.equal(await page.locator("textarea").inputValue(), "再检查一下桌面端");
  assert.equal(posts.filter(p => p.op === "send").length, 1);
  await click("追加指令");
  await page.waitForFunction(() => !document.querySelector(".outgoing") && document.querySelector("textarea")?.value === "");
  assert.equal(await text("再检查一下桌面端").count(), 1);
  assert.deepEqual(last(), { op: "send", body: { text: "再检查一下桌面端", threadId: "live", turnId: "turn" } });
  await Promise.all([page.waitForResponse(r => r.url().endsWith("/interrupt")), click("停止任务")]);
  assert.deepEqual(last(), { op: "interrupt", body: { threadId: "live", turnId: "turn" } });
  await click("返回");
  await text(state.threads[1].title).click();
  await folded();
  await visible("npm test");
  await visible("允许本次");
  await check("approval");
  await click("允许本次");
  await button("允许本次").waitFor({ state: "hidden" });
  assert.deepEqual(last().body, { id: "confirm", approve: true });
  await page.getByRole("button", { name: /仅登录/ }).click();
  await click("提交回答");
  await button("提交回答").waitFor({ state: "hidden" });
  assert.deepEqual(last().body, { id: "question", answers: { what: ["仅登录"] } });
  await click("返回");
  await text(state.threads[2].title).click();
  await visible("电脑正在执行任务，新消息将在本轮结束后处理。");
  await page.locator("textarea").fill("接下来跑测试");
  await click("排队发送");
  const waiting = "已排队，等待电脑接手";
  await visible(waiting);
  const queueBubble = page.locator(".queued-question");
  await queueBubble.filter({ hasText: "接下来跑测试" }).waitFor();
  assert.equal(await page.locator(".outgoing").count(), 0);
  assert.deepEqual(last().body, { text: "接下来跑测试", threadId: "desk", queue: true });
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
  await click(timer);
  await visible("排队确认");
  const queued = { id: "queued-user", userMessageId: "message-" + posts.length, kind: "user", text: "接下来跑测试" };
  echoes.set("desk", [
    { ...queued, id: "another", userMessageId: "old" },
    { id: "old-answer", kind: "assistant", text: "上一条同文消息的回复" },
  ]);
  await refresh();
  await visible("上一条同文消息的回复");
  assert.deepEqual((await metrics()).slice(1), [null, null, null]);
  const idleDesktop = "电脑已打开此会话，消息将排队发送。";
  const desk = state.threads[2];
  pendingQueue = undefined;
  echoes.get("desk").push(queued);
  await refresh();
  await visible("正在处理");
  assert.equal(await text(waiting).count(), 0);
  echoes.get("desk").push({ id: "response", kind: "assistant", text: "已开始测试" });
  Object.assign(desk, { status: "completed", turnId: undefined });
  await refresh();
  await visible(idleDesktop);
  await visible("已开始测试");
  assert.equal(await page.locator(".reply-progress").count(), 0);
  await checkTiming();
  await click(timer);
  assert.equal(await queueBubble.count(), 0);
  assert.equal(await button("停止任务").count(), 0);
  assert.equal(await page.getByLabel("模型").count(), 0);
  await check("desktop-open");
  await button("添加附件").waitFor();
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const data = "data:image/png;base64," + png;
  const picker = page.locator(".composer input[type=file]");
  assert.match(await picker.getAttribute("accept"), /image\/png/);
  await picker.setInputFiles({ name: "shot.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  await click("排队发送");
  await queueBubble.filter({ hasText: "[图片]" }).waitFor();
  assert.deepEqual(last().body, { text: "", threadId: "desk", queue: true, files: [{ name: "shot.png", data }] });
  pendingQueue = undefined;
  desk.control = "direct";
  await refresh();
  await click("模型");
  await click("示例模型");
  await page.locator("textarea").fill("保留草稿");
  await page.locator("input[type=file]").setInputFiles({ name: "draft.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
  desk.control = "queue";
  await refresh();
  await visible(idleDesktop);
  assert(await button("排队发送").isDisabled());
  await click("改用电脑的模型设置");
  assert(await button("排队发送").isDisabled());
  await click("draft.txt");
  assert.equal(await page.locator("textarea").inputValue(), "保留草稿");
  await click("排队发送");
  await queueBubble.filter({ hasText: "保留草稿" }).waitFor();
  assert.deepEqual(last().body, { text: "保留草稿", threadId: "desk", queue: true });
  desk.control = "direct";
  pendingQueue = undefined;
  await refresh();
  await button("发送").waitFor();
  await page.locator("textarea").fill("两端同时打开");
  await page.locator("textarea").evaluate((node, png) => {
    const clipboardData = new DataTransfer();
    const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
    clipboardData.items.add(new File([bytes], "paste.png", { type: "image/png" }));
    node.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData }));
  }, png);
  await click("发送");
  await queueBubble.filter({ hasText: "两端同时打开" }).waitFor();
  assert.deepEqual(last().body, { text: "两端同时打开", threadId: "desk", queueIfLocked: true, files: [{ name: "paste.png", data }] });
  pendingQueue = undefined;
  await click("返回");
  await text(state.threads[4].title).click();
  await visible("此会话由电脑端控制，请在电脑上操作");
  assert.equal(await button(timer).count(), 0);
  assert.equal(await page.locator("textarea").count(), 0);
  await click("返回");
  await click("项目");
  await check("projects");
  await click("置顶 Desk");
  assert.equal(await page.locator(".project-main strong").first().textContent(), "Desk");
  await text("Ink").click();
  await visible(thread.title);
  assert.equal(await text(state.threads[2].title).count(), 0);
  await click("新会话");
  await page.setViewportSize({ width: 320, height: 560 });
  await click("推理强度");
  await click("低");
  await click("模型");
  await click("示例模型");
  await click("推理强度");
  await click("中");
  await page.locator("input[type=file]").setInputFiles({ name: "test.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  await page.locator("textarea").fill("读取附件");
  await check("create");
  const acceptUpload = hold("send");
  await click("发送");
  await visible("发送中…");
  assert.equal(await page.locator(".outgoing .question").textContent(), "读取附件\ntest.txt");
  acceptUpload();
  await folded();
  assert.equal(await page.locator(".outgoing").count(), 0);
  await check("compact-chat");
  await click(timer);
  await visible("发送确认中，Mac 处理用时 4 毫秒");
  assert.deepEqual((await metrics()).slice(2), [null, null]);
  echoes.get("done").push({ id: "attachment", kind: "assistant", text: "已读取" });
  await refresh();
  await visible("已读取");
  await checkTiming();
  await check("compact-timing");
  assert.deepEqual(last().body, {
    text: "读取附件", cwd: directory, model: "sample", effort: "medium",
    files: [{ name: "test.txt", data: "data:text/plain;base64,aGVsbG8=" }],
  });
  await click("返回");
  await click("我的");
  await click("退出此设备");
  await visible("连接你的电脑");
  await check("pair");
  assert.equal(last().op, "logout");
  state.readOnly = true;
  await page.getByLabel("配对码").fill("abcdef 123456");
  await click("连接电脑");
  await visible(thread.title);
  assert.equal(await button("新会话").count(), 0);
  await text(thread.title).click();
  await visible("此设备仅可查看");
  assert.equal(await page.locator("textarea").count(), 0);
  await folded();
  await activity.first().click();
  await visible("npm run build");
  missing = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await visible("会话不存在或未授权");
  assert.equal(await text("npm run build").count(), 0);
  assert.equal(await button("查看变更").count(), 0);
  revoke = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await visible("连接你的电脑");
  assert.equal(await text(thread.title).count(), 0);
  // A separate tab scans the guest QR. The previous tab must discard
  // the owner's chat and unsent draft before it can use the new grant.
  revoke = missing = state.readOnly = false;
  await page.getByLabel("配对码").fill("ABCDEF123456");
  await click("连接电脑");
  await text(thread.title).click();
  await folded();
  await activity.first().click();
  await visible("npm run build");
  await page.locator("textarea").fill("未发送的私人草稿");
  await page.evaluate(() => {
    localStorage.setItem("codex-remote.notifications", "1");
    localStorage.setItem("codex-remote.star.saved", "1");
  });
  const second = await context.newPage();
  second.on("pageerror", error => errors.push(error.message));
  await second.goto(origin + "/#pair=GUEST1234567");
  await second.getByText("我的对话", { exact: true }).waitFor();
  await visible("连接你的电脑");
  assert.equal(await page.locator("textarea").count(), 0);
  assert.equal(await text("npm run build").count(), 0);
  await second.close();
  await page.addInitScript(() => {
    window.EventSource = class {
      static OPEN = 1;
      static CLOSED = 2;
      readyState = 1;
      constructor() { window.events = this; }
      close() { this.readyState = 2; }
    };
  });
  await page.goto(origin + "/?reopen=1#thread=live");
  await visible("我的对话");
  await visible("游客模式");
  const signal = name => page.evaluate(key => window.events[key](), name);
  const stateRead = () => page.waitForRequest("**/api/state?limit=20");
  const historyRead = () => page.waitForRequest("**/api/thread?id=guest-thread");
  await Promise.all([stateRead(), signal("onopen")]);
  await check("guest");
  assert.equal(await page.evaluate(() => Object.keys(localStorage)
    .some(k => k.startsWith("codex-remote.star.") || k === "codex-remote.notifications")), false);
  assert.equal(await page.locator("nav, .project-main, .request").count(), 0);
  assert(!/MacBook Pro|Ink|私人草稿|Workspace/.test(await page.locator("body").innerText()));
  await click("新对话");
  assert.equal(await page.locator("input[type=file], select, .chat-picker, .request").count(), 0);
  assert.equal(await page.locator("textarea").getAttribute("maxlength"), "8000");
  await page.locator("textarea").fill("你好");
  const acceptSend = hold("send");
  await click("发送");
  await visible("发送中…");
  await visible("你好");
  assert.equal(guestMessages.length, 0);
  const releaseState = hold("state"), releaseHistory = hold("thread");
  const parallel = Promise.all([stateRead(), historyRead()]);
  acceptSend();
  await parallel;
  await visible("已发送");
  await visible("你好");
  releaseHistory();
  await page.locator(".outgoing").waitFor({ state: "detached" });
  assert.equal(await text("你好").count(), 1);
  assert.deepEqual(last(), { op: "send", body: { text: "你好" } });
  await button("停止回复").waitFor();
  assert.equal(await button("追加指令").count(), 0);
  assert.equal(await button("查看变更").count(), 0);
  await check("guest-chat");
  await click(timer);
  await visible("发送确认中，Mac 处理用时 2 毫秒");
  await visible("正在回复");
  assert.equal(await page.locator(".reply-progress i").first().evaluate(el => getComputedStyle(el).animationIterationCount), "infinite");
  assert.deepEqual((await metrics()).slice(2), [null, null]);
  // Repeated updates for a single assistant ID must replace, never append.
  const reply = { id: "reply", kind: "assistant", text: "第一段" };
  guestMessages.push(reply);
  await signal("onmessage");
  // SSE should refresh the active conversation even with a stalled dashboard.
  await visible("第一段");
  assert.equal(await page.locator(".reply-progress").count(), 0);
  const painted = await checkTiming();
  releaseState();
  const staleRead = hold("thread");
  reply.text = "过时的回复";
  await Promise.all([historyRead(), signal("onmessage")]);
  reply.text = "重连后的完整回复";
  await signal("onerror");
  await signal("onopen");
  await visible(reply.text);
  staleRead();
  reply.text = "最后一段";
  await page.evaluate(() => { for (let i = 0; i < 20; i++) window.events.onmessage(); });
  await visible(reply.text);
  assert.equal(await page.locator(".markdown").count(), 1);
  assert.equal(await text("过时的回复").count(), 0);
  assert.equal(await checkTiming(), painted);
  await click("返回");
  await click("新对话");
  assert.equal(await button(timer).count(), 0);
  await visible("另一条对话正在回复");
  await page.locator("textarea").fill("其他对话");
  assert(await button("发送").isDisabled());
  assert.equal(await text("你好").count(), 0);
  await click("返回");
  await text("我的第一条对话").click();
  await visible(reply.text);
  await page.locator("textarea").fill("请继续");
  await page.locator("textarea").press("Control+Enter");
  await click("停止回复");
  await button("发送").waitFor();
  assert.deepEqual(last(), { op: "interrupt", body: { threadId: "guest-thread", turnId: "reply" } });
  const acceptContinue = hold("send");
  await click("发送");
  await visible("发送中…");
  await visible("请继续");
  const continueState = hold("state");
  acceptContinue();
  await page.locator(".outgoing").waitFor({ state: "detached" });
  await visible("请继续");
  assert.deepEqual(last(), { op: "send", body: { threadId: "guest-thread", text: "请继续" } });
  await button("停止回复").waitFor();
  continueState();
  await click("停止回复");
  await button("发送").waitFor();
  await page.locator("textarea").fill("请继续");
  await click("发送");
  await page.waitForFunction(() => document.querySelectorAll(".question").length === 3 && !document.querySelector(".outgoing"));
  assert.equal(await text("请继续").count(), 2);
  await click(timer);
  assert.deepEqual((await metrics()).slice(2), [null, null]);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
    delete document.hidden;
  });
  await page.getByText(/曾切到后台/).waitFor();
  guestMessages.push({ id: "second-reply", kind: "assistant", text: "第二条回复" });
  await signal("onmessage");
  await visible("第二条回复");
  await timings.locator("dd").nth(2).filter({ hasText: /秒/ }).waitFor();
  assert.equal((await metrics())[3], null);
  await click("返回");
  await visible("我的对话");
  await text("我的第一条对话").click();
  await text("请继续").nth(1).waitFor();
  assert.equal(await button(timer).count(), 0);
  await click("返回");
  await click("退出游客模式");
  await visible("连接你的电脑");
  assert.equal(last().op, "logout");
  assert.deepEqual(errors, []);
  console.log("Mobile UI passed · pairing, history, commands, diff, steering, interrupt, approvals, answers, queue, view, projects, creation, uploads, logout, reconnect, revocation, optimistic sends, parallel reads, streaming, guest chat and grant isolation");
} finally {
  await browser.close();
}
