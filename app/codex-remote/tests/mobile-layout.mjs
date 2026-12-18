// Offline mobile layout checks. Set MOBILE_SHOTS to keep the rendered screens.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const root = resolve(process.env.CODEX_REMOTE_TEST_DIST || fileURLToPath(new URL("../dist", import.meta.url)));
const shots = process.env.MOBILE_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const origin = "https://layout.invalid";
const projects = ["DevLauncher", "订单管理后台", "设计系统", "数据报表服务", "移动端客户反馈与版本验收记录"].map(name =>
  ({ name, cwd: "/Workspace/products/" + name }));
const work = ["产品设计", "独立会话", "客户调研"].map(name => ({ name, cwd: "/WorkBuddy/" + name }));
function session(id, title, status, project, minutes, branch) {
  return {
    id, title, status, cwd: project.cwd, projectCwd: project.cwd, branch, control: "direct",
    updatedAt: Date.now() - minutes * 60000,
    ...(id.startsWith("wb:") ? { provider: "workbuddy", writeVersion: "mock" } : {}),
  };
}
const codexChat = session("home", "优化手机端任务列表的加载速度", "completed", projects[0], 15, "main");
const workChat = session("wb:notes", "整理产品周会纪要与跟进事项", "completed", work[0], 3);
const state = {
  host: "MacBook Pro", identity: "local-test", canReadQuota: true, mode: "shared", readOnly: false, projects,
  transport: "lan", files: { version: "1", library: true, folders: false, upload: true },
  requests: [{ id: "approve", threadId: "review", title: "批准运行测试", kind: "approval", detail: "npm test" }],
  models: [{ name: "GPT-5.4", id: "sample", efforts: ["low", "medium", "high"] }],
  threads: [
    session("review", "发布前检查与构建验证", "waiting", projects[0], 0, "release"),
    { ...session("orders", "修复订单详情页金额显示异常", "active", projects[1], 1, "fix/order-total"), turnId: "turn" },
    { ...session("report", "排查数据导出任务在跨时区切换后生成重复报表的问题", "active", projects[3], 8,
      "feature/analytics-report-exports-with-localized-timestamps"), turnId: "second" },
    codexChat,
    session("assets", "检查图标资源路径", "failed", projects[2], 38, "main"),
    session("logs", "补充搜索功能的回归测试", "completed", projects[4], 87, "test/search"),
    session("retry", "整理接口重试策略", "interrupted", projects[3], 180, "main"),
    session("cache", "检查本地缓存清理规则", "completed", projects[0], 300, "main"),
  ],
  workbuddy: { ready: true, projects: work, threads: [
    workChat,
    session("wb:research", "归纳本周客户访谈中的高频问题", "completed", work[2], 21),
    session("wb:plan", "制定下周的设计评审计划", "completed", work[0], 53),
    session("wb:copy", "核对邀请邮件中的活动时间与报名方式", "completed", work[1], 120),
    session("wb:news", "起草十二月产品更新说明", "completed", work[0], 260),
  ] },
};
const history = new Map([
  [codexChat.id, [
    { kind: "user", text: "帮我看看为什么任务列表首次打开比较慢，顺便检查一下移动端的搜索。" },
    { kind: "command", text: "npm run build:remote", status: "completed", detail: "Build complete" },
    { kind: "tool", text: "读取性能记录", status: "completed" },
    { kind: "assistant", text: [
      "主要耗时来自重复查询。现在列表和搜索共用一份缓存，首屏请求从 **8 次降到 2 次**。",
      "调整后的查询逻辑如下。", "```ts\nconst visibleThreads = project.threads.filter(thread => thread.title.includes(searchText));\n```",
      "1. 切换项目时保留搜索词。\n2. 手动刷新时重新读取任务。", "窄屏和长标题的用例均已通过。",
    ].join("\n\n") },
  ]],
  [workChat.id, [
    { kind: "user", text: "这次周会有哪些决定？帮我整理成简短的跟进清单。" },
    { kind: "assistant", text: "本周优先完成移动端改版，周五开始小范围试用。\n\n### 待跟进事项\n\n- **周三** 确认搜索和筛选的交互。\n- **周四** 完成开发验收。\n- **周五** 收集首批试用反馈。" },
    { kind: "user", text: "谁来整理试用反馈？" },
    { kind: "assistant", text: "产品组负责汇总，设计和研发各安排一人参加周五的复盘。" },
  ]],
]);

