// DL_PHONE_BENCH=1 node codex-remote/tests/native-phone.mjs
// Isolated debug agent. Loopback HTTP includes client-side integrity checks.
import assert from "node:assert/strict";
import {request} from "node:http";
import {unlink} from "node:fs/promises";
import {randomBytes} from "node:crypto";

function report(label, samples) {
  samples.sort((a,b)=>a-b);
  const pct=p=>samples[Math.ceil(samples.length*p)-1].toFixed(1);
  console.log(label, "n="+samples.length, "median="+pct(.5)+"ms", "p95="+pct(.95)+"ms");
}

export async function benchmark({start,stop,control,port,origin,home}) {
  let auth;
  async function call(path,body,expected) {
    const raw=Buffer.isBuffer(body);
    const data=raw?body:Buffer.from(JSON.stringify(body)??"");
    const headers={host:new URL(origin).host,origin,"content-length":data.length,
      "content-type":raw?"application/octet-stream":"application/json"};
    if(auth) headers.authorization="Bearer "+auth;
    const response=await new Promise((resolve,reject)=>{
      const req=request({host:"127.0.0.1",port,path,headers,method:body?"POST":"GET",agent:false},resolve);
      req.on("error",reject);
      req.setTimeout(30000,()=>req.destroy(Error("benchmark timeout")));
      req.end(data);
    });
    assert.equal(response.statusCode,200);
    let size=0;
    const chunks=[];
    for await (const chunk of response) {
      if(expected) assert(chunk.equals(expected.subarray(size,size+chunk.length)));
      else chunks.push(chunk);
      size+=chunk.length;
    }
    if(expected) return assert.equal(size,expected.length);
    return JSON.parse(Buffer.concat(chunks));
  }
  const starts=[], lists=[];

  for(let i=0;i<20;i++) {
    const before=performance.now();
    await start();
    starts.push(performance.now()-before);
    const {pair}=await control("pair",{projects:[],readOnly:false});
    const begin=performance.now();
    auth=(await call("/pair",{code:pair.code})).token;
    const {devices:[{id}]}=await control("status");
    await control("files",{id,library:false,upload:true,folders:[]});
    assert(Array.isArray((await call("/files",{})).items));
    lists.push(performance.now()-begin);
    if(i<19) {
      await control("revoke",{id});
      auth=undefined;
      await stop();
    }
  }
  report("Agent spawn to control ready",starts);
  report("Pair through grant to roots",lists);
  for(const mib of [10,200]) {
    const bytes=randomBytes(mib*1024*1024), up=[],down=[];
    for(let i=0;i<5;i++) {
      const name="bench-"+mib+"-"+i+".bin";
      const begin=performance.now();
      const saved=await call("/upload?name="+name,bytes);
      up.push(performance.now()-begin);
      assert.equal(saved.size,bytes.length);
      const folder=(await call("/files",{})).items[0].id;
      const item=(await call("/files",{folder})).items.find(f=>f.name===name);
      const startRead=performance.now();
      await call("/download?id="+encodeURIComponent(item.id),undefined,bytes);
      down.push(performance.now()-startRead);
      await unlink(home+"/Downloads/DevLauncher 收件夹/"+name);
    }
    report(mib+" MiB upload",up);
    report(mib+" MiB download",down);
  }
  await control("revoke",{id:(await control("status")).devices[0].id});
  await stop();
}
