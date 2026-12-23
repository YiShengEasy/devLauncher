// Offline mobile layout checks. Set MOBILE_SHOTS to keep the rendered screens.
import { monitorImage } from "./monitor-image.mjs";
import { pageThreads } from "../server/thread-page.mjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const root = resolve(process.env.CODEX_REMOTE_TEST_DIST || fileURLToPath(new URL("../dist", import.meta.url)));
const shots = process.env.MOBILE_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const desktopCss = readFileSync(new URL("../../src/components/ui/controls.css", import.meta.url), "utf8");
const silver = desktopCss.split(':root[data-keyboard-skin="silver"] {')[1].split("}")[0];
const silverValues = Object.fromEntries([...silver.matchAll(/--([a-z-]+): (#[a-f0-9]+);/g)].map(m => [m[1], m[2]]));

async function checkSilver(page, selector) {
  const colors = await page.evaluate(selector => {
    const root = getComputedStyle(document.documentElement);
    const token = name => root.getPropertyValue(name).trim();
    const button = getComputedStyle(document.querySelector(selector));
    return [token("--wash") || token("--bg"), token("--paper") || token("--card"), token("--ink"),
      token("--accent"), button.backgroundColor];
  }, selector);
  const channels = silverValues["dl-accent"].slice(1).match(/../g).map(h => parseInt(h, 16));
  assert.deepEqual(colors, [silverValues["theme-bg-solid"], silverValues["dl-surface"], silverValues["dl-text"],
    silverValues["dl-accent"], "rgb(" + channels.join(", ") + ")"]);
}

async function checkSignals(page) {
  const icon = page.locator(".thread.active .symbol svg").first();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  assert.equal(await icon.evaluate(el => getComputedStyle(el).animationIterationCount), "infinite");
  assert.ok(await icon.evaluate(async el => {
    const before = getComputedStyle(el).transform;
    await new Promise(resolve => setTimeout(resolve, 100));
    return getComputedStyle(el).transform !== before;
  }));
  assert.ok(await page.locator(".thread:not(.active) .symbol svg").evaluateAll(
    icons => icons.every(el => getComputedStyle(el).animationName === "none")));
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await icon.evaluate(el => getComputedStyle(el).animationName), "none");
  assert.ok(await page.locator(".thread").first().evaluate(el => getComputedStyle(el).transitionDuration === "0s"));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const colors = await page.evaluate(() => {
    const color = selector => getComputedStyle(document.querySelector(selector)).color;
    const status = ["active", "completed", "waiting", "failed", "interrupted"];
    return {
      icons: status.map(state => color(".thread." + state + " .symbol svg")),
      labels: status.map(state => color(".thread." + state + " .state-name")),
      quota: color(".quota [data-level=normal] strong"),
      upload: color(".upload-trigger svg"),
      nav: color("[data-section=tasks] svg"),
    };
  });
  assert.deepEqual(colors.icons, colors.labels);
  assert.equal(new Set(colors.icons).size, 5);
  for (const value of colors.icons) {
    const rgb = value.match(/\d+/g).map(Number);
    assert.ok(Math.max(...rgb) - Math.min(...rgb) >= 45, value);
  }
  assert.equal(colors.quota, colors.icons[0]);
  assert.equal(colors.upload, colors.icons[0]);
  assert.equal(colors.nav, colors.icons[0]);
}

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
  models: [
    { name: "GPT-5.4", id: "sample", efforts: ["low", "medium", "high"] },
    { name: "GPT-5.4 mini", id: "mini", efforts: ["low", "medium"] },
    { name: "GPT-5.3-Codex", id: "codex", efforts: ["medium", "high", "xhigh"] },
  ],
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

async function checkWide(page, check, name, native = false) {
  const initial = page.viewportSize();
  try {
    for (const width of [1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 850 });
      await page.waitForFunction(selector => Math.abs(document.querySelector(selector).getBoundingClientRect().bottom - innerHeight) < 1,
        native ? "#dock" : ".workspace > nav");
      if (!native) await page.locator('.workspace[data-wide=true]').waitFor();
      const dock = await page.locator(native ? "#dock" : ".workspace > nav").boundingBox();
      assert.ok(dock.x === 0 && dock.width <= 120 && dock.y === 0);
      if (name.includes("chat") || name === "tasks") {
        const list = await page.locator(native ? "#sessions" : ".session-list").boundingBox();
        const content = await page.locator(native ? "main.conversation" : ".conversations > :is(.chat,.session-start)").boundingBox();
        assert.ok(list.x >= dock.width && list.x + list.width <= content.x + 1);
        assert.ok(content.width >= 480 && content.x + content.width <= width + 1);
        if (!native && name === "chat" && width === 1440) {
          const input = page.locator(".composer textarea");
          const draft = await input.inputValue();
          await page.locator(".thread").filter({hasText: "检查图标资源路径"}).click();
          await page.locator(".thread[aria-current=true]").filter({hasText: "检查图标资源路径"}).waitFor();
          await page.locator(".thread").filter({hasText: codexChat.title}).click();
          await page.locator(".qnav").waitFor();
          assert.equal(await input.inputValue(), draft);
        }
      }
      assert.equal(dock.y + dock.height, 850);
      await check(name + "-wide-" + width);
    }
  } finally {
    await page.setViewportSize(initial);
    if (!native) await page.locator('.workspace[data-wide=false]').waitFor();
  }
}

async function exercise(browser, width, height, en) {
  const context = await browser.newContext({
    viewport: { width, height }, isMobile: width < 1000, hasTouch: width < 1000, serviceWorkers: "block",
    locale: en ? "en-US" : "zh-CN", reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  let paired = false;
  let joined = false, favorite = false;
  const groupInvite = "ABcd_0123456789-wxyzZQ";
  let desktop=false, invitations=0;
  let paged = width === 390 && !en;
  const archive = Array.from({ length: 47 }, (_, i) =>
    session("older-" + i, "归档会话 " + i, "completed", projects[0], 5000 + i));
  const invite="T".repeat(32);
  let receipt;
  await context.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) {
      errors.push("Unexpected network request to " + url.origin);
      return route.abort();
    }
    if (!url.pathname.startsWith("/api/")) {
      const file = resolve(root, url.pathname === "/" ? "index.html" : url.pathname === "/desktop/" ? "desktop/index.html" : "." + url.pathname);
      assert(file.startsWith(root + sep));
      return route.fulfill({ path: file });
    }
    if (url.pathname === "/api/pair") {
      paired = req.postDataJSON().code === "ABCDEF123456";
      return route.fulfill({ json: { ok: paired, identity: state.identity } });
    }
    if (!paired) return route.fulfill({ status: 401, json: { error: "请重新配对" } });
    if (url.pathname === "/api/connect") {
      assert.equal(req.headers()["x-codex-identity"], state.identity);
      const action = req.postDataJSON();
      if (action?.operation === "join") {
        assert.equal(action.code, groupInvite);
        joined = true;
      }
      if (action?.operation === "favorite") favorite = action.on;
      return route.fulfill({ json: joined ? {
        enabled: true, online: true, id: "phone", hostId: "mac", devices: [
          { name: "My phone", id: "phone", online: true },
          { name: "Studio", id: "mac", owner: true, online: true },
          { name: "Mac mini", id: "mini", online: true, favorite },
        ],
      } : { enabled: true, online: false } });
    }
    if (url.pathname === "/api/state") {
      if (!paged) return route.fulfill({ json: { ...state, desktop } });
      assert.equal(url.searchParams.get("limit"), "20");
      const result = pageThreads({ ...state, desktop, threads: state.threads.concat(archive) }, url.searchParams);
      assert(result.threads.length <= 20);
      return route.fulfill({ json: result });
    }
    if (url.pathname === "/api/desktop") {
      invitations++;
      assert(desktop);
      assert.equal(req.method(),"POST");
      assert.equal(req.headers()["x-codex-identity"],state.identity);
      return route.fulfill({ json: {token:invite} });
    }
    if (url.pathname === "/api/files") return route.fulfill({ json: { items: [
      { ref: "design", kind: "图片", name: "Dashboard.png", size: 2658450, project: "DevLauncher", modified: Date.now() },
      { ref: "notes", kind: "文档", name: "Sprint notes.pdf", size: 132101, inbox: true, modified: Date.now() - 660000 },
      { ref: "metrics", kind: "表格", name: "Weekly metrics.xlsx", size: 434012, modified: Date.now() - 8600000 },
    ] } });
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
    await page.locator(".qnav").waitFor();
    const geometry = await page.locator(".qnav").evaluate(nav => {
      const { top, height } = nav.getBoundingClientRect();
      return [height, ...Array.from(nav.querySelectorAll("svg, b, span"), child => {
        const rect = child.getBoundingClientRect();
        return Math.round(rect.top + rect.height / 2 - top);
      })];
    });
    assert.deepEqual(geometry, [40, 20, 20, 20, 20, 20]);
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async text => { window.copiedReply = text; } },
    }));
    await page.locator(".reply-copy").last().tap();
    assert.equal(await page.evaluate(() => window.copiedReply), history.get(thread.id).at(-1).text);
    if (thread === workChat) {
      await page.locator(".qnav button").last().tap();
      assert.equal(await page.locator(".qsheet header").evaluate(el => el.offsetHeight), 44);
      await page.locator(".qsheet input").fill("周会");
      assert.equal(await page.locator(".qsheet div button").count(), 1);
      await page.locator(".qsheet div button").tap();
      assert.equal(await page.locator(".qnav b").innerText(), "1 / 2");
      await button(en ? "Next question" : "下一条提问").tap();
      assert.equal(await page.locator(".qnav b").innerText(), "2 / 2");
      await button(en ? "Previous question" : "上一条提问").tap();
    }
    await composer.fill("能把这几项整理成清单吗？");
    await button(en ? "Send" : "发送").tap({ trial: true });
    if (thread === codexChat) {
      assert.match(await page.locator(".quota-summary").innerText(), en ? (width === 390 ? /7d left 37%/ : /5h left 8%/) : width === 390 ? /7 天剩余 37%/ : /5 小时剩余 8%/);
      const model = button(en ? "Model" : "模型");
      const effort = button(en ? "Reasoning effort" : "推理强度");
      const choices = page.locator(".picker-sheet[open] button[data-value]");
      assert.equal(await model.innerText(), "GPT-5.4");
      await model.tap();
      assert.deepEqual(await choices.allTextContents(), state.models.map(m => m.name));
      assert.equal(await page.locator('.picker-sheet[open] [aria-pressed=true]').innerText(), "GPT-5.4");
      await check("model-sheet");
      await button("GPT-5.3-Codex").tap();
      await page.emulateMedia({ colorScheme: "dark" });
      await page.locator("html[data-theme=dark]").waitFor();
      await effort.tap();
      await button(en ? "Extra high" : "极高").tap();
      await effort.tap();
      assert.equal(await choices.count(), 4);
      await check("effort-sheet");
      await page.keyboard.press("Home");
      assert.equal(await choices.first().evaluate(el => document.activeElement === el), true);
      await page.keyboard.press("End");
      assert.equal(await choices.last().evaluate(el => document.activeElement === el), true);
      await page.keyboard.press("Escape");
      assert.equal(await effort.evaluate(el => document.activeElement === el), true);
      await page.emulateMedia({ colorScheme: "light" });
      await model.tap();
      await button("GPT-5.4").tap();
      await effort.tap();
      assert.deepEqual(await choices.allTextContents(), en ? ["Low", "Medium", "High"] : ["低", "中", "高"]);
      await button(en ? "Close" : "关闭").tap();
      assert.equal(await effort.innerText(), en ? "Medium" : "中");
      assert.equal(await composer.inputValue(), "能把这几项整理成清单吗？");
    } else assert.equal(await page.locator(".quota-summary").count(), 0);
    await check(name);
    if (width === 390 && !en) await checkWide(page, check, name);
    await button(en ? "Send to Mac" : "传到 Mac").tap();
    await button(en ? "Paste image" : "粘贴截图").waitFor();
    await check(name + "-sheet");
    receipt = Promise.withResolvers();
    const [picker] = await Promise.all([page.waitForEvent("filechooser"), page.locator(".upload-choice[data-source=files]").tap()]);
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
    await page.locator(".pair-art").evaluate(image => image.decode());
    await check("pair");
    if (width >= 1000) {
      await button(en ? "Connect" : "连接电脑").click();
      await page.locator(".project-grid button").first().waitFor();
      await check("desktop-projects");
      await page.locator(".project-lookup input").fill("订单");
      assert.equal(await page.locator(".project-grid button").count(), 1);
      assert.ok(await page.locator(".thread").count() > 1);
      await page.locator(".project-grid button").click();
      await page.locator(".composer textarea").waitFor();
      await page.locator(".session-list .back").click();
      await page.locator(".project-lookup input").waitFor();
      await page.locator(".thread").filter({hasText: codexChat.title}).click();
      await page.locator(".qnav").waitFor();
      await check("desktop-chat");
      await page.locator("nav [data-section=files]").click();
      await text("Dashboard.png").waitFor();
      await check("desktop-files");
      await page.locator("nav [data-section=settings]").click();
      await page.locator(".settings-options").waitFor();
      await check("desktop-settings");
      console.log("Desktop mouse layout passed", width, height, en);
      return;
    }
    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator("html[data-theme=dark]").waitFor();
    await check("pair-dark");
    await page.emulateMedia({ colorScheme: "light" });
    await page.locator("html[data-theme=light]").waitFor();
    await button(en ? "Connect" : "连接电脑").tap();
    await text(codexChat.title).waitFor();
    await text("37%").waitFor();
    await page.locator(".quota time").first().waitFor();
    await checkSilver(page, ".title .ant-btn-primary");
    await check("tasks");
    if (width === 390 && !en) await checkWide(page, check, "tasks");
    if (width === 390 && !en) {
      assert.equal(await page.locator(".thread").count(), 20);
      await page.getByRole("button", { name: /加载更多/ }).tap();
      await page.locator(".thread").nth(39).waitFor();
      assert.equal(await page.locator(".thread").count(), 40);
      const lookup = page.getByRole("searchbox");
      await lookup.fill("归档会话 46");
      await text("归档会话 46").waitFor();
      assert.equal(await page.locator(".thread").count(), 1);
      paged = false;
      await lookup.fill("");
      await text(codexChat.title).waitFor();
      const probe = "**/api/ping";
      const wake = () => page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
      await page.locator(".connection .latency").first().waitFor();
      await page.route(probe, route => route.abort("timedout"));
      const failed = page.waitForEvent("requestfailed", req => req.url().endsWith("/api/ping"));
      await wake();
      await failed;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.locator(".connection").first().getAttribute("data-route"), "lan");
      await wake();
      await page.locator('.connection[data-route="reconnecting"]').first().waitFor();
      await page.unroute(probe);
      await wake();
      await page.locator('.connection[data-route="lan"]').first().waitFor();
    }
    await checkSignals(page);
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
    await page.locator('.title [data-section="projects"][aria-pressed=true]').waitFor();
    await page.locator('nav [data-section="tasks"][aria-current="page"]').waitFor();
    await page.locator(".project-main").filter({ hasText: "DevLauncher" }).tap();
    await text(codexChat.title).waitFor();
    await button(en ? "Back" : "返回").tap();
    await page.locator(".project-main").first().waitFor();
    await visit(en ? "Chats" : "对话");
    await visit(en ? "Inbox" : "消息");
    await text(codexChat.title).waitFor();
    await check("inbox");
    await visit(en ? "Files" : "文件");
    await text("Dashboard.png").waitFor();
    await check("files");
    if (width === 390 && !en) await checkWide(page, check, "files");
    await visit(en ? "Me" : "我的");
    await button(en ? "Sign out" : "退出此设备").waitFor();
    const group = page.locator(".cd-panel");
    await group.locator("input").last().fill(groupInvite);
    await button(en ? "Request to join" : "申请加入").tap();
    await button(en ? "Favorite Mac mini" : "收藏 Mac mini").tap();
    await group.locator('button[aria-pressed="true"]').waitFor();
    await button(en ? "Add computer address" : "添加电脑地址").tap();
    await group.locator("input").fill("https://target.example/#pair=SECRET");
    const save = button(en ? "Save" : "保存");
    assert(await save.isDisabled());
    await group.locator("input").fill("https://target.example");
    page.once("dialog", dialog => dialog.accept());
    await save.tap();
    await group.locator('a[href="https://target.example"]').waitFor();
    await check("settings");
    await button(en ? "Appearance" : "外观").tap();
    await page.locator('.picker-sheet[open] button[data-value="dark"]').tap();
    await page.locator("html[data-theme=dark]").waitFor();
    await check("settings-dark");
    await visit(en ? "Chats" : "对话");
    await text("37%").waitFor();
    await check("tasks-dark");
    await checkSignals(page);
    await text("WorkBuddy").tap();
    await text(workChat.title).waitFor();
    assert.equal(await page.locator(".quota").count(), 0);
    await check("workbuddy");
    await openChat(workChat, "workbuddy-chat");
    await visit(en ? "Me" : "我的");
    await button(en ? "Language" : "语言").tap();
    await page.locator(`.picker-sheet[open] button[data-value="${en ? "zh" : "en"}"]`).tap();
    await page.locator(en ? "html[lang=zh-CN]" : "html[lang=en]").waitFor();
    await text(codexChat.title).waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
    await visit(en ? "我的" : "Me");
    await button(en ? "语言" : "Language").tap();
    await page.locator('.picker-sheet[open] button[data-value="system"]').tap();
    await page.locator(en ? "html[lang=en]" : "html[lang=zh-CN]").waitFor();
    await text(codexChat.title).waitFor();
    assert.deepEqual(errors, []);
    const nav = page.getByRole("navigation", { name: en ? "Navigation" : "主导航" });
    const chats = nav.getByRole("button", { name: en ? "Chats" : "对话", exact: true });
    const entry = nav.getByRole("button", { name: en ? "Desktop" : "桌面", exact: true });
    assert.deepEqual(await nav.getByRole("button").evaluateAll(nodes => nodes.map(n => n.getAttribute("aria-label") || n.innerText.trim())),
      en ? ["Chats", "Desktop", "Files", "Me"] : ["对话", "桌面", "文件", "我的"]);
    await entry.tap();
    await page.locator(".grant-help").waitFor();
    assert.equal(await page.locator(".desktop-modal iframe").count(), 0);
    await chats.tap();
    desktop = true;
    let connections = 0;
    const jpeg = await page.evaluate(monitorImage, { width: 1280, height: 720 });
    const screen = Buffer.concat([Buffer.from([5, 0, 2, 208, 0, 0, 0, 0]), Buffer.from(jpeg, "base64")]);
    let displayPaused = false;
    let disconnect;
    let releaseFrame;
    await page.routeWebSocket("**/desktop/ws", ws => {
      connections++;
      disconnect = () => ws.close();
      ws.onMessage(data => {
        const msg = JSON.parse(data);
        if (msg.token === invite) ws.send(JSON.stringify({type:"hello", mac:true, screen_w:1280, screen_h:720}));
        if (msg.type === "display") displayPaused = !msg.enabled;
        if (msg.token === invite && !releaseFrame) releaseFrame = () => ws.send(screen);
        else if (msg.token === invite || (msg.type === "display" && msg.enabled)) ws.send(screen);
        if (msg.type === "ping") ws.send(JSON.stringify({type:"pong", id:msg.id}));
      });
    });
    await page.reload();
    await text(codexChat.title).tap();
    const draft = page.getByRole("textbox", {name: en ? "Message" : "消息", exact:true});
    await draft.fill("Draft");
    const frame = page.locator(".desktop-modal iframe");
    const viewer = page.frameLocator(".desktop-modal iframe");
    assert.equal(await frame.count(), 0);
    assert.equal(invitations, 0);
    assert.equal(connections, 0);
    const buttons = () => nav.getByRole("button").evaluateAll(nodes =>
      nodes.map(node => node.getBoundingClientRect().toJSON()));
    const layout = await buttons();
    await entry.tap();
    await viewer.locator("#desk").waitFor();
    assert(await viewer.locator("#credentials").evaluate(el => el.hidden));
    assert.equal(invitations, 1);
    assert.deepEqual(await buttons(), layout);
    assert.equal(await page.evaluate(() => sessionStorage.getItem("devlauncher.desktop.once")), null);
    assert(!page.url().includes(invite));
    const original = await frame.elementHandle();
    const firstDraw = viewer.locator("#stat-first");
    assert.equal(await firstDraw.textContent(), "—");
    assert.equal(await viewer.locator("html").getAttribute("data-theme"), "dark");
    if (shots && width === 390) await page.screenshot({ path: resolve(shots, `desk-loading-${en ? "en" : "zh"}.png`) });
    await page.waitForTimeout(90);
    releaseFrame();
    await viewer.locator("canvas[width='1280']").waitFor();
    const firstTime = await firstDraw.textContent();
    assert.match(firstTime, /^\d+ ms$/);
    assert(parseInt(firstTime) >= 85);
    assert.match(await viewer.locator("#stat-first-route").textContent(), /中转|Relay/);
    assert.match(await viewer.locator("#stat-first-draw").textContent(), /^\d+ ms$/);
    const area = selector => viewer.locator(selector).boundingBox();
    const bounds = await area("#surface");
    const picture = await area("#screen");
    assert(bounds.height > height * .32 && bounds.width >= width - 16, JSON.stringify(bounds));
    // The initial view must show both edges of the entire 16:9 monitor.
    assert(Math.abs(picture.width - width) < 1 && Math.abs(picture.height - width * 9 / 16) < 1,
      JSON.stringify(picture));
    assert(Math.abs(picture.x) < 1);
    await viewer.locator("#devices").tap();
    const devicesDialog = page.locator("dialog.desk-devices[open]");
    await devicesDialog.waitFor();
    await devicesDialog.getByRole("button", { name: en ? "Close" : "关闭" }).tap();
    await devicesDialog.waitFor({state:"hidden"});
    assert.equal(connections, 1);
    const capture = async mode => {
      if (shots) await page.screenshot({path: resolve(shots, `desk-${width}-${en ? "en" : "zh"}-${mode}.png`)});
    };
    await capture("portrait");
    const laps = width === 390 && !en ? 5 : 1;
    for (let i = 0; i < laps; i++) for (const key of ["tasks", "files", "settings", "desktop"]) {
      await nav.locator('[data-section="' + key + '"]').tap();
      if (key === "settings" && i === 0) {
        await button(en ? "Appearance" : "外观").tap();
        await page.locator('.picker-sheet[open] button[data-value="light"]').tap();
        await viewer.locator('html[data-theme="silver"]').waitFor({state:"attached"});
      }
      assert.deepEqual(await buttons(), layout);
    }
    await viewer.locator("canvas[width='1280']").waitFor();
    assert.equal(await firstDraw.textContent(), firstTime);
    assert.equal(invitations, 1);
    assert.equal(connections, 1);
    await page.setViewportSize({width: height, height: width});
    await viewer.locator("#desk.split.side").waitFor();
    const rotated = await area("#surface");
    assert(rotated.width > height * .23 && rotated.height > width * .62);
    assert((await area("#screen")).width > height * .59);
    await capture("landscape");
    // iPhone browsers may only support the CSS fullscreen fallback.
    await viewer.locator("#desk").evaluate(el => { el.requestFullscreen = undefined; });
    await viewer.locator("#full").tap();
    await nav.waitFor({state:"hidden"});
    assert.equal((await frame.boundingBox()).width, height);
    await viewer.locator("#restore").tap();
    await nav.waitFor();
    await page.setViewportSize({width, height});
    await viewer.locator('#splitter[aria-orientation="horizontal"]').waitFor();
    await chats.tap();
    await frame.waitFor({state:"hidden"});
    assert.equal(await draft.inputValue(), "Draft");
    assert(await original.evaluate(el => el.isConnected));
    await entry.tap();
    await viewer.locator("#desk").waitFor();
    assert(await frame.evaluate((el, first) => el === first, original));
    assert.equal(connections, 1);
    if (width === 390 && !en) {
      await chats.tap();
      await page.waitForTimeout(5300);
      assert.equal(displayPaused, true);
      assert(await original.evaluate(el => el.isConnected));
      assert.equal(await draft.inputValue(), "Draft");
      await entry.tap();
      await viewer.locator("#desk").waitFor();
      await viewer.locator("canvas[width='1280']").waitFor();
      assert.equal(connections, 1);
      await chats.tap();
      await frame.waitFor({state:"hidden"});
      // aria-hidden is committed by React before the iframe processes
      // desktop.visible. Wait until the viewer has actually stopped painting.
      await viewer.locator("canvas[width='1']").waitFor({state:"attached"});
      await disconnect();
      await frame.waitFor({state:"detached"});
      assert.equal(await draft.inputValue(), "Draft");
      await entry.tap();
      await viewer.locator("canvas[width='1280']").waitFor();
      assert.equal(connections, 2);
      assert.equal(invitations, 2);
    }
    await viewer.locator("#leave").click();
    await frame.waitFor({state:"detached"});
    assert.equal(await draft.inputValue(), "Draft");
    await page.goto(new URL("/desktop/", page.url()).href);
    await page.locator("#desk").waitFor();
    assert(!page.url().includes(invite));
    desktop=false;
    await page.getByRole("button",{name:en?"Disconnect":"断开连接",exact:true}).click();
    await text(codexChat.title).waitFor();
    await entry.waitFor();
    assert.deepEqual(errors, []);
    console.log("Mobile layout and desktop entry passed", width, height);
  } finally { await context.close(); }
}

