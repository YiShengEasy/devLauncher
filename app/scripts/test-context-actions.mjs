// Smoke-test the built desktop routes without touching clipboard, projects or paired devices.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const root = fileURLToPath(new URL("../dist/", import.meta.url));
const host = "https://launcher.invalid";
try {
  for (const locale of ["zh", "en"]) {
    const page = await browser.newPage({ viewport: { width: 760, height: 490 } });
    const errors = [];
    page.setDefaultTimeout(4500);
    const snapshot = async name => {
      if (process.env.LAUNCHER_PREVIEWS_DIR)
        await page.screenshot({path:resolve(process.env.LAUNCHER_PREVIEWS_DIR,locale+"-"+name+".png"),animations:"disabled"});
    };
    page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      const path = resolve(root, "." + url.pathname);
      if (url.origin !== host || !path.startsWith(resolve(root) + sep)) return route.abort();
      return route.fulfill({ path });
    });
    await page.addInitScript(lang => {
      Object.defineProperty(navigator, "platform", {value:"MacIntel"});
      localStorage.setItem("devlauncher.locale", lang);
      const label = location.search.includes("clipboard") ? "clipboard" : "search";
      const project = {id:"api", name:"Atlas", group:"", ports:[], color:"", favorite:false, workflowId:"wf",
        launchPlans:[{ id:"test",name:"Staging",target:{ type:"local", profile:"p", plan:"test",catalog:"config",digest:"v1" }}]};
      const content = '{"a":[{"id":9007199254740993}]}';
      let delivery;
      const state = {projectId:"api",ports:[],activeSessions:0,nextPlanId:"original"};
      window.calls = [];
      window.__TAURI_INTERNALS__ = {
        metadata:{currentWindow:{label},currentWebview:{label}},
        transformCallback(){return 1;},
        async invoke(cmd, args){
          window.calls.push([cmd,args]);
          switch(cmd) {
            case "operations_load": return {projects:[project]};
            case "operations_search_project": return [project,state,42];
            case "operations_search_launch":
              state.latestAttempt={id:"attempt",status:"failed",recipeRevision:"v1",trigger:"manual",
                operationsLaunch:{projectId:"api",planId:args.planId,name:"Staging"},
                steps:[{status:"failed",failure:{code:"SERVICE_CONFLICT",port:8080}}]};
              return;
            case "operations_ports": return [{port:8080,pid:321,process:"demo"}];
            case "operations_reverify":
              state.run={...state.latestAttempt,status:"succeeded"};
              state.latestAttempt=null;state.activeRunId="active";state.activeSessions=1;return;
            case "operations_stop":
              state.activeRunId=null;state.activeSessions=0;state.run=null;return;
            case "load_config": return {pages:[],theme:{keyboardSkin:lang==="zh"?"silver":"graphite"}};
            case "list_installed_plugins": case "get_clipboard_favorites": return [];
            case "hub_search": return [{id:5,name:"lake.png",created:123,used:123}];
            case "search_clipboard_entries": return [{id:"row",kind:"文本",title:"Example",favorite:false}];
            case "clipboard_action_text": return args.previous ? "{}" : content;
            case "get_clipboard_history": return [{kind:"text",id:"row",content},{kind:"text",id:"before",content:'{"a":[{"id":102}]}'},
              {kind:"text",id:"link",content:"https://example.com/atlas"},{kind:"text",id:"third",content:'{"a":[{"id":94}]}'}];
            case "codex_remote_control":
              if(args.request.action==="dropFile") delivery={fileId:5,status:"waiting",ref:"single",expires:Date.now()+600000};
              if(args.request.action==="cancelDrop") delivery.status="revoked";
              return {running:true,supported:true,receipts:true,devices:[{id:"demo",name:"Mobile",lastSeen:Date.now(),delivery}]};
            case "plugin:event|listen": return 1;
          }
        }
      };
    }, locale);
    const go = async query => {
      await page.goto(host + "/index.html?" + query);
      await page.evaluate(lang => {document.documentElement.dataset.keyboardSkin = lang === "zh" ? "silver" : "graphite";}, locale);
    };
    const button = (zh,en) => page.getByRole("button",{name:locale === "en" ? en : zh,exact:true});
    const press = k => page.keyboard.press(k);
    const read = cmd => page.evaluate(name=> window.calls.filter(([id])=>id===name).map(([,args])=>args),cmd);
    await go("entry=search");
    await page.locator(".launcher-result").filter({hasText:"Atlas"}).waitFor();
    await page.locator("header input").focus();
    await press("Control+k");
    await page.locator("dialog .project-quick .dl-select").waitFor();
    await press("Escape");
    await page.locator("dialog").waitFor({state:"detached"});
    for (const width of [760,860,960]) {
      await page.setViewportSize({width,height:490});
      assert.ok(await page.locator(".launcher-search-bar").evaluate(el=>el.scrollWidth<=el.clientWidth),locale+" width "+width);
    }
    await page.setViewportSize({width:760,height:490});
    await snapshot("project");
    await page.locator(".project-quick .dl-select").click();
    await page.getByRole("option",{name:/Staging/}).click();
    assert.equal((await read("operations_search_launch")).length,0);
    await button("启动","Start").click();
    assert.deepEqual(await read("operations_search_launch"),[{projectId:"api",planId:"test",expectedRevision:42}]);
    await button("查看占用进程","Inspect listener").click();
    await page.getByText(/PID 321/).waitFor();
    await snapshot("failure");
    await button("按原方案复验","Reverify plan").click();
    await button("停止","Stop").click();
    assert.equal((await read("operations_stop")).length,0);
    await button("确认停止","Confirm stop").click();
    assert.deepEqual(await read("operations_stop"),[{projectId:"api",expectedRevision:42,expectedRunId:"active"}]);
    await page.locator("header input").focus();
    await press("Alt+4");
    await page.locator('[data-result-id="clipboard:row"]').click({button:"right"});
    assert.deepEqual(await read("clipboard_action_text"), [{id:"row"}]);
    await button("与上一条比较","Compare previous").click();
    await page.locator(".smart-detail pre").filter({hasText:/ · a/}).waitFor();
    await button("提取字段","Extract field").click();
    await page.locator(".smart-detail input").fill("a[0].id");
    await press("Enter");
    await button("复制结果","Copy result").click();
    assert.equal((await read("set_clipboard_text")).at(-1).text,"9007199254740993");
    assert.equal((await read("copy_clipboard_entry")).length,0);
    await button("收藏","Favorite").click();
    assert.equal((await read("add_favorite"))[0].fromHistory,true);
    await page.waitForFunction(()=>document.activeElement.tagName==="INPUT");
    await press("Alt+1");
    await page.locator(".result-shortcuts").waitFor();
    await snapshot("files");
    await button("复制图片文字","Copy image text").click();
    assert.deepEqual(await read("copy_image_text"),[{fileId:5}]);
    await page.locator(".result-phone").click();
    await page.getByText(/Mobile · demo/).waitFor();
    assert.deepEqual((await read("codex_remote_control")).map(x=>x.request.action), ["dropTargets"]);
    await button("发送","Send").click();
    await button("撤回","Withdraw").click();
    await page.getByText(locale==="zh"?"已撤回":"Withdrawn",{exact:true}).waitFor();
    assert.equal((await read("codex_remote_control")).find(r=>r.request.action==="cancelDrop").request.reference,"single");
    await press("Escape");
    await page.locator("dialog").waitFor({state:"detached"});
    await page.locator('[data-result-id="file:5"]').click({button:"right"});
    await page.locator("dialog .context-buttons").waitFor();
    await snapshot("menu");
    await page.locator("dialog").getByRole("button",{name:locale==="zh"?"发送到手机":"Send to phone",exact:true}).click();
    await page.locator("dialog .phone-target").waitFor();
    assert.equal(await page.locator("dialog[open]").count(),1);
    await snapshot("phone");
    await press("Escape");
    await page.locator("dialog .context-buttons").waitFor();
    assert.ok(await page.locator("dialog").evaluate(d=>d.scrollWidth<=d.clientWidth));
    await page.setViewportSize({width:1280,height:620});
    await go("view=clipboard");
    const cards = page.locator("[data-clipboard-card]");
    const first = cards.first();
    const action = (zh,en) => first.getByRole("button",{name:locale==="zh"?zh:en,exact:true});
    await first.locator(".clipboard-tools").waitFor();
    await snapshot("cards");
    const hasOverflow = await first.locator(".clipboard-tools").evaluate(el=>el.scrollWidth>el.clientWidth+1);
    assert.equal(hasOverflow,false);
    await cards.nth(2).hover();
    await cards.nth(1).hover();
    await button("生成二维码","QR code").click();
    await page.locator(".clipboard-tool-detail svg").waitFor();
    await press("Escape");
    await action("提取字段","Extract field").click();
    await page.locator(".smart-detail input").fill("a[0].id");
    await press("Enter");
    await page.locator(".smart-detail pre").filter({hasText:"9007199254740993"}).waitFor();
    await press("Escape");
    await action("对比 JSON","Compare JSON").click();
    const values=page.locator(".json-change pre");
    await values.first().waitFor();
    assert.deepEqual(await values.allTextContents(),["102","9007199254740993"]);
    await button("交换两侧","Swap sides").click();
    assert.deepEqual(await values.allTextContents(),["9007199254740993","102"]);
    await page.locator(".json-comparison .dl-select").last().click();
    await page.getByRole("option",{name:/94/}).click();
    assert.deepEqual(await values.allTextContents(),["9007199254740993","94"]);
    await snapshot("compare");
    await press("Escape");
    await action("格式化并复制","Format & copy").click();
    assert.match((await read("set_clipboard_text")).at(-1).text,/9007199254740993/);
    assert.deepEqual(errors,[]);
    await page.close();
    console.log(locale, "context actions passed");
  }
} finally { await browser.close(); }