async function exercise(browser, width, height, en) {
  const context = await browser.newContext({
    viewport: { width, height }, isMobile: true, hasTouch: true, serviceWorkers: "block",
    locale: en ? "en-US" : "zh-CN", reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  let paired = false;
  let receipt;
  await context.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) {
      errors.push("Unexpected network request to " + url.origin);
      return route.abort();
    }
    if (!url.pathname.startsWith("/api/")) {
      const file = resolve(root, url.pathname === "/" ? "index.html" : "." + url.pathname);
      assert(file.startsWith(root + sep));
      return route.fulfill({ path: file });
    }
    if (url.pathname === "/api/pair") {
      paired = req.postDataJSON().code === "ABCDEF123456";
      return route.fulfill({ json: { ok: paired, identity: state.identity } });
    }
    if (!paired) return route.fulfill({ status: 401, json: { error: "请重新配对" } });
    if (url.pathname === "/api/state") return route.fulfill({ json: state });
    if (url.pathname === "/api/ping") return route.fulfill({ json: { route: state.transport } });
    if (url.pathname === "/api/upload") {
      const { name, size, temporary, data } = req.postDataJSON();
      assert.equal(name, "验收记录.pdf");
      assert.equal(temporary, undefined);
      assert.equal(Buffer.from(data, "base64").toString(), "mobile-test");
      await receipt.promise;
      return route.fulfill({ json: { done: true, offset: size } });
    }
    if (url.pathname === "/api/quota") return route.fulfill({ json: { windows: [
      ...(width === 390 ? [] : [{ minutes: 300, remaining: 8, resetAt: Date.now() + 3600000 }]),
      { minutes: 10080, remaining: 37, resetAt: Date.now() + 86400000 },
    ] } });
    if (url.pathname === "/api/events") return route.fulfill({ status: 204 });
    if (url.pathname === "/api/thread") {
      const id = url.searchParams.get("id");
      const thread = [...state.threads, ...state.workbuddy.threads].find(t => t.id === id);
      const items = (history.get(id) ?? []).map((item, i) => ({ id: String(i), ...item }));
      return route.fulfill({ json: { thread, items, model: "sample", effort: "medium" } });
    }
    errors.push("Unexpected operation " + url.pathname);
    return route.abort();
  });
  const text = name => page.getByText(name, { exact: true });
  const button = name => page.getByRole("button", { name, exact: true });
  const visit = name => page.getByRole("button", { name: new RegExp("^" + name + "(?:\\s*\\d+)?$") }).tap();
  const check = async name => {
    const key = (en ? "layout-en-" : "layout-") + width + "-" + name;
    if (!name.endsWith("-sheet")) assert.equal(await button(en ? "Send to Mac" : "传到 Mac").count(), paired ? 1 : 0, key);
    await page.evaluate(() => document.fonts.ready.then(() => {}));
    if (shots) await page.screenshot({ path: resolve(shots, key + ".png"), animations: "disabled" });
    // Code blocks can scroll horizontally inside the conversation. The page,
    // message list, input controls and navigation must stay inside the viewport.
    const overflow = await page.evaluate(() => [...document.querySelectorAll(
      "html, body, main, header, nav, footer, dialog, .top, .screen, .composer, .toolbar, .thread, .project-main",
    )].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => [el.tagName, el.className, el.scrollWidth, el.clientWidth]));
    assert.deepEqual(overflow, [], key);
    assert.deepEqual(errors, [], key);
  };
  const openChat = async (thread, name) => {
    await text(thread.title).tap();
    const composer = page.getByRole("textbox", { name: en ? "Message" : "消息", exact: true });
    await composer.waitFor();
    await page.getByText(history.get(thread.id).at(-1).text.split("\n").at(-1), { exact: true }).waitFor();
    await composer.fill("能把这几项整理成清单吗？");
    await button(en ? "Send" : "发送").tap({ trial: true });
    if (thread === codexChat) {
      assert.match(await page.locator(".quota-summary").innerText(), en ? (width === 390 ? /7d left 37%/ : /5h left 8%/) : width === 390 ? /7 天剩余 37%/ : /5 小时剩余 8%/);
    } else assert.equal(await page.locator(".quota-summary").count(), 0);
    await check(name);
    await button(en ? "Send to Mac" : "传到 Mac").tap();
    await button(en ? "Paste image" : "粘贴截图").waitFor();
    await check(name + "-sheet");
    receipt = Promise.withResolvers();
    const [picker] = await Promise.all([page.waitForEvent("filechooser"), button(en ? "Files" : "选择文件").tap()]);
    await picker.setFiles({ name: "验收记录.pdf", mimeType: "application/pdf", buffer: Buffer.from("mobile-test") });
    await button(en ? "Hide" : "收起").tap();
    receipt.resolve();
    await page.locator(".upload-toast").tap();
    await text(en ? "Saved to Inbox" : "已存入收件夹").waitFor();
    await text("验收记录.pdf").waitFor();
    await button(en ? "Done" : "完成").tap();
    assert.equal(await composer.inputValue(), "能把这几项整理成清单吗？");
    assert.equal(await page.locator(".composer .files").count(), 0);
    await page.setViewportSize({ width, height: 350 });
    await button(en ? "Send" : "发送").tap({ trial: true });
    await check(name + "-keyboard");
    await page.setViewportSize({ width, height });
    await button(en ? "Back" : "返回").tap();
  };
  try {
    await page.goto(origin);
    await page.getByLabel(en ? "Pairing code" : "配对码").fill("ABCDEF123456");
    await check("pair");
    await button(en ? "Connect" : "连接电脑").tap();
    await text(codexChat.title).waitFor();
    await text("37%").waitFor();
    await page.locator(".quota time").first().waitFor();
    await check("tasks");
    await page.getByRole("tab", { name: en ? /^Running/ : /^执行中/ }).tap();
    assert.equal(await page.locator(".thread").count(), 2);
    const search = page.getByRole("searchbox");
    await search.fill("订单");
    assert.equal(await page.locator(".thread").count(), 1);
    await search.fill("");
    await page.getByRole("tab", { name: en ? /^All/ : /^全部/ }).tap();
    await openChat(codexChat, "chat");
    await visit(en ? "Projects" : "项目");
    await button(en ? "Pin 设计系统" : "置顶 设计系统").tap();
    await check("projects");
    await visit(en ? "Inbox" : "消息");
    await text(codexChat.title).waitFor();
    await check("inbox");
    await visit(en ? "Settings" : "设置");
    await button(en ? "Sign out" : "退出此设备").waitFor();
    await check("settings");
    await visit(en ? "Tasks" : "任务");
    await text("WorkBuddy").tap();
    await text(workChat.title).waitFor();
    assert.equal(await page.locator(".quota").count(), 0);
    await check("workbuddy");
    await openChat(workChat, "workbuddy-chat");
    assert.deepEqual(errors, []);
    console.log("Mobile layout passed", width, height);
  } finally { await context.close(); }
}

const browser = await chromium.launch({
  headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});
try {
  for (const [width, height] of [[390, 844], [320, 660], [430, 932]]) for (const en of [false, true]) await exercise(browser, width, height, en);
} finally { await browser.close(); }
