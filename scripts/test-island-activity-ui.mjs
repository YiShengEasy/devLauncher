// Exercise the actual island bundle in a 640 x 116 viewport with in-memory Tauri IPC.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const dist = resolve(process.argv[2] ?? "app/dist");
const origin = "https://island.invalid";
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ locale:"zh-CN", viewport: { width: 640, height: 116 }, reducedMotion: "reduce", serviceWorkers: "block" });
  const errors = [];
  page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
  page.setDefaultTimeout(4500);
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const file = resolve(dist, "." + url.pathname);
    if (url.origin !== origin || !file.startsWith(dist + sep)) return route.abort();
    return route.fulfill({ path: file });
  });
  await page.addInitScript(() => {
    const windows = sessionStorage.getItem("testPlatform") === "Win32";
    Object.defineProperty(navigator, "platform", {value:windows ? "Win32" : "MacIntel"});
    if (windows) Object.defineProperty(window, "devicePixelRatio", {value:1.5});
    const callbacks = new Map();
    const events = new Map();
    let seq = 0;
    window.isTauri = true;
    window.projects = [
      { projectId: "device", name: "设备管理服务的超长项目名称", running: true, startedAt: Date.now() },
      { projectId: "cloud", name: "云平台", running: false, startedAt: Date.now(), failedRunId: "run-7" },
    ];
    window.queries = 0;
    window.stops = 0;
    window.previewCalls = [];
    window.demoTokens = ["工作账号", "个人账号", "开发平台", "文档站"];
    window.demoCommand = "echo island-example";
    window.recording = { phase: "recording", elapsedMs: 65000 };
    window.opens = [];
    window.sends = [];
    window.send = (event, payload) => callbacks.get(events.get(event))({ event, payload });
    window.subscribed = key => events.has(key);
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "island" }, currentWebview: { label: "island" } },
      transformCallback: callback => { callbacks.set(++seq, callback); return seq; },
      async invoke(cmd, args) {
        switch (cmd) {
          case "island_totp_tokens":
            window.previewCalls.push(cmd);
            return {revision:"sample",tokens:window.demoTokens.map((name,i)=>({id:String(i),name}))};
          case "island_totp_code":
            window.previewCalls.push(args);
            return {step:Math.floor(Date.now()/30000),...(!args.copy && {code:"123456"})};
          case "load_quickmemory_data":
            window.previewCalls.push(cmd);
            return {customItems:[{id:"demo",category:"linux",kind:"command",priority:true,
              title:"自定义示例",value:window.demoCommand}]};
          case "set_clipboard_text":
            window.previewCalls.push(args);
            return;
          case "toggle_totp_window":
          case "show_totp_window":
          case "show_quickmemory_window":
          case "toggle_codexremote_window":
            window.previewCalls.push(cmd);
            return;
          case "desktop_quick_control":
            return {running:true,devices:[{name:"Demo Phone",desktop:false,readOnly:true}]};
          case "operations_island_favorites": return Array.from({length:5},(_,i)=>({
            projectId:String(i),name:"示例项目"+(i+1),revision:1,icon:"box",color:"blue",environment:"local",state:"stopped",
          }));
          case "island_files": return window.testFiles ?? [];
          case "hub_action":
          case "copy_clipboard_entry":
          case "island_drag_clipboard_files":
            window.previewCalls.push([cmd,args]);
            return;
          case "get_clipboard_history":
          case "get_clipboard_favorites": return window.testClips ?? ["界面设计规范", "https://example.com", "npm run dev", "本周迭代计划"].map(
            (content, i) => ({ id:"19b0aa00000"+i+(cmd === "get_clipboard_history" && i % 2 ? "2" : "1"), kind:"text", content }));
          case "island_phone_candidate": return args.path === "/sample.pdf";
          case "codex_remote_control":
            if (args.request.action === "dropFile") { window.sends.push(args.request); return; }
            return {running:true,supported:true,devices:[{id:"mobile",name:"Phone",lastSeen:Date.now()}]};
          case "island_folder": return args.path === "/Project";
          case "hub_thumbnail": return "";
          case "hub_import":
            if (args.paths.length === 2) return {ids:[20,21],message:"已归档 2 个文件",undo:"test",errors:[]};
            if (args.paths.length === 3) return {ids:[20,21],message:"已归档 2 个文件",undo:"test",errors:["problem.txt · 不可读"]};
            if (args.mode === "archive") return {ids:[20],message:"已归档 1 个文件",undo:"test",errors:[]};
            return args.paths[0] === "/sample.pdf" && args.mode === "temporary"
            ? {ids:[19],errors:[]} : {ids:[],errors:["Unexpected import"]};
          case "load_config": return { theme: { iconSkin: "minimal" } };
          case "plugin:event|listen":
            events.set(args.event, args.handler);
            return args.handler;
          case "plugin:event|unlisten":
            if (events.get(args.event) === args.eventId) events.delete(args.event);
            callbacks.delete(args.eventId);
            return;
          case "watch_island_hover":
            window.cameraWidth = width => callbacks.get(args.onProximity.id)({index:window.cameraSeq++,message:[0,0.5,width]});
            window.cameraSeq = 0;
            let hoverSeq = 0;
            window.nativeHover = message => callbacks.get(args.onHover.id)({index:hoverSeq++,message});
            return;
          case "set_island_expanded":
            (window.resizes ??= []).push(args.expanded);
            return;
          case "screenrecord_status": return window.recording;
          case "screenrecord_stop":
            window.stops++;
            return window.recording = { phase: "stopping", elapsedMs: 66000 };
          case "operations_island_activity":
            window.queries++;
            return structuredClone(window.projects);
          case "operations_status": throw Error("unexpected health check");
          case "show_operations_window": window.opens.push(args); return;
        }
      },
    };
  });
  await page.goto(origin + "/index.html?entry=island");
  const keyboard = page.getByRole("button", { name: "打开虚拟键盘" });
  const running = page.getByRole("button", { name: /打开运行中的项目：设备管理/ });
  const failed = page.getByRole("button", { name: "查看最近失败详情：云平台" });
  const checkBounds = async () => {
    const bounds = await page.locator(".island-activity").boundingBox();
    const label = await page.locator(".launcher-island-keyboard span").boundingBox();
    assert.ok(bounds.x + bounds.width < label.x && bounds.height <= 24, "keyboard and activity overlap");
    assert.equal(await page.locator(".launcher-island-actions button").count(), 10);
    assert.equal(await page.getByRole("button", { name: "文件库" }).count(), 1);
  };
  await keyboard.waitFor();
  await keyboard.locator(".island-grip").waitFor();
  await page.getByRole("status", { name: "正在录屏" }).waitFor();
  const stop = page.getByRole("button", { name: "停止录屏并保存" });
  assert.equal(await stop.count(), 0);
  assert.equal(await page.evaluate(() => window.queries), 0);
  await page.evaluate(() => window.cameraWidth(220));
  const camera = page.locator(".launcher-island[data-notch=true][data-expanded=false]");
  await camera.waitFor({state:"attached"});
  await page.setViewportSize({width:246,height:38});
  const mark = camera.locator(".island-heartbeat img");
  await mark.waitFor();
  await page.waitForFunction(() => document.querySelector(".island-heartbeat img")?.naturalWidth > 0);
  assert.ok((await mark.boundingBox()).x >= 220);
  assert.equal(await mark.evaluate(el => el.getAnimations().length), 0);
  assert.equal(await camera.locator("svg").count(), 0);
  await page.emulateMedia({reducedMotion:"no-preference"});
  await page.evaluate(() => window.cameraWidth(220));
  await page.waitForFunction(() => document.querySelector(".island-heartbeat img")?.getAnimations().length);
  await page.setViewportSize({width:640,height:116});
  await page.evaluate(() => window.nativeHover("edge"));
  const transitioning = () => page.waitForFunction(() => document.querySelector(".launcher-island")
    .getAnimations().some(a => a.transitionProperty === "clip-path" && a.playState === "running"));
  await transitioning();
  await page.locator(".launcher-island[data-settled]").waitFor();
  await page.evaluate(() => { window.nativeHover("panel"); window.nativeHover("outside"); });
  await transitioning();
  await page.evaluate(() => window.nativeHover("panel"));
  await page.locator(".launcher-island[data-expanded=true]:not([data-retracted])").waitFor();
  await page.waitForTimeout(280);
  assert.deepEqual(await page.evaluate(() => window.resizes), [true]);
  await page.evaluate(() => window.nativeHover("outside"));
  await transitioning();
  await camera.waitFor({state:"attached"});
  assert.deepEqual(await page.evaluate(() => window.resizes), [true,false]);
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.reload();
  await keyboard.hover();
  await running.waitFor();
  await failed.waitFor();
  await checkBounds();
  await keyboard.locator('[data-glyph="keyboard"]').waitFor();
  const shortcuts = page.locator(".launcher-island-actions button");
  assert.deepEqual(await shortcuts.evaluateAll(nodes => nodes.map(node => node.dataset.kind)),
    ["search", "clipboard", "filehub", "screenshot", "screenrecord", "totp", "quickmemory", "operations", "recent", "saved"]);
  await page.evaluate(() => window.send("theme-config-changed", { iconSkin: "classic", keyboardSkin: "graphite" }));
  await keyboard.locator(".minimal-icon").waitFor({state:"detached"});
  const panelColor = () => page.locator(".launcher-island").evaluate(el => getComputedStyle(el).backgroundColor);
  assert.equal(await panelColor(), "rgb(48, 52, 62)");
  assert.equal(await page.locator(".launcher-island .minimal-icon").count(), 0);
  assert.equal(await page.locator(".launcher-island-actions .island-tile").count(), 10);
  await page.evaluate(() => window.send("theme-config-changed", { iconSkin: "minimal", keyboardSkin: "silver" }));
  await keyboard.locator('[data-glyph="keyboard"]').waitFor();
  assert.equal(await panelColor(), "rgb(250, 250, 250)");
  assert.equal(await shortcuts.count(), 10);
  await checkBounds();
  const geometry = () => shortcuts.evaluateAll(buttons => buttons.map(button => {
    const hit = button.getBoundingClientRect();
    const tile = button.querySelector(".island-tile").getBoundingClientRect();
    return { x: hit.x + hit.width / 2, y: hit.y + hit.height / 2, top: tile.top,
      center: tile.x + tile.width / 2, width: tile.width, caption: button.lastElementChild.getBoundingClientRect().top };
  }));
  const rest = await geometry();
  const moveTo = i => page.mouse.move(rest[i].x, rest[i].y);
  await moveTo(4);
  assert.deepEqual(await geometry(), rest, "reduced motion keeps icons stationary");
  // Let the opening clip settle before changing the system motion preference.
  await page.locator(".launcher-island[data-settled]").waitFor();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await moveTo(5);
  await page.waitForFunction(() => document.querySelector("[data-kind=totp] .island-tile")
    .getBoundingClientRect().width > 45);
  const wave = await geometry();
  assert.ok(wave[5].top < wave[4].top && wave[4].top < wave[3].top);
  assert.ok(wave[5].width > wave[6].width && wave[6].width > wave[7].width);
  assert.ok(wave[4].center < rest[4].center && wave[6].center > rest[6].center);
  const targets = rows => rows.map(({x,y,caption}) => [x,y,caption]);
  assert.deepEqual(targets(wave), targets(rest));
  await page.mouse.move((rest[5].x + rest[6].x) / 2, rest[5].y);
  const between = await geometry();
  assert.ok(Math.abs(between[5].width - between[6].width) < 0.5 && between[5].width > 40);
  await moveTo(6);
  await page.waitForFunction(() => document.querySelector("[data-kind=quickmemory] .island-tile")
    .getBoundingClientRect().width > 45);
  await page.mouse.move(320, 24);
  await page.waitForFunction(() => [...document.querySelectorAll(".island-tile")]
    .every(tile => getComputedStyle(tile).transform === "none"));
  assert.deepEqual(await geometry(), rest);
  await page.evaluate(({x,y}) => window.send("island-pointer", [x,y]), rest[9]);
  assert.ok((await geometry())[9].width > 45, "native hover must follow immediately");
  await page.setViewportSize({width:640,height:303});
  const take = page.locator(".ishelf-take").first();
  await take.waitFor();
  const card = await take.boundingBox();
  await page.evaluate(({x,y}) => window.send("island-pointer", [x+20,y+25]), card);
  await take.locator(".ishelf-action").waitFor();
  const selection = () => page.locator(".launcher-island-actions [aria-expanded=true]").evaluate(el => {
    const style = getComputedStyle(el.lastElementChild);
    return [style.backgroundColor, style.color, style.borderRadius, getComputedStyle(el, "::after").content];
  });
  const savedStyle = await selection();
  assert.notEqual(savedStyle[0], "rgba(0, 0, 0, 0)");
  assert.equal(savedStyle[3], "none");
  if (process.env.LAUNCHER_PREVIEWS_DIR) await page.screenshot({
    path:resolve(process.env.LAUNCHER_PREVIEWS_DIR,"island-saved.png"),animations:"disabled",
  });
  await page.evaluate(() => window.send("island-pointer", null));
  await take.locator(".ishelf-action").waitFor({state:"hidden"});
  await page.evaluate(({x,y}) => window.send("island-pointer", [x,y]), rest[8]);
  await page.locator('[data-kind=recent][aria-expanded=true]').waitFor();
  assert.deepEqual(await selection(), savedStyle);
  await take.waitFor();
  await page.evaluate(({x,y}) => window.send("island-pointer", [x+20,y+25]), card);
  await take.locator(".ishelf-action").waitFor();
  if (process.env.LAUNCHER_PREVIEWS_DIR) await page.screenshot({
    path:resolve(process.env.LAUNCHER_PREVIEWS_DIR,"island-recent.png"),animations:"disabled",
  });
  await page.evaluate(() => window.send("theme-config-changed", { iconSkin:"minimal", keyboardSkin:"graphite" }));
  await page.locator('html[data-keyboard-skin="graphite"]').waitFor();
  const graphite = await selection();
  assert.notEqual(graphite[0], savedStyle[0]);
  await page.evaluate(({x,y}) => window.send("island-pointer", [x,y]), rest[9]);
  await page.locator('[data-kind=saved][aria-expanded=true]').waitFor();
  assert.deepEqual(await selection(), graphite);
  await take.waitFor();
  await page.evaluate(({x,y}) => window.send("island-pointer", [x+20,y+25]), card);
  await take.locator(".ishelf-action").waitFor();
  if (process.env.LAUNCHER_PREVIEWS_DIR) await page.screenshot({
    path:resolve(process.env.LAUNCHER_PREVIEWS_DIR,"island-saved-dark.png"),animations:"disabled",
  });
  await page.evaluate(() => window.send("theme-config-changed", { iconSkin:"minimal", keyboardSkin:"silver" }));
  await page.evaluate(() => window.send("island-pointer", null));
  await page.getByRole("button", {name:"关闭卡片"}).click();
  const tile = kind => page.locator(`.launcher-island-actions [data-kind="${kind}"]`);
  const pin = page.getByRole("button", { name: "固定面板" });
  const tokens = page.locator(".icopy[data-preview=tokens]");
  const commands = page.locator(".icopy[data-preview=commands]");
  const peek = tokens.getByRole("button", {name:/显示验证码 · 工作账号/});
  const calls = () => page.evaluate(() => window.previewCalls);
  const checkCards = async shelf => {
    const box = await shelf.locator("article").nth(2).boundingBox();
    assert.ok(box && box.y + box.height <= 303 && box.x + box.width <= 640);
    assert.ok(await shelf.locator("article").count() > 3);
  };
  await page.evaluate(() => { window.previewCalls = []; });
  await tile("totp").hover();
  await peek.waitFor();
  await checkCards(tokens);
  assert.deepEqual(await calls(),["island_totp_tokens"]);
  assert.equal(await pin.count(),0);
  assert.ok(!(await tokens.innerHTML()).includes("123 456"));
  if (process.env.LAUNCHER_PREVIEWS_DIR) await page.screenshot({
    path:resolve(process.env.LAUNCHER_PREVIEWS_DIR,"island-tokens.png"),animations:"disabled",
  });
  await page.clock.setFixedTime(new Date(1700000039000));
  await peek.click();
  await tokens.getByText("123 456").waitFor();
  await peek.waitFor();
  assert.ok(!(await tokens.innerHTML()).includes("123 456"), "reveals expire at the next step");
  await peek.click();
  await tokens.getByText("123 456").waitFor();
  await tokens.getByRole("button",{name:"复制验证码 · 工作账号"}).click();
  await tokens.getByText("已复制").waitFor();
  assert.ok(!(await tokens.innerHTML()).includes("123 456"));
  assert.deepEqual((await calls()).slice(1),[
    {id:"0",revision:"sample",copy:false},{id:"0",revision:"sample",copy:false},{id:"0",revision:"sample",copy:true},
  ]);
  await tokens.getByRole("button",{name:"下一页"}).click();
  await page.waitForFunction(() => {
    const el = document.querySelector(".icopy-list");
    return el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
  });
  // Check real pixel positions. Off-screen items remain mounted as we scroll.
  const checkGlide = async selector => {
    const list = page.locator(selector);
    await list.hover();
    const move = async (delta, expected) => {
      await page.mouse.wheel(delta, 0);
      await page.waitForFunction(([selector, expected]) =>
        Math.abs(document.querySelector(selector).scrollLeft - expected) <= 1, [selector, expected]);
    };
    if (await list.evaluate(el => el.scrollLeft > 1)) await move(-850,0);
    await move(14,14);
    await move(42,56);
    await page.waitForTimeout(220);
    assert.ok(Math.abs(await list.evaluate(el => el.scrollLeft) - 56) <= 1, "no forced snap");
    await move(-28,28);
    await move(-100,0);
  };
  await checkGlide(".icopy-list");
  await page.clock.setFixedTime(new Date(1700000041000));
  await peek.click();
  await tokens.getByText("123 456").waitFor();
  await checkGlide(".icopy-list");
  await peek.waitFor();
  await page.evaluate(()=>{window.demoTokens=["已更新"];window.send("island-totp-changed");});
  await tokens.getByText("已更新").waitFor();
  // Subsequent reentries use DOM hover rather than the macOS pointer channel.
  // Keep the collapsed target stationary while moving back from the shelf.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await tokens.getByRole("button",{name:"管理令牌"}).click();
  await page.waitForFunction(()=>window.previewCalls.at(-1)==="show_totp_window");
  await keyboard.locator(".island-grip").waitFor();
  await page.mouse.move(5, 5);
  await keyboard.hover();
  await running.waitFor();
  await page.waitForFunction(()=>window.subscribed("island-pointer"));
  await page.evaluate(({x,y}) => window.send("island-pointer", [x,y]), rest[6]);
  await commands.getByText("自定义示例").waitFor();
  await checkCards(commands);
  assert.ok(!(await commands.innerHTML()).includes("echo island-example"));
  await commands.getByText("自定义示例").click();
  await commands.getByText("已复制").waitFor();
  assert.deepEqual((await calls()).at(-1),{text:"echo island-example",suppressHistory:true});
  await page.evaluate(() => window.send("theme-config-changed", { iconSkin:"minimal", keyboardSkin:"graphite" }));
  await page.locator('html[data-keyboard-skin="graphite"]').waitFor();
  if (process.env.LAUNCHER_PREVIEWS_DIR) await page.screenshot({
    path:resolve(process.env.LAUNCHER_PREVIEWS_DIR,"island-commands.png"),animations:"disabled",
  });
  await pin.click();
  await checkGlide(".icopy-list");
  await tile("totp").hover();
  await page.waitForTimeout(200);
  assert.equal(await commands.count(),1);
  await pin.click();
  await tile("quickmemory").click();
  await page.waitForFunction(()=>window.previewCalls.at(-1)==="show_quickmemory_window");
  await keyboard.locator(".island-grip").waitFor();
  await keyboard.hover();
  await tile("totp").click();
  await page.waitForFunction(()=>window.previewCalls.at(-1)==="toggle_totp_window");
  await keyboard.locator(".island-grip").waitFor();
  const configureRemote = enabled => page.evaluate(enabled => {
    const key="devlauncher.island.preferences.v1";
    if (enabled==null) localStorage.removeItem(key);
    else localStorage.setItem(key,JSON.stringify({remote:enabled,items:["codexremote","totp"].map(kind=>({kind,id:kind}))}));
    window.dispatchEvent(new Event(key));
  },enabled);
  await configureRemote(true);
  await keyboard.hover();
  await tile("codexremote").hover();
  await page.locator(".island-devices").getByText("Demo Phone").waitFor();
  await tile("totp").hover();
  await tokens.getByText("已更新").waitFor();
  await tile("codexremote").hover();
  await page.locator(".island-devices").waitFor();
  await configureRemote(false);
  await page.locator(".island-devices").waitFor({state:"detached"});
  assert.equal(await tile("codexremote").getAttribute("aria-expanded"),null);
  await tile("codexremote").click();
  await page.waitForFunction(()=>window.previewCalls.at(-1)==="toggle_codexremote_window");
  await keyboard.locator(".island-grip").waitFor();
  await configureRemote(null);
  await page.evaluate(() => window.send("theme-config-changed", { iconSkin:"minimal", keyboardSkin:"silver" }));
  await keyboard.hover();
  await running.waitFor();
  await tile("operations").hover();
  const projects = page.locator(".island-favorites");
  await projects.getByText("示例项目1").waitFor();
  await checkGlide(".ip-list");
  await page.evaluate(() => {
    window.testFiles = Array.from({length:10}, (_,i) => ({
      id:i+1,name:"示例"+(i+1)+".pdf",kind:"文档",created:1,used:0,added:0,modified:1,
    }));
    window.testClips = [{id:"19c000000001",kind:"files",paths:["/demo/a.pdf","/demo/b.png"]}];
    window.previewCalls = [];
  });
  await page.setViewportSize({width:640,height:334});
  await tile("filehub").hover();
  const strip = page.locator(".ishelf-strip");
  const file = strip.locator(".ishelf-take").first();
  await strip.getByText("示例1.pdf").waitFor();
  await page.locator('.ishelf-bar button[aria-label="下一页"]:enabled').waitFor();
  await checkGlide(".ishelf-strip");
  const dragCard = async item => {
    await item.hover();
    const rect = await item.boundingBox();
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    await page.mouse.down();
    await page.mouse.move(x+3,y);
    await page.mouse.move(x+16,y+12,{steps:4});
    await page.mouse.move(x+80,y+18);
    await page.mouse.up();
  };
  await dragCard(file);
  assert.deepEqual(await calls(),[["hub_action",{ids:[1],action:"drag"}]]);
  await page.evaluate(() => {
    window.send("island-drag-out",true);
    const event={paths:["/demo/a.pdf"],position:{x:50,y:55}};
    window.send("tauri://drag-enter", event);
    window.send("tauri://drag-drop", event);
    window.send("island-drag-out",false);
  });
  await file.click();
  assert.deepEqual((await calls()).at(-1),["hub_action",{ids:[1],action:"preview"}]);
  await page.setViewportSize({width:640,height:303});
  for (const kind of ["clipboard","recent","saved"]) {
    await tile(kind).hover();
    await page.locator(`[data-kind="${kind}"][aria-expanded=true]`).waitFor();
    const entry=strip.locator('.ishelf-card[data-kind="files"] .ishelf-take');
    await entry.waitFor();
    await page.evaluate(()=>{window.previewCalls=[];});
    await dragCard(entry);
    assert.deepEqual(await calls(),[["island_drag_clipboard_files",{id:"19c000000001"}]]);
    await entry.click();
    assert.deepEqual((await calls()).at(-1),["copy_clipboard_entry",{id:"19c000000001"}]);
  }
  await page.getByRole("button",{name:"关闭卡片"}).click();
  await page.evaluate(()=>{
    const key="devlauncher.island.preferences.v1";
    const items=["search","clipboard","filehub","screenshot","screenrecord","totp","quickmemory","operations","calculator"];
    localStorage.setItem(key,JSON.stringify({items:items.map(kind=>({kind,id:kind}))}));
    window.dispatchEvent(new Event(key));
  });
  const dock = page.locator(".launcher-island-actions");
  await dock.locator(".island-page").first().waitFor();
  const fixed = await tile("saved").boundingBox();
  await checkGlide(".island-dock-strip");
  assert.deepEqual(await tile("saved").boundingBox(), fixed);
  await configureRemote(null);
  await page.setViewportSize({width:640,height:116});
  await page.emulateMedia({ reducedMotion: "reduce" });
  await stop.waitFor();
  assert.match(await stop.innerText(), /^01:\d\d$/);
  const hub = await page.getByRole("button", { name: "文件库" }).boundingBox();
  const stopBounds = await stop.boundingBox();
  const label = await page.locator(".launcher-island-keyboard span").boundingBox();
  assert.ok(stopBounds.x + stopBounds.width <= label.x && stopBounds.y + stopBounds.height <= hub.y);
  if (process.env.LAUNCHER_PREVIEWS_DIR) await page.screenshot({
    path: resolve(process.env.LAUNCHER_PREVIEWS_DIR, "island-activity.png"), animations: "disabled",
  });
  await page.evaluate(() => window.send("tauri://drag-enter", { paths: ["sample.png"], position: { x: 35, y: 55 } }));
  await page.getByText("松开以智能归档").waitFor();
  assert.equal(await stop.count(), 0);
  await page.waitForFunction(() => !window.subscribed("project-run-summary"));
  assert.equal(await page.locator(".island-activity").count(), 0);
  await page.evaluate(() => window.send("tauri://drag-leave"));
  await stop.click();
  await page.getByText("保存中").waitFor();
  assert.equal(await page.evaluate(() => window.stops), 1);
  await page.evaluate(() => {
    window.recording = { phase: "saved", elapsedMs: 66000 };
    window.send("screenrecord-status", window.recording);
  });
  await page.getByText("保存中").waitFor({ state: "detached" });
  await failed.click();
  await page.waitForFunction(() => window.opens.length === 1 && !window.subscribed("project-run-summary"));
  await keyboard.hover();
  await running.waitFor();
  await page.evaluate(() => {
    window.projects.pop();
    window.send("project-run-summary", {});
  });
  await failed.waitFor({ state: "detached" });
  await checkBounds();
  await running.click();
  await page.waitForFunction(() => window.opens.length === 2 && !window.subscribed("project-run-summary"));
  assert.deepEqual(await page.evaluate(() => window.opens), [{ projectId: "cloud", runId: "run-7" }, { projectId: "device" }]);
  await page.evaluate(() => {
    window.projects.push({ name: "编译与检查", running: true, startedAt: Date.now(),
      progress: { runId: "job-4", step: 2, total: 4, waiting: false, startedAt: Date.now() } });
  });
  await keyboard.hover();
  const workflow = page.getByRole("button", { name: /编译与检查 · 执行 2\/4/ });
  await workflow.waitFor();
  await checkBounds();
  await page.evaluate(() => {
    window.projects[1].progress.waiting = true;
    window.send("project-run-summary", {});
  });
  await page.getByRole("button", { name: /编译与检查 · 等待 2\/4/ }).click();
  await page.waitForFunction(() => window.opens.length === 3);
  assert.deepEqual(await page.evaluate(() => window.opens[2]), { section: "tasks", runId: "job-4" });
  await page.setViewportSize({width:640,height:168});
  await page.evaluate(() => window.send("tauri://drag-enter",{paths:["/sample.pdf"],position:{x:40,y:70}}));
  const phone=page.locator('[data-island-phone="mobile"]');
  await phone.waitFor();
  const position=await phone.evaluate(el=>{
    const r=el.getBoundingClientRect();
    return {x:r.left+r.width/2,y:r.top+r.height/2};
  });
  assert.ok(position.y>=116 && position.y<168);
  await page.evaluate(position=>window.send("tauri://drag-over",{position}),position);
  await page.locator('[data-island-phone="mobile"][data-selected="true"]').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.sends),[]);
  if (process.env.LAUNCHER_PREVIEWS_DIR) await page.screenshot({
    path:resolve(process.env.LAUNCHER_PREVIEWS_DIR, "island-phone.png"),animations:"disabled",
  });
  await page.evaluate(position=>window.send("tauri://drag-drop",{paths:["/sample.pdf"],position}),position);
  await page.waitForFunction(()=>window.sends.length===1);
  assert.deepEqual(await page.evaluate(()=>window.sends),[{action:"dropFile",fileId:19,id:"mobile"}]);
  await page.setViewportSize({width:640,height:116});
  for (const name of ["海岸日落.png","季度报告.pdf","活动现场.mov","Project","非常长的文件名".repeat(12)+".zip"]) {
    const event = {paths:["/"+name],position:{x:40,y:70}};
    await page.evaluate(event=>window.send("tauri://drag-enter",event),event);
    await page.getByText(name,{exact:true}).waitFor();
    if (name === "Project") await page.getByText("松开后选择文件夹操作").waitFor();
    if (process.env.LAUNCHER_PREVIEWS_DIR && name.endsWith(".png")) await page.screenshot({
      path:resolve(process.env.LAUNCHER_PREVIEWS_DIR,"island-drop.png"),animations:"disabled",
    });
    await page.evaluate(event=>window.send("tauri://drag-drop",event),event);
    await page.locator(".island-result-title strong").filter({hasText:name}).waitFor();
    const actions = page.locator(".island-result-actions");
    assert.ok(await actions.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= innerHeight), name);
    if (process.env.LAUNCHER_PREVIEWS_DIR && name.endsWith(".png")) await page.screenshot({
      path:resolve(process.env.LAUNCHER_PREVIEWS_DIR,"island-result.png"),animations:"disabled",
    });
  }
  for (const paths of [["/A.pdf","/B.mov"],["/A.pdf","/B.mov","/problem.txt"]]) {
    await page.evaluate(paths=>window.send("tauri://drag-drop",{paths,position:{x:40,y:70}}),paths);
    const result = page.locator(".island-result");
    await result.getByText(paths.length === 2 ? /A.pdf.*B.mov/ : /problem.txt · 不可读/).waitFor();
    await result.getByText("已归档 2 个文件").waitFor();
    await result.getByText("撤销").waitFor();
    await result.getByText(/智能归档/).waitFor();
  }
  // WebView2 reports physical drag positions, while the dock uses CSS pixels.
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.setItem("testPlatform","Win32");
  });
  await page.setViewportSize({width:112,height:28});
  await page.emulateMedia({reducedMotion:"no-preference"});
  await page.reload();
  const capsule = page.locator(".launcher-island[data-windows=true][data-expanded=false]");
  await capsule.waitFor();
  await page.waitForFunction(() => !!window.cameraWidth);
  await page.evaluate(() => window.cameraWidth(0));
  await capsule.locator(".island-heartbeat[data-live=true] img").waitFor();
  assert.equal(await keyboard.getAttribute("aria-keyshortcuts"), "Control+Alt+J");
  await page.setViewportSize({width:640,height:116});
  await page.evaluate(() => window.nativeHover("edge"));
  await transitioning();
  await page.locator(".launcher-island[data-settled]").waitFor();
  await page.evaluate(() => window.nativeHover("panel"));
  await tile("calculator").waitFor();
  assert.equal(await tile("screenrecord").count(), 0);
  await page.setViewportSize({width:640,height:303});
  await tile("totp").hover();
  await peek.waitFor();
  await tile("quickmemory").hover();
  await commands.waitFor();
  await page.evaluate(() => {
    window.testFiles = [{id:1,name:"报告.pdf",kind:"文档",created:1,used:0,added:0,modified:1}];
    window.previewCalls = [];
  });
  await page.setViewportSize({width:640,height:334});
  await tile("filehub").hover();
  await file.click();
  assert.deepEqual((await calls()).at(-1),["hub_action",{ids:[1],action:"copy"}]);
  await page.evaluate(() => window.nativeHover("outside"));
  await transitioning();
  await capsule.waitFor();
  await page.setViewportSize({width:640,height:116});
  await page.evaluate(() => window.send("tauri://drag-enter",{
    paths:["C:\\Docs\\报告.pdf"],position:{x:360,y:105}
  }));
  await page.getByText("松开以收藏原件").waitFor();
  await page.getByText("报告.pdf",{exact:true}).waitFor();
  await page.evaluate(() => window.send("tauri://drag-over",{position:{x:60,y:105}}));
  await page.getByText("松开以智能归档").waitFor();
  await page.evaluate(() => window.send("tauri://drag-drop",{
    paths:["C:\\Docs\\报告.pdf"],position:{x:60,y:105}
  }));
  await page.getByRole("button",{name:"复制文件",exact:true}).waitFor();
  assert.equal(await page.locator(".island-result-actions button").count(), 1);
  assert.deepEqual(errors, []);
  console.log("PASS macOS and Windows island motion, previews, scrolling, clipboard, file actions and navigation");
} finally {
  await browser.close();
}