// The no-Node gateway serves an independent, embedded HTML page.
async function nativeLayout(browser, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, locale: "zh-CN", isMobile: true, hasTouch: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let running = false;
  page.setDefaultTimeout(4000);
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, origin);
    if (url.pathname === "/") return route.fulfill({
      path: fileURLToPath(new URL("../../src-tauri/src/codex_remote/native/mobile.html", import.meta.url)),
    });
    if (/^\/desktop\/picker\.(css|js)$/.test(url.pathname)) return route.fulfill({
      path: fileURLToPath(new URL("../../src/builtins/remotedesk/viewer/" + url.pathname.split("/").at(-1), import.meta.url)),
    });
    const mocks = {
      "/pair": { token: "offline-fixture" },
      "/status": { library: true, upload: true, codex: true, workbuddy: true },
      "/files": { items: [
        { name: "DevLauncher 收件夹", folder: true, id: "folder" },
        { name: "Dashboard.png", size: 2634239, id: "png" },
        { name: "Sprint notes.pdf", size: 182772, id: "pdf" },
      ] },
      "/ai/list": { items: [{ title: "DevLauncher", id: "mock" }] },
      "/ai/history": { running, messages: [{ role: "user", text: "Hello" }, { role: "assistant", text: "Hi!" }] },
    };
    assert.ok(Object.hasOwn(mocks, url.pathname));
    return route.fulfill({ json: mocks[url.pathname] });
  });
  const choose = async (selector, value) => {
    await page.locator(selector).tap();
    await page.locator(`dialog.picker-sheet[open] button[data-value="${value}"]`).tap();
  };
  const check = async name => {
    if (shots) await page.screenshot({ path: resolve(shots, "native-" + width + "-" + name + ".png") });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name);
  };
  try {
    await page.goto(origin);
    await page.getByPlaceholder("16 位配对码").fill("ABCDEFGHIJKLMNOP");
    await check("pair");
    await choose("#lang", "en");
    assert.equal(await page.getByPlaceholder("16-character code").inputValue(), "ABCDEFGHIJKLMNOP");
    await page.getByRole("button", { name: "Pair" }).tap();
    await page.getByText("DevLauncher Inbox").waitFor();
    await checkSilver(page, ".bar .primary");
    await check("files");
    if (width === 390) await checkWide(page, check, "files", true);
    await page.locator("#sun").waitFor();
    const filesSearch = page.getByRole("searchbox");
    await filesSearch.fill("Sprint");
    await filesSearch.press("Enter");
    await page.getByText("Sprint notes.pdf").waitFor();
    const reload = page.waitForRequest(request => new URL(request.url()).pathname === "/files");
    await filesSearch.fill("");
    await reload;
    assert.ok(await filesSearch.evaluate(el => document.activeElement === el));
    await choose("#appearance", "dark");
    await choose("#lang", "system");
    await page.getByText("DevLauncher 收件夹").waitFor();
    await page.locator("#moon").waitFor();
    await check("files-dark");
    await page.locator("#dock [data-page=chats]").tap();
    await page.getByRole("button", { name: "Codex" }).tap();
    await page.locator(".row").first().tap();
    await page.locator("textarea").fill("Draft");
    await choose("#lang", "en");
    await page.getByPlaceholder("Message").waitFor();
    assert.equal(await page.locator("textarea").inputValue(), "Draft");
    await check("chat");
    if (width === 390) await checkWide(page, check, "chat", true);
    running = true;
    await page.locator("#refresh").tap();
    await page.getByText("Replying", { exact: true }).waitFor();
    assert.equal(await page.locator(".running").evaluate(el => getComputedStyle(el, "::before").animationIterationCount), "infinite");
    await check("running");
    await page.reload();
    await page.getByText("DevLauncher Inbox").waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
    assert.deepEqual(errors, []);
    console.log("Native mobile layout passed", width, height);
  } finally { await page.close(); }
}

const browser = await chromium.launch({
  headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});
try {
  await exercise(browser, 1366, 768, false);
  await exercise(browser, 1024, 720, true);
  for (const [width, height] of [[390, 844], [320, 660], [430, 932]]) {
    await nativeLayout(browser, width, height);
    for (const en of [false, true]) await exercise(browser, width, height, en);
  }
} finally { await browser.close(); }
