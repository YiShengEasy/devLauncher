// Build the Mac debug app first. Only the browser harness needs Node.
// No real LaunchAgent is installed. All requests stay on loopback.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { fixture } from "./workbuddy-fixture.mjs";
import { cp, mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { createServer, createConnection } from "node:net";
import { request } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");
const exe = fileURLToPath(new URL("../../src-tauri/target/debug/app", import.meta.url));
const home = await mkdtemp("/private/tmp/dl-phone-");
const root = home + "/Library/Application Support/DevLauncher/phone";
const origin = "https://phone.example.invalid";
let worker, browser;
async function control(action, payload={}) {
  const stream = createConnection(root + "/ctl.sock");
  stream.setTimeout(3000, () => stream.destroy(new Error("control timeout")));
  stream.write(JSON.stringify({action,...payload}) + "\n");
  let line = "";
  for await (const chunk of stream) line += chunk;
  const result = JSON.parse(line);
  assert.equal(result.Err,undefined);
  return result.Ok.state;
}
async function start() {
  worker = spawn(exe,["--native-phone-agent"],{env:{HOME:home, TMPDIR:home, PATH:"/nonexistent"},stdio:"ignore"});
  for (let i=0; i<(process.env.DL_PHONE_BENCH === "1" ? 2000 : 100); i++) {
    if (worker.exitCode!==null) throw Error("Agent exited");
    try { return await control("status"); } catch (e) {
      if (!["ENOENT","ECONNREFUSED"].includes(e.code)) throw e;
    }
    await wait(process.env.DL_PHONE_BENCH === "1" ? 5 : 100);
  }
  throw Error("Native agent readiness timeout");
}
async function stop() {
  if (worker && worker.exitCode === null && worker.signalCode === null) {
    const exit=once(worker,"exit");
    worker.kill();
    await exit;
  }
}
try {
  const probe = createServer();
  probe.listen(0,"127.0.0.1");
  await once(probe,"listening");
  const {port}=probe.address();
  await new Promise(resolve=>probe.close(resolve));
  for(const folder of [root, home+"/Downloads",home+"/Library/LaunchAgents"]) await mkdir(folder,{recursive:true,mode:0o700});
  await writeFile(home+"/Library/LaunchAgents/com.yisheng.devlauncher.phone.plist","");
  await writeFile(root+"/options.json",JSON.stringify({mode:"public",native:true,login:true,port,origin,ip:"",cert:"",key:"",codex:home+"/codex-fixture",frpc:"",frpcConfig:""}));
  if (process.env.DL_PHONE_BENCH === "1") {
    const {benchmark}=await import("./native-benchmark.mjs");
    await benchmark({start,stop,control,port,origin,home});
  }
  await start();
  const {pair} = await control("pair",{projects:[],readOnly:false});
  browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});
  const page=await browser.newPage({locale:"zh-CN",viewport:{width:375,height:770},serviceWorkers:"block"});
  page.on("pageerror",e=>console.log(e.message));
  page.setDefaultTimeout(6000);
  // Model the public HTTPS terminator while preserving the browser's Origin.
  await page.route("**/*",async route=>{
    const req=route.request(), url=new URL(req.url());
    if(url.origin!==origin)return route.abort();
    const headers=await req.allHeaders();
    const data=req.postDataBuffer();
    const response=await new Promise((resolve,reject)=>{
      const upstream=request({host:"127.0.0.1",port,path:url.pathname+url.search,method:req.method(),
        headers:{...headers,host:url.host,"content-length":data?.length||0},agent:false},resolve);
      upstream.on("error",reject);
      upstream.end(data);
    });
    const chunks=[];
    for await(const chunk of response)chunks.push(chunk);
    await route.fulfill({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks)});
  });
  await page.goto(pair.url);
  await page.getByText(/可接收 Mac 单独发送的文件/).waitFor();
  const {devices:[{id}]}=await control("status");
  // A single delivery works even before any folder or library is granted.
  const indexDir=home+"/Library/Application Support/com.yisheng.app/filehub";
  await mkdir(indexDir,{recursive:true});
  const deliveryPath=home+"/Downloads/Single.txt";
  const data=Buffer.from("single file only");
  await writeFile(deliveryPath,data);
  const indexDb=new DatabaseSync(indexDir+"/index.sqlite");
  indexDb.exec("CREATE TABLE files(id INTEGER PRIMARY KEY,path TEXT UNIQUE,meta TEXT NOT NULL)");
  indexDb.prepare("INSERT INTO files VALUES(1,?,?)").run(deliveryPath,JSON.stringify({path:deliveryPath,id:1,sensitive:false,missing:false}));
  indexDb.close();
  await control("dropFile",{id,fileId:1,path:deliveryPath});
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  const receive=page.getByText(/^接收 Mac 文件 · Single\.txt · 16 B$/);
  await receive.waitFor();
  assert.equal(await page.getByText("传到 Mac",{exact:true}).count(),0);
  const [waiting]=(await control("status")).devices;
  assert.equal(waiting.delivery.status,"waiting");
  assert.ok(waiting.lastSeen>0);
  const incoming=page.waitForEvent("download");
  await receive.click();
  assert.deepEqual(await readFile(await (await incoming).path()),data);
  await receive.waitFor({state:"detached"});
  assert.equal((await control("status")).devices[0].delivery.status,"received");
  const replacement=await control("dropFile",{id,fileId:1,path:deliveryPath});
  const reference=replacement.devices[0].delivery.ref;
  const revoked=await control("cancelDrop",{id,reference});
  assert.equal(revoked.devices[0].delivery.status,"revoked");
  await control("files",{id,library:false,upload:true,folders:[]});
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await receive.waitFor({state:"detached"});
  // Initial file grant should appear without tapping Refresh.
  await page.getByText("传到 Mac",{exact:true}).waitFor();
  const choose=page.waitForEvent("filechooser");
  await page.getByText("传到 Mac",{exact:true}).click();
  const buffer=Buffer.from("Test 文件传输\n".repeat(2048));
  await (await choose).setFiles({name:"测试.txt",mimeType:"text/plain",buffer});
  await page.getByText(/已传到 Mac 收件夹/).waitFor();
  assert.deepEqual(await readFile(home+"/Downloads/DevLauncher 收件夹/测试.txt"),buffer);
  await page.getByText("DevLauncher 收件夹",{exact:true}).click();
  await page.getByText("测试.txt",{exact:true}).waitFor();
  await stop();
  assert.equal((await start()).devices[0].id,id);
  // Keep the original tab, whose directory references are now stale.
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await page.getByText("文件互传",{exact:true}).waitFor();
  await page.getByText("DevLauncher 收件夹",{exact:true}).click();
  const download=page.waitForEvent("download");
  await page.getByText("测试.txt",{exact:true}).click();
  assert.deepEqual(await readFile(await (await download).path()),buffer);
  // Keep both chat providers isolated from real accounts and profiles.
  let cleanup;
  const wb=fixture({after:fn=>{cleanup=fn}});
  try {
    wb.add();
    await cp(wb.home,home+"/.workbuddy",{recursive:true});
  } finally {cleanup()}
  await control("workbuddy",{id,enabled:true});
  await page.getByText("刷新",{exact:true}).click();
  const chatsTab=page.locator('#dock [data-page="chats"]');
  const desktopTab=page.locator('#dock [data-page="desktop"]');
  await chatsTab.click();
  await page.getByRole("button",{name:"WorkBuddy"}).click();
  await page.getByText("Old",{exact:true}).click();
  await page.getByText("Hello",{exact:true}).waitFor();
  assert.equal(await page.locator("textarea").count(),0);
  await mkdir(home+"/.codex");
  const cwd=home+"/DemoWorkspace";
  await mkdir(cwd);
  const db=new DatabaseSync(home+"/.codex/state_5.sqlite");
  db.exec(`CREATE TABLE threads(id TEXT,title TEXT,cwd TEXT,archived INTEGER,source TEXT,updated_at INTEGER);
           INSERT INTO threads VALUES('test-id','Test project','${cwd}',0,'cli',1)`);
  db.close();
  // A protocol fixture stands in for Codex. No account or network call.
  await writeFile(home+"/codex-fixture",`#!${process.execPath}
    const lines=require('node:readline').createInterface({input:process.stdin});
    const emit=o=>console.log(JSON.stringify(o));
    lines.on('line',line=>{
      const {id,method,result,params}=JSON.parse(line);
      if (method==='initialize') emit({id,result:{}});
      if (method==='thread/items/list') emit({id,result:{data:[{item:{type:'agentMessage',text:params.threadId==='new-id'?'new thread reply':'fixture reply'}}]}});
      if (method==='thread/resume') emit({id,result:{thread:{id:'test-id',cwd:process.env.HOME+'/DemoWorkspace',status:{type:'idle'}}}});
      if (method==='thread/start' && params.cwd===process.env.HOME+'/DemoWorkspace')
        emit({id,result:{thread:{id:'new-id',cwd:params.cwd,status:{type:'idle'}}}});
      if (method==='turn/start'){
        if(params.threadId==='new-id'){
          const [message,image]=params.input;
          const path=message.text.split(' ').at(-1);
          if(!image.url.startsWith('data:image/png;base64,') ||
             !require('node:fs').readFileSync(path).equals(Buffer.alloc(160*1024,65))) throw Error('attachment mismatch');
          emit({id,result:{turn:{id:'new-turn'}}});
          emit({method:'turn/completed',params:{threadId:'new-id',turn:{id:'new-turn'}}});
          return;
        }
        emit({id,result:{turn:{id:'fixture-turn'}}});
        emit({id:'cmd',method:'item/commandExecution/requestApproval',params:{turnId:'fixture-turn',threadId:'test-id',command:'sample command'}});
      }
      if (id==='cmd' && result?.decision==='decline')emit({method:'turn/completed',params:{threadId:'test-id',turn:{id:'fixture-turn'}}});
    });`,{mode:0o700});
  await control("codex",{id,enabled:true});
  await page.getByText("刷新",{exact:true}).click();
  await page.getByRole("button",{name:"Codex",exact:true}).click();
  await page.getByText("Test project",{exact:true}).click();
  await page.getByText("fixture reply",{exact:true}).waitFor();
  await page.locator("textarea").fill("demo");
  const history=page.waitForResponse(r=>r.url().endsWith("/ai/history"));
  await page.evaluate(()=>document.dispatchEvent(new Event("visibilitychange")));
  await history;
  await page.waitForFunction(()=>document.querySelector("textarea")?.value==="demo");
  await page.getByText("发送",{exact:true}).click();
  await page.getByText("拒绝",{exact:true}).click();
  await page.locator("textarea").waitFor();
  await page.getByRole("button",{name:"Codex",exact:true}).click();
  await page.getByText("新建会话",{exact:true}).click();
  await page.getByText("DemoWorkspace",{exact:true}).click();
  await page.locator("input[type=file][multiple]").setInputFiles([
    {name:"参考.png",mimeType:"image/png",buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64")},
    {name:"notes.txt",mimeType:"text/plain",buffer:Buffer.alloc(160*1024,65)},
  ]);
  await page.getByText("notes.txt",{exact:true}).waitFor();
  await page.locator("textarea").fill("describe");
  await page.getByText("发送",{exact:true}).click();
  await page.getByText("new thread reply",{exact:true}).waitFor();
  console.log("Native project selection, new chat, image and file passed");
  console.log("Isolated WorkBuddy history and Codex CLI fixture: list, history, text, decline passed");
  // Run the actual mobile viewer with a synthetic frame, never the user's screen.
  await desktopTab.click();
  await page.getByText("请在 Mac 上为此设备开启远程桌面授权。").waitFor();
  assert.equal(await page.locator("#desktop iframe").count(),0);
  await chatsTab.click();
  const fake="a".repeat(32);
  const image=await page.evaluate(()=>document.createElement("canvas").toDataURL("image/jpeg").split(",")[1]);
  const frame=Buffer.concat([Buffer.from([1,44,0,150,0,0,0,0]),Buffer.from(image,"base64")]);
  let ack=false, connections=0;
  await page.routeWebSocket("**/desktop/ws",ws=>{
    connections++;
    ws.onMessage(data=>{
      const packet=JSON.parse(data);
      if(packet.token===fake){
        ws.send(JSON.stringify({type:"hello",screen_w:300,screen_h:150,mac:true}));
        ws.send(frame);
      }
      if(packet.type==="ack")ack=true;
    });
  });
  await control("desktop",{id,enabled:true,port:19091,token:fake,instance:"b".repeat(32)});
  const status=page.waitForResponse(r=>r.url().endsWith("/status"));
  await page.locator("#refresh").click();
  await status;
  await page.locator("textarea").fill("Preserve draft");
  const viewer=page.frameLocator("#desktop iframe");
  await desktopTab.click();
  await viewer.locator("#desk").waitFor();
  await viewer.locator("#loading").waitFor({state:"hidden"});
  assert(ack);
  assert(!page.url().includes(fake));
  assert.equal(await page.evaluate(()=>sessionStorage.getItem("devlauncher.desktop.once")),null);
  for(let i=0;i<2;i++){
    await chatsTab.click();
    assert.equal(await page.locator("textarea").inputValue(),"Preserve draft");
    await desktopTab.click();
    await viewer.locator("#desk").waitFor();
    assert.equal(connections,1);
  }
  await viewer.locator("#leave").click();
  await page.locator("#desktop iframe").waitFor({state:"detached"});
  await page.locator("textarea").waitFor();
  await desktopTab.click();
  await viewer.locator("#desk").waitFor();
  await control("desktop",{id,enabled:false});
  await page.evaluate(()=>document.dispatchEvent(new Event("visibilitychange")));
  await page.locator("#desktop iframe").waitFor({state:"detached"});
  await page.getByText("请在 Mac 上为此设备开启远程桌面授权。").waitFor();
  console.log("Temporary desktop grant, synthetic first frame, retained session, disconnect and revoke passed");
  await control("revoke",{id});
  await page.evaluate(()=>document.dispatchEvent(new Event("visibilitychange")));
  await page.getByPlaceholder("16 位配对码").waitFor();
  console.log("Native Mac agent + real phone UI: pair, grant, upload, restart, download, revoke passed");
} finally {
  await stop();
  await browser?.close();
  await rm(home,{recursive:true,force:true});
}
