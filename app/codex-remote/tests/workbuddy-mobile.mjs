// Same isolated Playwright setup as mobile.mjs. Never talk to a real Mac or CLI.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({
  headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});
const root = resolve(process.env.CODEX_REMOTE_TEST_DIST || fileURLToPath(new URL("../dist", import.meta.url)));
const origin = "https://mobile.invalid";
const id = "wb:00000000-1111-4222-8333-444444444444";
const thread = {
  id, provider: "workbuddy", title: "校对会议记录", status: "completed", control: "direct",
  cwd: "/Documents/WorkBuddy/Test", projectCwd: "/Documents/WorkBuddy", updatedAt: Date.now(), writeVersion: "summary",
};
const workbuddy = {
  threads: [thread], projects: [{ cwd: thread.projectCwd, name: "独立会话" }], ready: true,
};
const snapshot = {
  identity: "mine", host: "我的电脑", mode: "local", readOnly: false, models: [], requests: [],
  threads: [{ ...thread, provider: undefined, id: "one", title: "Codex 示例" }],
  projects: [{ cwd: thread.projectCwd, name: "Codex 项目" }], workbuddy,
};
const items = [{ kind: "assistant", text: "会议记录已准备好", id: "first" }];
const posts = [], errors = [];
let version = "initial", conflict = true;
const finish = status => Object.assign(thread, { status, turnId: undefined, updatedAt: Date.now() });
try {
  const context = await browser.newContext({ locale: "zh-CN",
    viewport: { width: 320, height: 660 }, isMobile: true, hasTouch: true, serviceWorkers: "block",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", d => d.accept());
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
    if (op === "events") return route.fulfill({ status: 204 });
    if (op === "state") return route.fulfill({ json: snapshot });
    assert.equal(req.headers()["x-codex-identity"], snapshot.identity);
    if (op === "thread") {
      assert.equal(url.searchParams.get("id"), id);
      if (!snapshot.workbuddy) return route.fulfill({ status: 404, json: { error: "会话不存在或未授权" } });
      const older = url.searchParams.has("cursor");
      return route.fulfill({ json: {
        thread: { ...thread, writeVersion: older ? "older-page" : version },
        items: older ? [{ kind: "user", text: "整理会议记录", id: "older" }] : items,
        nextCursor: older ? null : "101",
      } });
    }
    const body = req.postDataJSON();
    posts.push(body);
    assert.equal(body.threadId, id);
    if (op === "interrupt") {
      assert.equal(body.turnId, thread.turnId);
      finish("interrupted");
      return route.fulfill({ json: { ok: true } });
    }
    assert.equal(op, "send");
    assert.equal(req.headers()["x-codex-remote"], "1");
    assert.equal(body.writeVersion, version);
    if (conflict) {
      conflict = false;
      version = "refreshed";
      return route.fulfill({ status: 409, json: { error: "请刷新后重试" } });
    }
    Object.assign(thread, { status: "active", turnId: "remote", updatedAt: Date.now() });
    return route.fulfill({ json: { threadId: id } });
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const text = name => page.getByText(name, { exact: true });
  const composer = page.getByRole("textbox", { name: "消息" });
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  const fits = async name => {
    if (process.env.MOBILE_SHOTS) await page.screenshot({ path: resolve(process.env.MOBILE_SHOTS, name + ".png") });
    assert.deepEqual(await page.evaluate(() =>
      [...document.querySelectorAll("body, main, header, .composer, .toolbar, nav")]
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)), []);
  };

  await page.goto(origin);
  await text("Codex 示例").waitFor();
  await button("WorkBuddy").click();
  await text(thread.title).waitFor();
  await fits("workbuddy-tasks");
  assert.equal(await text("Codex 示例").count(), 0);
  assert.equal(await button("新会话").count(), 0);
  await page.getByRole("searchbox").fill("独立会话");
  await text(thread.title).waitFor();
  await button("项目").click();
  await text("独立会话").click();
  await text(thread.title).click();
  await text(items[0].text).waitFor();
  await page.getByText(/仅文字续聊/).waitFor();
  const oldNotice = "本轮只有工具请求，未实际执行，也没有最终答复。";
  items.push({ kind: "info", incomplete: true, id: "old", text: oldNotice });
  finish("failed");
  await refresh();
  await text(oldNotice).waitFor();
  await text("失败").waitFor();
  await button("加载更早的记录").click();
  await text("整理会议记录").waitFor();
  assert.equal(await page.locator('input[type="file"], select, .request, [aria-label="查看变更"]').count(), 0);
  assert.equal(await composer.getAttribute("maxlength"), "8000");
  await fits("workbuddy-chat");
  const draft = "列出行动项";
  await composer.fill(draft);
  const updated = page.waitForResponse(r => r.url().includes("/api/thread?") && version === "refreshed");
  await button("发送").click();
  await text("请刷新后重试").waitFor();
  await updated;
  assert.equal(await composer.inputValue(), draft);
  assert.deepEqual(posts[0], { text: draft, threadId: id, writeVersion: "initial" });
  await button("发送").click();
  await button("停止回复").waitFor();
  assert.deepEqual(posts[1], { text: draft, threadId: id, writeVersion: "refreshed" });
  assert.equal(await button("追加指令").count(), 0);
  assert.equal(await button("发送").count(), 0);
  await button("停止回复").click();
  await text("已停止").waitFor();
  assert.equal(await composer.inputValue(), draft);
  assert.deepEqual(posts[2], { threadId: id, turnId: "remote" });

  await button("发送").click();
  await button("停止回复").waitFor();
  finish("failed");
  const failedNotice = "WorkBuddy 只返回了工具请求，没有生成最终答复。本轮未写入。";
  items.push({ kind: "error", id: "err", text: failedNotice });
  await refresh();
  await text(failedNotice).waitFor();
  await text("失败").waitFor();
  assert.equal(await composer.inputValue(), draft);
  await button("发送").click();
  await button("停止回复").waitFor();
  await composer.fill("下一条草稿");
  finish("completed");
  items.pop();
  items.push({ kind: "user", id: "second", text: draft }, { kind: "assistant", id: "third", text: "只有一项" });
  await refresh();
  await text("只有一项").waitFor();
  assert.equal(await text(draft).count(), 1);
  assert.equal(await text(failedNotice).count(), 0);
  assert.equal(await text(oldNotice).count(), 1);
  assert.equal(await composer.inputValue(), "下一条草稿");
  await button("返回").click();
  await text(thread.title).waitFor();
  await button("返回").click();
  await button("消息").click();
  await text(thread.title).waitFor();
  assert.equal(await button("WorkBuddy").getAttribute("aria-pressed"), "true");

  workbuddy.ready = false;
  await page.goto(origin + "/?check=login#thread=" + encodeURIComponent(id));
  await text("只有一项").waitFor();
  await page.getByText(/登录 CodeBuddy/).waitFor();
  assert.equal(await composer.count(), 0);
  workbuddy.ready = true;
  Object.assign(thread, { status: "active", control: "view" });
  await refresh();
  await text("此会话由电脑端控制，请在电脑上操作").waitFor();
  assert.equal(await button("停止回复").count(), 0);
  assert.equal(await composer.count(), 0);
  Object.assign(thread, { status: "completed", control: "direct" });
  snapshot.readOnly = true;
  await refresh();
  await text("此设备仅可查看").waitFor();
  assert.equal(await composer.count(), 0);
  delete snapshot.workbuddy;
  await refresh();
  await text("Codex 示例").waitFor();
  assert.equal(await text("只有一项").count(), 0);
  assert.equal(await button("WorkBuddy").count(), 0);
  Object.assign(snapshot, { guest: true, identity: "visitor", threads: [], projects: [], workbuddy });
  await page.goto(origin + "/?check=visitor");
  await text("游客模式").waitFor();
  assert.equal(await button("WorkBuddy").count(), 0);
  assert.deepEqual(errors, []);
  console.log("WorkBuddy mobile passed · switching, projects, paging, stale writes, drafts, interruption, deduplication, read-only and revocation");
} finally {
  await browser.close();
}
