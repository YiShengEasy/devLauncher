// All HTTPS requests terminate in Playwright; do not use real pairings.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});
const origin = "https://remote.example.org";
const root = resolve(process.env.CODEX_REMOTE_TEST_DIST || fileURLToPath(new URL("../dist",import.meta.url)));
const id="i".repeat(22), target="t".repeat(22), code="k".repeat(43), base="/s/"+id;
try {
  for (const purpose of ["files","chat","mismatch"]) {
    const page=await browser.newPage({serviceWorkers:"block",locale:"zh-CN"});
    await page.addInitScript(origin => { window.devLauncherServer = {origin, publicIP:"203.0.113.7", turnHost:"turn.example.org"}; }, origin);
    page.setDefaultTimeout(5000);
    await page.addInitScript(()=>localStorage.setItem("codex-remote.identity","existing"));
    const errors=[], requests=[];
    page.on("pageerror",e=>errors.push(e.message));
    const state={identity:"same-group",host:"电脑 A",readOnly:false,projects:[],threads:[],requests:[],models:[],
      files:purpose==="files"?{version:"1",library:true,folders:false,upload:true}:undefined};
    await page.route("**/*", async route=>{
      const req=route.request(), url=new URL(req.url());
      if(url.origin!==origin){ errors.push("unexpected origin");return route.abort(); }
      const path=url.pathname;
      if(path==="/v2/handoff"){
        assert.deepEqual(req.postDataJSON(),{id,code});
        return route.fulfill({json:{target,purpose,base,expiresAt:Date.now()+(purpose==="files"?899000:299000)}});
      }
      if(path.startsWith(base+"/api/")){
        const op=path.slice(base.length+5);requests.push(op);
        if(op==="state")return route.fulfill({json:state});
        if(op==="events" && purpose==="chat")return route.fulfill({status:204});
        if(op==="files" && purpose==="files"){
          assert.equal(req.headers()["x-codex-identity"],state.identity);
          return route.fulfill({json:{items:[{ref:"1",name:"样例文档.pdf",size:100,kind:"文档",modified:Date.now()}]}});
        }
      }
      if(path.includes("/api/")){ errors.push(path); return route.abort(); }
      const file=resolve(root,path==="/"?"index.html":"."+path);
      if(!file.startsWith(root+sep))return route.abort();
      return route.fulfill({path:file});
    });
    await page.goto(origin+"/#route="+[id,code,target,purpose==="mismatch"?"files":purpose].join("."));
    if(purpose==="mismatch") {
      await page.getByText(/连接已结束/).waitFor();
      assert.deepEqual(requests,[]);
    } else {
      await page.locator("nav button[data-section="+(purpose==="files"?"files":"tasks")+"]").waitFor();
      assert.equal(await page.locator("nav button[data-section]").count(),1);
      if(purpose==="files")await page.getByText("样例文档.pdf").waitFor();
      assert(requests.includes("state"));
      await page.reload();
      await page.getByText(/连接已结束/).waitFor();
    }
    assert(!page.url().includes(code));
    assert.equal(await page.evaluate(()=>localStorage.getItem("codex-remote.identity")),"existing");
    assert.deepEqual(errors,[]);
    await page.close();
  }
  console.log("Scoped file and Codex windows, pairing isolation, reload and target guard passed.");
}finally{await browser.close();}
