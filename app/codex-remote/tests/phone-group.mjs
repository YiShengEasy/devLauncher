// Browser requests are intercepted locally. Never contact a live computer.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const root = resolve(process.env.CODEX_REMOTE_TEST_DIST || fileURLToPath(new URL("../dist", import.meta.url)));
const origin = "https://remote.example.org";
const browser = await chromium.launch({
  headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});
try {
  const context = await browser.newContext({ locale: "zh-CN",
    viewport: { width: 340, height: 680 }, isMobile: true, hasTouch: true, serviceWorkers: "block",
  });
  const page = await context.newPage();
  await page.addInitScript(origin => { window.devLauncherServer = {origin, publicIP:"203.0.113.7", turnHost:"turn.example.org"}; }, origin);
  page.setDefaultTimeout(6000);
  const errors = [], target = "A".repeat(22), id = "B".repeat(22), requestId = "C".repeat(22);
  const row = { id:requestId, target, source:id, purpose:"desktop", approved:false };
  let state, submitted, launched;
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", dialog => dialog.accept());
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    assert.equal(url.origin,origin);
    if (url.pathname === "/desktop/") return route.fulfill({contentType:"text/html",body:"<p>viewer</p>"});
    if (!url.pathname.startsWith("/api/")) {
      const path = resolve(root, url.pathname === "/" ? "index.html" : "." + url.pathname);
      assert(path.startsWith(root+sep));
      return route.fulfill({ path });
    }
    if (url.pathname !== "/api/group") return route.fulfill({status:401,json:{error:"Unpaired"}});
    const body = request.postDataJSON();
    assert.equal(request.method(),"POST");
    switch (body.operation) {
      case "status": return state ? route.fulfill({json:state}) : route.fulfill({status:401});
      case "join":
        submitted = body;
        state = {id,pending:true,temporary:true};
        return route.fulfill({status:201,json:state});
      case "leave":
        state = undefined;
        return route.fulfill({status:204});
      case "request":
        assert.equal(body.id,target);
        state.outgoing = [row];
        return route.fulfill({status:201,json:row});
      case "handoff":
        assert.equal(body.id,requestId);
        launched = true;
        return route.fulfill({status:201,json:{id:requestId,code:"D".repeat(43)}});
      default: throw Error("Unexpected operation");
    }
  });
  await page.goto(origin+"/");
  await page.getByText("使用长期加入码加入设备组").click();
  await page.getByLabel("长期加入码").fill("ABCD-EFGH-JKLM");
  await page.getByLabel("入组密码").fill("test-password");
  await page.getByText("申请加入",{exact:true}).click();
  await page.getByText("等待批准入组").waitFor();
  assert(submitted.temporary);
  assert.equal(await page.getByText("远程控制").count(),0);
  assert(!(await page.evaluate(() => JSON.stringify([sessionStorage,localStorage,location.href]))).includes("test-password"));
  state = {id, devices:[{id:target,name:"测试电脑"}],targets:[target],officeTargets:[target]};
  await page.getByRole("button",{name:"刷新"}).click();
  await page.getByText("测试电脑").waitFor();
  await page.getByText("Codex",{exact:true}).waitFor();
  assert(await page.evaluate(()=>document.body.scrollWidth<=window.innerWidth));
  await page.getByText("远程控制",{exact:true}).click();
  await page.getByText(/等待目标电脑确认/).waitFor();
  assert.equal(await page.getByRole("status").getByText(requestId.slice(-6)).count(),1);
  assert(!launched);
  row.approved = true;
  await page.getByRole("button",{name:"刷新"}).click();
  await page.getByText("viewer").waitFor();
  assert(launched);
  assert(page.url().endsWith("#route="+requestId+"."+"D".repeat(43)+"."+target+".desktop"));
  await page.goto(origin+"/?group=1");
  await page.getByText("退出设备组").click();
  await page.getByText("申请加入",{exact:true}).waitFor();
  assert.equal(state,undefined);
  assert.deepEqual(errors,[]);
  console.log("Independent phone group passed: pending, gated handoff, leave and membership isolation");
} finally { await browser.close(); }
