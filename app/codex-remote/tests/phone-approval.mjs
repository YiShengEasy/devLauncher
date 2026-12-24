// Isolated group-owner approval UI. This never contacts a device or server.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
const {chromium} = createRequire(import.meta.url)("playwright");
const root=resolve(process.env.CODEX_REMOTE_TEST_DIST || fileURLToPath(new URL("../dist",import.meta.url)));
const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});
const origin="https://phone-approval.invalid";
const state={identity:"personal",host:"Home Mac",mode:"local",readOnly:false,models:[],requests:[],threads:[],projects:[]};
const request={id:"D".repeat(22),source:"S".repeat(22),target:"T".repeat(22),purpose:"pair"};
const directory={enabled:true,online:true,id:"P".repeat(22),hostId:request.target,
  devices:[{id:request.target,name:"Home Mac",owner:true,online:true}],
  desktopRequests:[{...request,name:"Travel PC",expiresAt:Date.now()+60000}]};
const actions=[];
const errors=[];
try{
  const page=await browser.newPage({locale:"zh-CN",viewport:{width:360,height:760},hasTouch:true,isMobile:true,serviceWorkers:"block"});
  page.setDefaultTimeout(5000);
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
    const req=route.request();
    const url=new URL(req.url());
    if(url.origin!==origin)return route.abort();
    if(!url.pathname.startsWith("/api/")){
      const path=resolve(root,url.pathname==="/"? "index.html":"."+url.pathname);
      if(!path.startsWith(root+sep))return route.abort();
      return route.fulfill({path});
    }
    if(url.pathname==="/api/state")return route.fulfill({json:state});
    if(url.pathname==="/api/connect"){
      assert.equal(req.headers()["x-codex-identity"],"personal");
      if(req.method()==="POST"){
        actions.push(req.postDataJSON());
        if(actions.length===1)directory.desktopRequests[0].code="ABCD2345EFGH";
        else directory.desktopRequests=[];
      }
      return route.fulfill({json:directory});
    }
    return route.fulfill({status:204});
  });
  await page.goto(origin);
  await page.locator('[data-section=settings]').click();
  const button=name=>page.getByRole("button",{name,exact:true});
  const review=button("允许 15 分钟");
  await review.waitFor();
  assert.equal(await button("批准入组").count(),0);
  page.once("dialog",dialog=>dialog.dismiss());
  await review.click();
  assert.equal(actions.length,0);
  page.once("dialog",dialog=>{
    assert(dialog.message().includes(request.id.slice(-6)) && dialog.message().includes(request.source));
    return dialog.accept();
  });
  await review.click();
  await page.getByText("ABCD2345EFGH").waitFor();
  assert.deepEqual(actions,[{operation:"approveDesktop",...request}]);
  assert.equal(await review.count(),0);
  directory.desktopRequests=[{...request,purpose:"desktop",name:"Travel PC",expiresAt:Date.now()+60000}];
  await button("刷新设备").click();
  await button("拒绝").click();
  await review.waitFor({state:"detached"});
  assert.deepEqual(actions[1],{operation:"declineDesktop",...request,purpose:"desktop"});
  assert.deepEqual(errors,[]);
  console.log("Phone approval passed · independent permissions, confirmation, code, rejection");
} finally {await browser.close();}
