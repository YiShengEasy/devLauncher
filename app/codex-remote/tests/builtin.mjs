// Run after building DevLauncher. Exercise the actual launcher routes with
// an isolated IPC stub so this test never modifies real phone permissions.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const root = fileURLToPath(new URL("../../dist/", import.meta.url));
const host = "https://devlauncher.invalid";
const errors = [];
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 800, height: 680 }, serviceWorkers: "block" });
  page.setDefaultTimeout(4500);
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const path = resolve(root, "." + url.pathname);
    if (url.origin !== host || !path.startsWith(root)) return route.abort();
    return route.fulfill({ path });
  });
  await page.addInitScript(() => {
    const url = "https://phone.example.invalid";
    const label = location.search.includes("view=codexremote") ? "codexremote" : "main";
    const pair = {
      code: "TEST1234DEMO", url: url + "/#pair=TEST1234DEMO",
      expiresAt: Date.now() + 3600000, autoRenew: true, readOnly: false, projects: [],
    };
    let guestCounter = 0;
    const state = {
      mode: "local", background: true, desktopPairingLifetime: !location.search.includes("trust-upgrade"), desktopSupported:true, trackpadSupported:!location.search.includes("trackpad-update-test"), fileDropSupported:!location.search.includes("update-test"), dropReceipts:!location.search.includes("receipt-upgrade"), url, pair, guestSupported: true, workspaceSupported: true, frp: { state: "online" },
      devices: [], projects: [{ name: "文档工具", cwd: "/workspace/docs" }],
    };
    window.calls = [];
    window.fileScopes = [];
    window.trustCalls = [];
    window.service = state;
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async value => { window.copied = value; } },
    });
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label }, currentWebview: { label } },
      transformCallback() { return 1; },
      async invoke(command, args) {
        if (command === "load_config") return { pages: [] };
        if (command === "plugin:event|listen") return 1;
        if (command === "plugin:dialog|open") {
          if (!args.options.directory || !args.options.multiple) throw Error("Expected a folder picker");
          return window.chosenFolders;
        }
        if (command === "desktop_quick_control") {
          if (args.action === "pairAnytime") {
            window.desktopPairOwner = args.id;
            state.pair = { ...pair,anytime:true,autoRenew:false,expiresAt:Date.now()+120000 };
            return new Promise(resolve => { window.finishDesktopPair = resolve; });
          }
          window.trustCalls.push(args);
          const device = state.devices.find(d => d.id === args.id);
          device.desktop = args.action === "trust";
          window.quick = { canTrust: true, id: device.desktop ? args.id : null, trusted: device.desktop, autoStart: device.desktop };
          return structuredClone(window.quick);
        }
        if (command !== "codex_remote_control") {
          window.calls.push(command);
          return;
        }
        const request = args.request;
        if (request.action !== "status") window.calls.push(request.action);
        if (request.action === "cancelPair") delete state.pair;
        if (request.action === "pair") state.pair = { ...pair, ...request, autoRenew: false };
        if (request.action === "guestPair") {
          const code = "GUEST" + String(++guestCounter).repeat(7);
          state.guestPair = { code, url: url + "/#pair=" + code, expiresAt: Date.now() + 3600000 };
        }
        if (request.action === "cancelGuestPair") delete state.guestPair;
        if (request.action === "updateBackground") Object.assign(state,{ trackpadSupported:true,fileDropSupported:true,dropReceipts:true,desktopPairingLifetime:true });
        if (request.action === "desktop") {
          const device=state.devices.find(d=>d.id===request.id);
          device.desktop=request.enabled;
          if (!device.desktop && window.quick?.id === request.id) window.quick.autoStart = false;
        }
        if (request.action === "files") {
          window.fileScopes.push(structuredClone(request));
          const device = state.devices.find(d => d.id === request.id);
          const { library, folders, upload } = request;
          if (library || folders.length || upload) device.files = { library, folders, upload };
          else delete device.files;
        }
        if (request.action === "revoke") {
          const device = state.devices.find(d => d.id === request.id);
          if (device?.guest) delete state.guestPair;
          else delete state.pair;
          state.devices = state.devices.filter(d => d.id !== request.id);
        }
        return structuredClone({ running: true, stopping: false, background: { installed: true }, state, quick: window.quick });
      },
    };
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const qr = page.locator(".cr-with-qr > svg");
  // Exercise a clean Mac without runtime installers, then an existing
  // configuration from before the native option was added.
  await page.addInitScript(() => {
    if (!location.search.includes("native-test")) return;
    Object.defineProperty(navigator, "platform", {value:"MacIntel"});
    let options;
    const ipc = window.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    ipc.invoke = async (command, args) => {
      if (command !== "codex_remote_control") return invoke(command, args);
      const req = args.request;
      if (req.action !== "status") window.calls.push(req.action);
      if (location.search.includes("repair-test")) {
        if (req.action === "repairBackground") window.repaired=true;
        return {running:true,repairable:!window.repaired,
          options:{native:true,login:true,mode:"public",origin:"https://example.invalid",port:43210,frpcConfig:"demo.toml"},
          state:{devices:[],projects:[],url:"https://example.invalid",frp:{state:window.repaired?"running":"retrying",attempt:1}}};
      }
      if (req.action === "certificate") return {ip:req.ip,expiresAt:Date.now()+86400000,cert:"/demo/server.pem",key:"/demo/server.key",name:"test.crt",fingerprint:"test"};
      if (req.action === "start") options = window.started = req.options;
      if (req.action === "stop") options = undefined;
      return {running:!!options,options,suggestedIp:"192.168.1.18",state:options && {
        url:"https://192.168.1.18:47831",projects:[],devices:[],filesSupported:true,workbuddySupported:true,
      }};
    };
  });
  await page.goto(host + "/index.html?view=codexremote&native-test");
  const nativeButton = name => page.getByRole("button",{name,exact:true});
  await nativeButton("生成证书并开启").click();
  await nativeButton("生成配对码").waitFor();
  assert.equal(await nativeButton("游客模式").count(),0);
  assert.equal(await page.evaluate(()=>window.started.native),true);
  assert.equal(await page.evaluate(()=>window.started.cert),"/demo/server.pem");
  assert.deepEqual(await page.evaluate(()=>window.calls.filter(c=>["check_environment","certificate","start","codex_lan_acceleration"].includes(c))),["certificate","start"]);
  await nativeButton("服务设置").click();
  await nativeButton("关闭服务").click();
  await nativeButton("开启服务").waitFor();
  await page.locator("#cr-ip").fill("192.168.1.22");
  await nativeButton("生成证书并开启").waitFor();
  await nativeButton("使用当前地址 192.168.1.18").click();
  await nativeButton("开启服务").waitFor();
  await page.evaluate(()=>{
    const key="codex-remote-settings-v1", saved=JSON.parse(localStorage.getItem(key));
    saved.ca.expiresAt=1;
    localStorage.setItem(key,JSON.stringify(saved));
  });
  await page.reload();
  await nativeButton("生成证书并开启").waitFor();
  await page.evaluate(()=>{
    const key="codex-remote-settings-v1", saved=JSON.parse(localStorage.getItem(key));
    saved.options.cert="/manual/owned.pem";
    saved.options.key="/manual/owned.key";
    localStorage.setItem(key,JSON.stringify(saved));
  });
  await page.reload();
  await nativeButton("开启服务").click();
  await nativeButton("生成配对码").waitFor();
  assert.equal(await page.evaluate(()=>window.started.cert),"/manual/owned.pem");
  assert.equal(await page.evaluate(()=>window.calls.includes("certificate")),false);
  await nativeButton("服务设置").click();
  await nativeButton("关闭服务").click();
  await nativeButton("兼容模式").click();
  await page.getByText("环境检查与软件下载",{exact:true}).waitFor();
  await page.evaluate(()=>localStorage.setItem("codex-remote-settings-v1",JSON.stringify({options:{mode:"public",origin:"https://example.invalid",port:43210}})));
  await page.reload();
  await page.getByText("环境检查与软件下载",{exact:true}).waitFor();
  assert.equal(await page.locator("#cr-origin").inputValue(),"https://example.invalid");
  assert.equal(await page.locator("#cr-port").inputValue(),"43210");
  await page.evaluate(()=>localStorage.removeItem("codex-remote-settings-v1"));
  await page.goto(host + "/index.html?view=codexremote&native-test&repair-test");
  await nativeButton("服务设置").click();
  await nativeButton("修复后台").click();
  await nativeButton("重启后台").click();
  await page.locator(".cr-hub-title").getByText(/frpc 进程运行中/).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.calls),["repairBackground"]);
  for (const scenario of ["trackpad-update-test","update-test","receipt-upgrade","trust-upgrade"]) {
    await page.goto(host + "/index.html?view=codexremote&" + scenario);
    await nativeButton("服务设置").click();
    await nativeButton("更新后台").click();
    await nativeButton("更新并重启").click();
    await nativeButton("更新后台").waitFor({state:"detached"});
    assert.deepEqual(await page.evaluate(()=>window.calls),["updateBackground"]);
  }
  console.log("Clean Mac native startup and legacy settings passed.");
  await page.goto(host + "/index.html?view=codexremote");
  await qr.waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  await page.locator(".cr-hub-title").getByText(/FRP · 公网隧道已连接/).waitFor();
  await page.getByText("可操作 · 全部项目", { exact: true }).waitFor();
  for (const [width, height] of [[800, 680], [620, 560]]) {
    await page.setViewportSize({ width, height });
    const bounds = await qr.boundingBox();
    assert(bounds.y >= 0 && bounds.y + bounds.height < height);
    assert(await page.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth));
    if (process.env.BUILTIN_SHOT) await page.screenshot({animations:"disabled", path: process.env.BUILTIN_SHOT + width + ".png" });
  }
  await button("复制网址").click();
  assert.equal(await page.evaluate(() => window.copied), "https://phone.example.invalid");
  await button("服务设置").click();
  await button("停用并关闭").click();
  await page.getByRole("alertdialog").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("alertdialog").waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.calls), []);
  await page.evaluate(() => { window.service.frp = { state: "retrying", attempt: 1 }; });
  await page.locator(".cr-tunnel").getByText(/公网隧道重连中/).waitFor();
  await button("我的设备").click();
  await page.evaluate(() => { window.service.frp = { state: "online" }; });
  const pairingQr = await qr.innerHTML();
  await button("停用配对码").click();
  // The shared URL stays available for previously paired phones.
  await page.getByText("配对新设备", { exact: true }).waitFor();
  assert.equal(await page.getByText("TEST1234DEMO", { exact: true }).count(), 0);
  assert.notEqual(await qr.innerHTML(), pairingQr);
  await page.getByText("限制项目（默认全部）").click();
  assert(await button("生成配对码").isDisabled());
  await page.getByRole("checkbox", { name: /文档工具/ }).check();
  await button("生成配对码").click();
  await page.getByText("只读 · 1 个项目", { exact: true }).waitFor();
  await page.getByText("更换配对码与权限").click();
  await button("可操作").click();
  await button("替换配对码").click();
  await button("生成控制配对码").click();
  await page.getByText("可操作 · 1 个项目", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes("TEST1234DEMO")), false);
  const ownerQr = await qr.innerHTML();
  await button("游客模式").click();
  await button("生成游客码").waitFor();
  assert.equal(await button("打开共享会话").count(), 0);
  assert.equal(await qr.count(), 0);
  assert.equal(await page.getByText("TEST1234DEMO").count(), 0);
  assert.equal(await page.getByRole("group", { name: "设备权限" }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.calls), ["cancelPair", "pair", "pair"]);
  await button("生成游客码").click();
  await page.getByText("GUEST1111111").waitFor();
  assert.equal(await qr.count(), 1);
  assert.notEqual(await qr.innerHTML(), ownerQr);
  assert.equal(await page.getByText("TEST1234DEMO").count(), 0);
  assert.equal(await page.getByText("文档工具").count(), 0);
  const guestBounds = await qr.boundingBox();
  assert(guestBounds.y >= 0 && guestBounds.y + guestBounds.height <= 560);
  if (process.env.BUILTIN_SHOT) await page.screenshot({animations:"disabled", path: process.env.BUILTIN_SHOT + "guest.png" });
  await button("更换游客码").click();
  await page.getByText("GUEST2222222").waitFor();
  await button("我的设备").click();
  await page.getByText("TEST1234DEMO").waitFor();
  assert.equal(await qr.innerHTML(), ownerQr);
  assert.equal(await page.getByText("GUEST2222222").count(), 0);
  await button("游客模式").click();
  await button("停用游客码").click();
  await button("生成游客码").waitFor();
  assert.equal(await qr.count(), 0);
  await page.evaluate(() => {
    window.service.filesSupported = true;
    window.service.desktopSupported = true;
    window.service.devices = [
      { id: "guest", guest: true, name: "Android", createdAt: Date.now(), projects: [] },
      { id: "owner", name: "iOS", createdAt: Date.now(), readOnly: false, projects: [] },
      { id: "limited", name: "浏览器", createdAt: Date.now(), readOnly: false, projects: ["/work"] },
      { id: "reader", name: "Android", createdAt: Date.now(), readOnly: true, projects: [] },
    ];
  });
  await button("生成游客码").click();
  await page.getByText("GUEST3333333").waitFor();
  await page.getByText("Android", { exact: true }).waitFor();
  assert.equal(await page.getByText("iOS · owner", { exact: true }).count(), 0);
  assert.equal(await button("开启文件访问").count(), 0);
  await button("管理 · Android · guest").click();
  await button("撤销").click();
  await button("撤销授权").click();
  await page.getByText("还没有游客配对。").waitFor();
  assert.equal(await qr.count(), 0);
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes("GUEST")), false);
  await page.evaluate(() => { delete window.service.guestSupported; });
  await page.getByText("当前服务不支持游客模式").waitFor();
  assert.equal(await button("生成游客码").count(), 0);
  await button("我的设备").click();
  await button("管理 · iOS · owner").waitFor();
  assert.equal(await qr.count(), 0);
  assert.equal(await button("撤销").count(), 1);
  await button("显示配对码").click();
  assert.equal(await qr.innerHTML(), ownerQr);
  await button("收起配对").click();
  if (process.env.BUILTIN_SHOT) await page.screenshot({animations:"disabled",path:process.env.BUILTIN_SHOT+"devices.png"});
  const shortId = name => ({ "iOS":"owner", "Android":"reader", "浏览器":"limite" })[name];
  const device = name => page.locator(".cr-pane .cr-device-card").filter({
    has: page.getByText("ID " + shortId(name), { exact: true })
  });
  const manage = async name => {
    const toggle = button("管理 · " + name + " · " + shortId(name));
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    await device(name).waitFor();
    assert.equal(await page.locator(".cr-pane .cr-device-card").count(), 1);
  };
  const openFiles = async name => {
    await manage(name);
    await device(name).getByRole("button", { name: "开启文件访问" }).click();
  };
  await manage("iOS");
  for (const label of ["Codex", "远程桌面", "文件互传"]) {
    await device("iOS").getByRole("group", {name:label, exact:true}).waitFor();
  }
  const files = page.getByRole("dialog", { name: "文件访问" });
  const library = files.getByRole("switch", { name: "文件库" });
  const upload = files.getByRole("switch", { name: "允许上传到收件夹" });
  assert.equal(await button("开启文件访问").count(), 1);
  await manage("浏览器");
  assert.equal(await device("浏览器").getByRole("button", { name: /文件访问/ }).count(), 0);
  await manage("iOS");
  assert.equal(await button("允许远控").count(),1);
  await device("iOS").getByRole("button",{name:"允许远控"}).click();
  await button("允许 15 分钟").click();
  await button("停止远控").click();
  await button("允许远控").waitFor();
  await page.evaluate(() => {
    window.quick = { canTrust: true, trusted: false, autoStart: false };
    window.service.desktopDurations = true;
  });
  await device("iOS").getByRole("button", { name: "随时连接", exact: true }).waitFor();
  assert.equal(await button("随时连接").count(), 1);
  await button("随时连接").click();
  await page.getByRole("alertdialog").waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.evaluate(() => window.trustCalls), []);
  await button("随时连接").click();
  await button("信任并开启").click();
  await page.getByText("随时连接已开启", {exact:true}).waitFor();
  await button("停止远控").click();
  await button("恢复随时连接").click();
  await page.getByText("随时连接已开启", {exact:true}).waitFor();
  await button("移除信任").click();
  await button("随时连接").waitFor();
  assert.deepEqual(await page.evaluate(() => window.trustCalls), [
    {action:"trust",id:"owner"}, {action:"trust",id:"owner"}, {action:"clear",id:"owner"},
  ]);
  await openFiles("Android");
  assert(await upload.isDisabled());
  assert(await button("保存权限").isDisabled());
  await library.click();
  await page.keyboard.press("Escape");
  await files.waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.fileScopes), []);
  await openFiles("iOS");
  assert.equal(await library.getAttribute("aria-checked"), "false");
  assert.equal(await upload.getAttribute("aria-checked"), "false");
  await library.click();
  await button("保存权限").click();
  await button("管理文件访问").click();
  assert.equal(await library.getAttribute("aria-checked"), "true");
  await page.evaluate(() => { window.chosenFolders = Array.from({ length: 9 }, (_, i) => "/work/" + i); });
  await button("添加文件夹").click();
  await files.getByText(/最多共享 8 个文件夹/).waitFor();
  await page.evaluate(() => { window.chosenFolders = ["/资料", "/资料", "/选错的目录"]; });
  await button("添加文件夹").click();
  await button("移除 /选错的目录").click();
  await upload.click();
  assert(await files.evaluate(el => el.scrollWidth <= el.clientWidth));
  await button("保存权限").click();
  await page.getByText("文件库 · 1 个共享文件夹 · 收件夹可上传", { exact: true }).waitFor();
  await button("管理文件访问").click();
  await button("关闭全部文件访问").click();
  await files.waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.fileScopes), [
    { action: "files", id: "owner", library: true, folders: [], upload: false },
    { action: "files", id: "owner", library: true, folders: ["/资料"], upload: true },
    { action: "files", id: "owner", library: false, folders: [], upload: false },
  ]);
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes("/资料")), false);
  assert.equal(await button("开启文件访问").count(), 1);
  await button("打开共享会话").click();
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.evaluate(() => window.calls), [
    "cancelPair", "pair", "pair", "guestPair", "guestPair", "cancelGuestPair", "guestPair", "revoke",
    "desktop", "desktop", "desktop", "files", "files", "files", "show_codexshared_window", "plugin:window|close",
  ]);
  // Two browser pairings on one phone must remain independently manageable.
  await page.setViewportSize({width:800,height:680});
  await page.evaluate(() => {
    const first = {id:"a12345-old",name:"Android",readOnly:false,projects:[],createdAt:Date.now()-86400000,desktop:true};
    const second = {...first,id:"c67890-new",createdAt:Date.now(),lastSeen:Date.now(),desktop:false};
    window.service.devices = [first,second];
    delete window.service.pair;
    window.service.portalOrigin = "https://remote.example.invalid";
    window.service.anytimePairSupported = true;
    window.service.connect = {owner:true,canLink:true,online:true,enabled:true,
      devices:[first,second].map(d=>({localId:d.id, pending:false}))};
    window.quick = {canTrust:true,id:first.id,trusted:true,autoStart:true};
  });
  const newRecord = button("管理 · Android · c67890");
  await newRecord.waitFor();
  await page.getByRole("searchbox").fill("c67890");
  await newRecord.click();
  await page.getByText("Android · a12345", {exact:true}).waitFor();
  await button("查看绑定设备").click();
  await button("移除信任").waitFor();
  await page.getByRole("group", {name:"设备组与 P2P"}).getByText("已入组 · 自动选路").waitFor();
  assert.equal(await page.evaluate(()=>window.trustCalls.length),3);
  if(process.env.BUILTIN_SHOT) await page.screenshot({animations:"disabled",path:process.env.BUILTIN_SHOT+"paired.png"});
  await page.setViewportSize({width:420,height:620});
  assert(await page.locator("main").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await page.setViewportSize({width:800,height:680});
  await button("扫码即远控").click();
  await page.getByRole("alertdialog").getByText(/a12345.*收件夹.*自动加入本机设备组.*P2P/).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(()=>window.desktopPairOwner),undefined);
  await button("扫码即远控").click();
  await button("生成一次性远控码").click();
  await page.getByText("扫码即远控 · 随时连接",{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.desktopPairOwner),"a12345-old");
  assert.equal(await page.getByText(/有效期内可多次配对/).count(),0);
  if(process.env.BUILTIN_SHOT) await page.screenshot({animations:"disabled",path:process.env.BUILTIN_SHOT+"once.png"});
  await page.evaluate(()=>{
    delete window.service.pair;
    window.service.devices[0].desktop=false;
    window.service.devices[1].desktop=true;
    window.quick.id="c67890-new";
    window.finishDesktopPair({groupLinked:true});
  });
  await page.locator(".cr-pane").getByText("ID c67890",{exact:true}).waitFor();
  await page.locator(".cr-pane .cr-trust").filter({ hasText: "随时连接" }).waitFor();
  assert.equal(await qr.count(),0);
  // Changing sort/filter never changes the target of a permission action.
  await page.getByRole("searchbox").fill("a12345");
  await page.locator(".cr-pane").getByText("ID c67890",{exact:true}).waitFor();
  await page.getByRole("searchbox").fill("");
  await button("收藏设备 · Android · c67890").click();
  assert.equal(await page.locator(".cr-contact").first().getByRole("button", {name:/管理 ·/}).getAttribute("aria-pressed"), "true");
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--theme-bg-solid");
    document.documentElement.dataset.keyboardSkin = "silver";
    window.service.devices[1].files = { library:true, upload:true, folders:[] };
    window.service.workbuddySupported = true;
    window.service.workbuddyReady = true;
  });
  await button("管理文件访问").waitFor();
  assert.equal(await page.locator("main").evaluate(el => getComputedStyle(el).backgroundColor), "rgb(237, 237, 237)");
  if (process.env.BUILTIN_SHOT) await page.screenshot({animations:"disabled",path:process.env.BUILTIN_SHOT+"silver.png"});
  await button("管理文件访问").click();
  await files.waitFor();
  const checkFileDialog = async scrolling => {
    const layout = await files.evaluate(el => {
      const options = el.querySelector(".cr-file-options");
      const footer = el.querySelector("footer");
      const bounds = el.getBoundingClientRect();
      return {
        visible: bounds.top >= 0 && bounds.bottom <= innerHeight && footer.getBoundingClientRect().bottom <= bounds.bottom,
        buttons: [...footer.querySelectorAll("button")].map(b => b.offsetHeight),
        scrolling: options.scrollHeight > options.clientHeight,
        overflow: options.scrollWidth > options.clientWidth || el.scrollWidth > el.clientWidth,
      };
    });
    assert.deepEqual(layout, {visible:true, buttons:[32,32,32], scrolling, overflow:false});
  };
  await checkFileDialog(false);
  if (process.env.BUILTIN_SHOT) await page.screenshot({animations:"disabled",path:process.env.BUILTIN_SHOT+"files.png"});
  await page.setViewportSize({width:620,height:560});
  await page.evaluate(() => { window.chosenFolders = Array.from({length:8}, (_,i) => "/workspace/" + "folder".repeat(15) + i); });
  await button("添加文件夹").click();
  await files.getByText("共享文件夹 · 8/8").waitFor();
  await checkFileDialog(true);
  await button("取消").click();
  await files.waitFor({state:"detached"});
  await page.setViewportSize({width:800,height:680});
  await button("服务设置").click();
  await button("停用并关闭").waitFor();
  if (process.env.BUILTIN_SHOT) await page.screenshot({animations:"disabled",path:process.env.BUILTIN_SHOT+"settings.png"});
  await page.evaluate(() => localStorage.setItem("devlauncher.locale","en"));
  await page.goto(host + "/index.html?view=codexremote&english-test");
  await button("My devices").waitFor();
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--theme-bg-solid");
    document.documentElement.dataset.keyboardSkin = "graphite";
    window.service.devices = [{id:"mobile1",name:"Android",createdAt:Date.now(),readOnly:false,projects:[]}];
    window.service.desktopDurations = true;
    window.service.filesSupported = true;
    window.quick = { canTrust:true, autoStart:false, trusted:false };
  });
  await button("Connect anytime").waitFor();
  for (const width of [800,620]) {
    await page.setViewportSize({width,height:560});
    assert(await page.locator("main,.cr-pane,.cr-rail").evaluateAll(nodes => nodes.every(n => n.scrollWidth <= n.clientWidth)));
    if (process.env.BUILTIN_SHOT) await page.screenshot({animations:"disabled",path:process.env.BUILTIN_SHOT+"en-"+width+".png"});
  }
  await page.evaluate(() => localStorage.removeItem("devlauncher.locale"));
  await page.setViewportSize({ width: 920, height: 540 });
  await page.goto(host + "/index.html?preview=ui-audit&state=settings");
  await button("Codex 远程访问").click();
  await qr.waitFor();
  await button("游客模式").click();
  await button("生成游客码").click();
  await page.getByText("GUEST1111111").waitFor();
  assert.equal(await page.getByText("TEST1234DEMO").count(), 0);
  await button("在独立窗口打开").click();
  assert(await page.evaluate(() => window.calls.includes("show_codexremote_window")));

  await page.addInitScript(() => {
    if (location.pathname !== "/codex-shared.html") return;
    const cwd = "/workspace/docs";
    const active = { id: "live", title: "核对移动端登录流程", projectCwd: cwd, cwd, updatedAt: Date.now(),
      control: "direct", status: "waiting", turnId: "turn" };
    const locked = { ...active, id: "locked", title: "检查时区", status: "active", control: "queue" };
    const workspace = {
      revision: 0, host: "Mac", mode: "local", identity: "local-desktop", readOnly: false,
      projects: [{ cwd, name: "文档工具" }, { cwd: "/workspace/api", name: "后端服务" }],
      threads: [locked, active], models: [], requests: [
        { id: "approval", threadId: active.id, title: "确认运行测试", detail: "npm test", kind: "approval" },
      ],
    };
    window.actions = [];
    window.__TAURI_INTERNALS__ = { async invoke(command, args) {
      if (command === "plugin:dialog|message") return window.decision || "Cancel";
      if (command !== "codex_shared_request") throw Error(command);
      const { path, body } = args;
      let data;
      if (path === "state") data = workspace;
      else if (path.startsWith("thread?id=")) {
        const thread = workspace.threads.find(t => path.endsWith(t.id));
        data = { thread, items: [{ id: "u", kind: "user", text: "帮我检查登录流程" },
          { id: "m", kind: "assistant", text: window.stream || "正在检查移动端登录流程。" }] };
      } else {
        window.actions.push(JSON.parse(JSON.stringify({ path, body })));
        if (path === "respond") { workspace.requests = []; active.status = "active"; }
        if (path === "interrupt") { active.status = "interrupted"; delete active.turnId; }
        if (path === "send" && body.cwd) workspace.threads.unshift({ ...active, id: "new",
          title: "桌面发起", turnId: "new-turn", status: "active" });
        workspace.revision++;
        data = { threadId: body.threadId || "new" };
      }
      return structuredClone({ status: 200, data });
    } };
    window.streamUpdate = () => { window.stream = "手机追加的指令已收到。"; workspace.revision++; };
  });
  await page.goto(host + "/codex-shared.html");
  await page.getByText("正在检查移动端登录流程。").waitFor();
  await page.getByText(/实时共享/).waitFor();
  await button("允许本次").click();
  await button("停止任务").click();
  assert.deepEqual(await page.evaluate(() => window.actions), []);
  await page.evaluate(() => { window.decision = "Ok"; });
  await button("允许本次").click();
  await button("允许本次").waitFor({ state: "detached" });
  await page.getByLabel("消息", { exact: true }).fill("请顺便检查平板布局");
  await page.evaluate(() => window.streamUpdate());
  await page.getByText("手机追加的指令已收到。").waitFor();
  await button("追加指令").click();
  await button("停止任务").click();
  await button("停止任务").waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.actions), [
    { path: "respond", body: { id: "approval", approve: true } },
    { path: "send", body: { threadId: "live", turnId: "turn", text: "请顺便检查平板布局" } },
    { path: "interrupt", body: { threadId: "live", turnId: "turn" } },
  ]);
  await page.getByText("检查时区", { exact: true }).click();
  await button("排队发送").waitFor();
  assert.equal(await button("停止任务").count(), 0);
  await button("新会话").click();
  await page.getByLabel("消息", { exact: true }).fill("桌面发起");
  await button("发送").click();
  await button("追加指令").waitFor();
  assert.equal(await page.evaluate(() => window.actions.at(-1).body.cwd), "/workspace/docs");
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
  console.log("Shared window passed: live updates, approval, cancel, steering, stop, queue and new chat.");
  console.log("Codex Remote built-in, isolated guest QR, FRP recovery, permissions, settings and close passed.");
} finally {
  await browser.close();
}
