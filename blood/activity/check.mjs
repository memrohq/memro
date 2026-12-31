// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { inspect } from "./replay.mjs";
import { capture, recorder } from "./record.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { startBlood } from "../../cli/test-support/blood.js";
import { serve } from "../../cli/src/local.js";

test("requires consent before reading a profile and retains only numeric aliases",async()=>{
  await assert.rejects(capture(["--record","example","1"]),/consent/);
  const encode=recorder();
  const row={resource:"private/path",session:"sensitive",id:"opaque",expires:100,intent:"secret",status:{task:"secret"}};
  const value={leases:[row],events:[{content:"secret"}],handoffs:[["private",{summary:"secret"}]]};
  assert.equal(encode(value,50),'[{"path":1,"owner":2,"grant":3}]');
  assert.equal(encode(value,100),"[]");
});

for (const engine of ["node","blood"]) test("observe and replay changes on "+engine,async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"memro-record-"));
  const dir=path.join(home,".memro"), output=path.join(home,"trace");
  const prior=process.env.MEMRO_HOME;
  process.env.MEMRO_HOME=home;
  const stops=[];
  t.after(async()=>{
    for (const stop of stops) await stop();
    if (prior===undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME=prior;
    fs.rmSync(home,{recursive:true,force:true,maxRetries:5});
  });
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,"credentials.json"),'{"mode":"local"}');
  fs.writeFileSync(path.join(dir,"local.json"),'{"enabled":true}');
  if (engine==="blood") await startBlood(home,false,stops);
  else {
    const server=await serve({port:0,cloud:null,loadCloud:()=>null});
    stops.push(()=>server.close());
  }
  const {port,token}=JSON.parse(fs.readFileSync(path.join(dir,"local.json")));
  assert.ok(port>0 && port!==47817);
  async function post(op) {
    const r=await fetch("http://127.0.0.1:"+port+"/coordination/"+op,{
      method:"POST",redirect:"error",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
      body:JSON.stringify({resource:"secret/name",session_id:"private",intent:"sensitive"})});
    assert.equal(r.status,200);
  }
  await post("claim");
  const done=capture(["--consent",output,"1"]);
  await wait(75);
  await post("release");
  await wait(300);
  await post("claim");
  await done;
  await assert.rejects(capture(["--consent",output,"1"]),/EEXIST/);
  const raw=fs.readFileSync(output,"utf8");
  assert.doesNotMatch(raw,/private|secret|sensitive/);
  const lines=raw.trim().split("\n");
  assert.deepEqual(lines.map(s=>JSON.parse(s).length),[1,0,1]);
  const replay=input=>execFileSync(process.env.REPLAY_BINARY,["--activity"],{input,encoding:"utf8",cwd:home});
  assert.equal(inspect(raw),"");
  assert.match(inspect(raw+lines[0]),/revived/);
  const options={encoding:"utf8",cwd:home,env:{HOME:home,MEMRO_HOME:home,USERPROFILE:home,PATH:home,SystemRoot:process.env.SystemRoot}};
  const native=(...args)=>execFileSync(process.env.REPLAY_BINARY,args,options);
  assert.throws(()=>native("--record","1"),e=>e.status===2);
  const snapshot=native("--record","--consent","1");
  assert.deepEqual(JSON.parse(snapshot),[{path:1,owner:2,grant:3}]);
  assert.equal(inspect(snapshot),"");
  assert.match(replay(snapshot),/checks passed/);
  assert.match(replay(raw),/checks passed/);
  assert.throws(()=>replay(raw+"\n"+lines[0]),e=>e.status===1 && e.stdout.includes("invalid frame"));
  assert.throws(()=>replay(raw+lines[0]),e=>e.status===1 && e.stdout.includes("revived"));
});
