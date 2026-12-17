// Uses an isolated Vite build and an in-memory operations catalog.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const dist = resolve(process.argv[2] ?? "app/dist");
const origin = "https://operations.invalid";
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1090, height: 780 }, serviceWorkers: "block" });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", error => { errors.push(error.message); console.error(error.message); });
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const file = resolve(dist, "." + url.pathname);
    if (url.origin !== origin || !file.startsWith(dist + sep)) return route.abort();
    return route.fulfill({ path: file });
  });
  await page.addInitScript(() => {
    const prior = { id: "demo", name: "Demo", workflowId: "old", favorite: true,
      environment: "test", group: "联调", color: "blue", ports: [], services: [] };
    const local = { profile: "demo", plan: "sl", root: "/mock/demo", configFile: "etc/sl.yaml",
      configEnv: null, selectable: true, extensions: [".yaml"], note: "联调服务",
      digest: "fixture", catalog: "/mock/profiles.local.json", services: [{
        name: "后端", stepId: "local-1", worktree: "/mock/demo", ports: [8888],
        healthPath: null, command: "demo --config {config}", reuse: false,
      }] };
    const second = { ...prior, favorite: false, id: "second", name: "Second", group: "开发", workflowId: "wf2", ports: [5000] };
    prior.localDirectory = local.root;
    let desktop = { revision: 1, projects: [prior, second] };
    const historical = { id: "older-failure", workflowId: "wf2", workflowName: "Second", startedAt: 1000,
      status: "failed", steps: [{ stepId: "s", name: "检查服务", status: "failed", message: "历史错误", output: "private-log" }] };
    const callbacks = [], events = {};
    window.switchSkin = iconSkin => callbacks[events["theme-config-changed"]]({ payload: { iconSkin } });
    let navigation = { projectId: "second", runId: historical.id };
    window.navigate = request => {
      navigation = request;
      callbacks[events["operations-navigate"]]({ event: "operations-navigate", payload: null });
    };
    const status = { projectId: "demo", nextPlanId: "original", activeSessions: 0, ports: [], services: [] };
    const attempts = [];
    const active = () => {
      status.run = { id: "active", startedAt: Date.now(), status: "succeeded", recipeRevision: "v1", worktreeId: "tree", steps: [
          { stepId: "local-1", name: "后端", status: "succeeded", terminalSessionId: "api-terminal" }],
        operationsLaunch: { projectId: "demo", planId: status.nextPlanId, name: "sl" } };
      status.activeSessions = 1;
      status.activeRunId = "active";
      status.checkedPlanId = status.nextPlanId;
      status.nextPlanId = "original";
      status.readiness = "ready";
      status.ports = [{ port: 8888, reachable: true }];
      status.services = [{ serviceId: desktop.projects[0].services[0].id, port: 8888, mode: "tcp",
        owner: "worktree", healthy: true, latencyMs: 2, checkedAt: Date.now(), message: "TCP 可达" }];
      status.latestAttempt = status.run;
      attempts.unshift(status.run);
      return status.run;
    };
    const calls = window.calls = [];
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "operations" }, currentWebview: { label: "operations" } },
      transformCallback: fn => callbacks.push(fn) - 1,
      async invoke(cmd, args) {
        calls.push([cmd, args]);
        switch (cmd) {
          case "load_config": return { pages: [], workflows: [{ id: "old", enabled: true, name: "启动前后端", failurePolicy: "stop", description: "", steps: [
            { id: "dev", name: "前端开发服务", enabled: true, action: { type: "script", name: "前端开发服务", content: "npm run dev", shell: "terminal" },
              condition: { type: "always" }, delayMs: 0, completion: { type: "port_ready", port: 5173, host: "localhost", intervalMs: 100, timeoutMs: 10000 } }
          ] },
            { id: "wf2", enabled: true, name: "第二个入口", steps: [] },
            { id: "extra", enabled: true, name: "新增项目", steps: [
              { id: "ready", enabled: true, name: "就绪", action: { type: "script" }, completion: { type: "port_ready", port: 6789, host: "127.0.0.1" } },
            ] }] };
          case "plugin:event|listen": events[args.event] = args.handler; return args.handler;
          case "plugin:event|unlisten": return;
          case "plugin:window|is_visible": return true;
          case "plugin:window|is_minimized": return false;
          case "take_operations_navigation": { const request = navigation; navigation = null; return request; }
          case "operations_project_history": return args.projectId === "second" ? [historical] : structuredClone(attempts);
          case "list_workflow_capabilities": return [];
          case "list_workflow_runs": return [
            { ...historical, id: "job-4", status: "running", workflowName: "编译与检查", trigger: "manual" },
            { ...historical, id: "job-5", workflowName: "另一条记录", trigger: "manual" },
          ];
          case "load_projecttasks_data": return { schemaVersion: 3, projects: [], projectProfiles: [], lastRoot: "" };
          case "discover_project_tasks": return { projectId: "task-demo", projectName: "Demo", root: args.root, warnings: [], scannedFiles: 1,
            tasks: [{ id: "script", name: "verify-demo", provider: "package", providerLabel: "npm", sourceKey: "verify-demo",
              file: "package.json", line: 1, command: "npm run verify-demo", runnable: true, risk: "safe" }] };
          case "operations_ports": return [{ port: 8888, address: "127.0.0.1", process: "api", pid: 123 },
            { port: 9999, address: "127.0.0.1", process: "unrelated", pid: 8888 }];
          case "terminal_snapshot": return { offset: 13, data: btoa("api listening"), active: true };
          case "terminal_resize": return;
          case "operations_files_list": return { entries: args.directory === "etc"
            ? [{ path: "etc/other.yaml", name: "other.yaml", directory: false, size: 32 }]
            : [{ path: "etc", name: "etc", directory: true, size: 0 }] };
          case "operations_config_read": return { root: local.root, path: args.file, content: "password: fixture-secret",
            maskedContent: "password: ******", contentHash: "fixture", sensitiveCount: 1 };
          case "operations_config_backups": return [];
          case "operations_docker_connections":
          case "operations_podman_connections": return { installed: false, connections: [], message: "测试引擎" };
          case "operations_load": return structuredClone(desktop);
          case "operations_status":
            if (window.offline) throw new Error("探测超时");
            return structuredClone(desktop.projects.map(p => p.id === "demo" ? status : { projectId: p.id, activeSessions: 0, ports: [] }));
          case "local_launch_catalog": return [local];
          case "local_launch_inspect":
            return { ...local, services: local.services.map(s => ({
              ...s, issues: window.dependencyReady ? [] : ["缺少依赖 node_modules"],
            })) };
          case "plugin:dialog|open": return "/mock/demo/etc/other.yaml";
          case "operations_save": desktop = structuredClone(args.desktop); desktop.revision++; return desktop;
          case "operations_select_plan":
            if (window.holdSelection) await new Promise(resolve => { window.resumeSelection = resolve; });
            status.nextPlanId = args.planId;
            return;
          case "operations_prepare_environment":
            status.latestAttempt = { id: "failure", startedAt: Date.now(), status: "failed", recipeRevision: "v1", worktreeId: "tree",
              operationsLaunch: { projectId: "demo", planId: status.nextPlanId, name: "sl" },
              steps: [{ stepId: "preflight", name: "启动预检", status: "failed", message: "端口冲突",
                output: "private-log", failure: { code: "SERVICE_CONFLICT", port: 8888 } }] };
            attempts.unshift(status.latestAttempt);
            throw new Error("启动预检失败");
          case "operations_reverify": return active();
          case "operations_restart": return status.run;
          case "operations_stop": status.activeSessions = 0; status.activeRunId = null; status.run = null; return;
          case "set_clipboard_text": return;
          default: throw new Error("Unexpected command " + cmd);
        }
      },
    };
  });
  const button = name => page.getByRole("button", { name, exact: true });
  async function choose(trigger, name) {
    await trigger.click();
    await page.getByRole("option", { name }).click();
  }
  const calls = cmd => page.evaluate(name => window.calls.filter(([c]) => c === name), cmd);
  const snapshot = async name => {
    if (process.env.OPERATIONS_PREVIEWS_DIR) await page.screenshot({ animations: "disabled",
      path: resolve(process.env.OPERATIONS_PREVIEWS_DIR, name + ".png") });
  };
  await page.goto(origin + "/index.html?entry=operations");
  await page.getByText("历史错误", { exact: true }).waitFor();
  await page.getByText("缺少故障码", { exact: true }).waitFor();
  assert.equal((await calls("operations_project_history"))[0][1].projectId, "second");
  await snapshot("history");
  await page.getByRole("searchbox").fill("5000");
  await button("项目配置").click();
  await page.evaluate(() => window.navigate({ projectId: "demo" }));
  await page.getByText(/关闭面板后将打开搜索结果/).waitFor();
  await button("取消").click();
  await page.getByRole("heading", { name: "Demo", exact: true }).waitFor();
  assert.equal(await page.getByRole("searchbox").inputValue(), "");
  assert.equal((await calls("operations_select_plan")).length, 0);
  assert.equal((await calls("operations_save")).length, 0);
  await snapshot("single");
  assert.equal(await page.getByLabel("下次启动").count(), 0);
  await button("启动步骤").locator('[data-glyph="workflow"]').waitFor();
  await button("文件与配置").locator('[data-glyph="folder"]').waitFor();
  await button("启动步骤").click();
  await page.getByText("启动步骤 · 启动前后端", { exact: true }).waitFor();
  await button("保存步骤").waitFor();
  const stepIcon = page.locator('.ops-step-row [data-glyph="script"]');
  await stepIcon.waitFor();
  await page.evaluate(() => window.switchSkin("classic"));
  await stepIcon.waitFor({ state: "detached" });
  await page.evaluate(() => window.switchSkin("minimal"));
  await stepIcon.waitFor();
  await snapshot("steps");
  await button("返回").click();
  await button("文件与配置").click();
  await page.getByRole("region", { name: "项目文件" }).waitFor();
  await button("返回服务").click();
  await page.getByRole("searchbox").fill("second");
  await page.getByRole("heading", { name: "Demo", exact: true }).waitFor();
  await page.getByRole("searchbox").press("Enter");
  await page.getByRole("heading", { name: "Second", exact: true }).waitFor();
  await page.getByRole("searchbox").fill("demo");
  await page.getByRole("searchbox").press("Enter");
  await page.getByRole("searchbox").fill("");
  await button("容器").click();
  await choose(page.getByLabel("容器引擎"), "Podman");
  await button("重新检测 Podman").waitFor();
  await button("关闭容器工具").click();
  assert.equal((await calls("operations_docker_connections")).length, 1);
  assert.equal((await calls("operations_podman_connections")).length, 1);
  await button("运行终端").click();
  await page.getByText("暂无终端输出").waitFor();
  await button("添加项目").click();
  await snapshot("add");
  await button("管理启动步骤").click();
  await page.getByLabel("选择工作流").waitFor();
  await button("返回").click();
  await button("导入启动方案").click();
  const modal = page.getByRole("dialog");
  await modal.getByText("demo --config etc/sl.yaml").waitFor();
  await choose(modal.getByLabel("导入到", { exact: true }), /^Demo/);
  await button("选择文件").click();
  await modal.getByText("demo --config /mock/demo/etc/other.yaml").waitFor();
  await snapshot("import");
  await button("添加方案").click();
  await page.getByText(/配置来源/).waitFor();
  const saved = (await calls("operations_save"))[0][1].desktop.projects[0];
  assert.equal(saved.workflowId, "old");
  assert.equal(saved.launchPlans[0].target.config, "/mock/demo/etc/other.yaml");
  assert.equal(saved.services[0].launch.planId, saved.launchPlans[0].id);
  assert.equal((await calls("operations_select_plan"))[0][1].expectedRevision, 2);
  assert.equal((await calls("operations_prepare_environment")).length, 0);
  const showConfig = button("配置来源 · 查看配置");
  await showConfig.waitFor();
  await page.getByText("后端 · 缺少依赖 node_modules").waitFor();
  assert.deepEqual((await calls("local_launch_inspect")).at(-1)[1], {
    catalog: "/mock/profiles.local.json", profile: "demo", plan: "sl", digest: "fixture",
  });
  await snapshot("dependencies");
  await page.evaluate(() => { window.dependencyReady = true; });
  await button("重查依赖").click();
  await page.getByText("后端 · 缺少依赖 node_modules").waitFor({ state: "detached" });
  await showConfig.waitFor();
  assert.equal((await calls("operations_prepare_environment")).length, 0);
  // The previous file cannot be opened between selecting a plan and receiving its checks.
  await page.evaluate(() => { window.holdSelection = true; });
  const planMenu = page.getByLabel("下次启动", { exact: true });
  await choose(planMenu, /启动前后端/);
  await page.waitForFunction(() => Boolean(window.resumeSelection));
  assert.ok(await showConfig.isDisabled());
  await page.evaluate(() => { window.holdSelection = false; window.resumeSelection(); });
  await showConfig.waitFor({ state: "hidden" });
  const planId = saved.launchPlans[0].id;
  const planPreview = page.getByRole("region", { name: "搜索方案预览" });
  await page.evaluate(planId => window.navigate({ projectId: "demo", planId }), planId);
  await planPreview.getByText(/搜索命中.*8888/).waitFor();
  await planPreview.getByText(/目标配置.*other.yaml/).waitFor();
  assert.ok(await button("准备环境").isDisabled());
  await planPreview.getByRole("button", { name: "取消" }).click();
  assert.equal((await calls("operations_select_plan")).length, 2);
  assert.equal((await calls("operations_prepare_environment")).length, 0);
  await page.getByRole("searchbox").fill("demo sl");
  await page.getByRole("searchbox").press("Enter");
  await button("选用此方案").click();
  await planPreview.waitFor({ state: "hidden" });
  assert.equal((await calls("operations_select_plan")).at(-1)[1].planId, planId);
  await page.getByRole("searchbox").fill("");
  await showConfig.waitFor();
  assert.equal((await calls("operations_config_read")).length, 0);
  await showConfig.click();
  await page.getByText("password: ******", { exact: true }).waitFor();
  assert.deepEqual((await calls("operations_config_read"))[0][1], { projectId: "demo", file: "etc/other.yaml" });
  assert.equal(await page.getByLabel("配置文件原文").count(), 0);
  assert.equal(await page.getByText(/fixture-secret/).count(), 0);
  await button("返回服务").click();
  await button("项目任务").click();
  await page.getByText("verify-demo", { exact: true }).first().waitFor();
  assert.equal((await calls("discover_project_tasks"))[0][1].root, "/mock/demo");
  await snapshot("tasks");
  await button("服务").click();
  await button("准备环境").click();
  await page.getByText(/检查占用进程的工作目录/).waitFor();
  await button("复制给 Codex").click();
  const copy = (await calls("set_clipboard_text"))[0][1];
  assert.ok(copy.suppressHistory && copy.text.includes("8888") && !copy.text.includes("private-log") && !copy.text.includes("/mock/"));
  await button("检查端口 8888").click();
  await button("关闭端口管理").click();
  await snapshot("failure");
  await button("运行历史").click();
  await page.locator(".ops-history-item summary").click();
  await page.getByText("预览复制内容").click();
  assert.equal(await page.locator(".ops-history-item > details pre").textContent(), copy.text);
  await snapshot("diagnosis");
  await page.getByText("预览复制内容").click();
  await page.locator(".ops-history-item").getByRole("button", { name: "按原方案复验 · sl" }).click();
  await page.getByLabel("只看失败").check();
  await button("查看同条件后续运行 · 已完成").click();
  await page.locator(".ops-history-item[open]").getByText("active", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("只看失败").isChecked(), false);
  await button("运行终端").click();
  await button("重启当前").waitFor();
  assert.equal((await calls("operations_reverify"))[0][1].runId, "failure");
  assert.equal(await button("准备环境").count(), 0);
  await page.getByText(/api listening/).first().waitFor();
  await button(":8888").click();
  await page.getByRole("cell", { name: "api", exact: true }).waitFor();
  assert.equal(await page.getByRole("cell", { name: "unrelated" }).count(), 0);
  await button("关闭端口管理").click();
  await button("查看后端日志").click();
  await page.locator(".ops-session-terminal .xterm").waitFor();
  await page.getByRole("tab", { name: "全部" }).click();
  await snapshot("running");
  await page.setViewportSize({ width: 850, height: 560 });
  await snapshot("narrow");
  assert.ok(await page.locator(".ops-workspace-detail").evaluate(el => el.scrollWidth <= el.clientWidth));
  await page.evaluate(() => { window.offline = true; window.dispatchEvent(new Event("focus")); });
  await page.getByText(/状态检查失败/).waitFor();
  assert.ok(await button("重启当前").isDisabled());
  assert.ok(await button("停止").isDisabled());
  await page.evaluate(() => { window.offline = false; });
  await button("重新检查").click();
  await button("重启当前").click();
  assert.equal((await calls("operations_restart"))[0][1].expectedPlanId, null);
  assert.equal((await calls("operations_restart"))[0][1].expectedRunId, "active");
  await choose(page.getByLabel("按状态筛选"), /运行中/);
  await button("停止").click();
  await page.getByText("没有匹配的项目").waitFor();
  await page.getByRole("heading", { name: "Demo", exact: true }).waitFor();
  assert.deepEqual((await calls("operations_stop"))[0][1], { projectId: "demo", expectedRevision: 2, expectedRunId: "active" });
  await choose(page.getByLabel("按状态筛选"), /全部状态/);
  assert.equal((await calls("operations_stop")).length, 1);
  await page.getByRole("searchbox").fill("8888");
  await page.getByRole("complementary", { name: "项目列表" }).getByText("Demo", { exact: true }).waitFor();
  await page.evaluate(() => window.navigate({ projectId: "demo", runId: "older-failure" }));
  await page.getByText(/在此项目中找不到所选运行/).waitFor();
  assert.equal(await page.getByText("历史错误", { exact: true }).count(), 0);
  assert.equal((await calls("operations_prepare_environment")).length, 1);
  assert.equal((await calls("operations_start")).length, 0);
  assert.equal((await calls("run_workflow")).length, 0);
  await button("添加项目").click();
  await choose(modal.getByLabel("启动工作流", { exact: true }), /新增项目/);
  assert.equal(await page.getByLabel("项目名称").inputValue(), "新增项目");
  await page.getByText("访问地址与服务检查").click();
  await button("使用工作流检查端口 · 6789").click();
  await button("保存").click();
  await page.getByRole("heading", { name: "新增项目", exact: true }).waitFor();
  const added = (await calls("operations_save")).at(-1)[1].desktop.projects.at(-1);
  assert.equal(added.workflowId, "extra");
  assert.deepEqual(added.ports, [6789]);
  assert.equal((await calls("operations_prepare_environment")).length, 1);
  await page.evaluate(() => window.navigate({ section: "workflows" }));
  await page.getByRole("region", { name: "管理工作流" }).waitFor();
  await button("返回").click();
  await page.evaluate(() => window.navigate({ section: "tasks", runId: "job-4" }));
  await page.getByRole("heading", { name: "编译与检查", exact: true }).waitFor();
  await button("关闭工作流记录").click();
  await page.evaluate(() => window.navigate({ section: "tasks" }));
  await page.getByRole("region", { name: "项目任务" }).waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS project navigation, scoped history, tools, project tasks, import, diagnosis, retry, restart, stop and port search.");
} finally {
  await browser.close();
}
