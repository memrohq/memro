// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import { execFileSync, spawn } from "../src/child.js";
import { setTimeout as wait } from "node:timers/promises";
import { stopCoordinator } from "../test-support/coordinator.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startBlood } from "../test-support/blood.js";
import { openLightStore } from "../src/light-store.js";

const binary = process.env.MEMRO_CLIENT_TEST_BINARY;
const fallback = fileURLToPath(new URL("../../blood/client/fallback.mjs", import.meta.url));

for (const engine of ["node", "blood"]) test("native commands agree with Node against " + engine, {skip: !binary}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-client-"));
  const dir = path.join(home, ".memro");
  const stops = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    fs.rmSync(home, {recursive:true, force:true, maxRetries:8});
  });
  fs.mkdirSync(dir);
  const store = openLightStore(path.join(dir, "local-memory.json"));
  for (const project_id of ["", "shop&tea", "private"]) {
    store.insert({id:project_id || "global", project_id, content: "orbit 水 " + project_id, created_at:"2026-12-31T00:00:00Z"});
  }
  store.close();
  const options = { encoding:"utf8", timeout:8000, cwd:home, env:{
    MEMRO_HOME:home,HOME:home,USERPROFILE:home,PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,
  }};
  let settings;
  if (engine === "blood") settings = await startBlood(home,false,stops);
  else {
    const cfg = path.join(dir,"local.json");
    fs.writeFileSync(cfg,'{"enabled":true,"port":0}');
    fs.writeFileSync(path.join(dir,"credentials.json"),'{"mode":"local"}');
    const src = JSON.stringify(new URL("../src/local.js",import.meta.url).href);
    const child = spawn(process.execPath, ["--input-type=module","-e",
      "import {serve} from " + src + "; await serve({port:0,cloud:null})"],
      {cwd:home,env:{...options.env,MEMRO_LOCAL_PORT:"0",MEMRO_KEYCHAIN:"off"},stdio:"ignore"});
    stops.push(()=>stopCoordinator(child));
    for (let i=0;i<500;i++) {
      settings = JSON.parse(fs.readFileSync(cfg,"utf8"));
      if (settings.pid === child.pid) break;
      await wait(20);
    }
    assert.equal(settings.pid,child.pid);
  }
  const {port, token} = settings;
  assert.ok(port > 0 && port !== 47817);
  const url="http://127.0.0.1:"+port+"/coordination/status";
  assert.equal((await fetch(url,{redirect:"error"})).status,401);
  const status=await fetch(url,{redirect:"error",headers:{Authorization:"Bearer "+token}});
  assert.equal(status.status,200);
  assert.deepEqual(await status.json(),{
    mode:"batch",machine_id:settings.machine_id,last_peer_at:null,
    last_sync:{status:null,reason:"no cloud sync attempted yet"},
  });
  const run = (cmd,args) => JSON.parse(execFileSync(cmd,args,options));
  const times = {};
  for (const [name, ...tail] of [["status"],["claims"],["recall","orbit 水"],["recall","--project","shop&tea","orbit 水"]]) {
    const args = [name,"--local-json",...tail];
    const actual = run(binary,args);
    assert.deepEqual(actual,run(process.execPath,[fallback,...args]));
    assert.ok(!JSON.stringify(actual).includes(token));
    if (name === "recall") assert.deepEqual(actual.results.map(r=>r.id).sort(),tail.length>1?["global","shop&tea"]:["global"]);
    if (name === "claims") assert.deepEqual(actual.claims,[]);
    if (name === "status") assert.deepEqual(actual,{engine,port,online:true});
    if (process.env.MEMRO_CLIENT_BENCH && engine === "blood" && !times[name]) {
      const measure = (exe, prefix) => {
        const ms = Array.from({length:30}, () => {
          const start = performance.now();
          assert.deepEqual(run(exe,[...prefix,...args]),actual);
          return performance.now()-start;
        }).sort((a,b)=>a-b);
        return [ms[14], ms[28]].map(x=>Number(x.toFixed(2)));
      };
      times[name] = {native:measure(binary,[]),node:measure(process.execPath,[fallback])};
      if (process.platform !== "win32") times[name].launcher = measure(fileURLToPath(new URL("../../blood/client/bin/memro",import.meta.url)),[]);
    }
  }
  if (process.env.MEMRO_CLIENT_BENCH) console.log(JSON.stringify(times));
  const post = async (op,body) => {
    const response=await fetch("http://127.0.0.1:"+port+"/coordination/"+op,{
      method:"POST",redirect:"error",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
      body:JSON.stringify(body)
    });
    assert.equal(response.status,200);
    return response.json();
  };
  await post("claim",{resource:"private/path",session_id:"cli:alice",intent:"sensitive"});
  {
    const msg=target=>post("intent",{resource:"inbox/"+target,intent:"hidden text",session_id:"sender"});
    const first=await msg("cli:alice");
    const nativeEnv={...options.env, PATH:home, MEMRO_SESSION:"sender"};
    const send=(...args)=>JSON.parse(execFileSync(process.env.MEMRO_BLOOD_TEST_BINARY,args,{...options,env:nativeEnv}));
    const id=send("send","cli:alice","hidden 🌱");
    assert.ok(id && id!==first.id);
    await msg("other");
    nativeEnv.MEMRO_SESSION="cli:alice";
    const inbox=send("inbox");
    assert.deepEqual(inbox.map(m=>m.id),[first.id,id]);
    assert.equal(inbox[1].intent,"hidden 🌱");
    assert.equal(inbox[1].session_id,"sender");
    assert.equal(Date.parse(inbox[1].expires_at)-Date.parse(inbox[1].created_at),7200000);
    const safe=await post("intent",{resource:"inbox/test",intent:"ok",from_person:true,id:"fake"});
    assert.equal(safe.from_person,undefined);
    assert.notEqual(safe.id,"fake");
    fs.mkdirSync(path.join(dir,"hooks"),{recursive:true});
    fs.writeFileSync(path.join(dir,"hooks","seen-cli_alice.json"),JSON.stringify([first.id]));
  }
  options.env.MEMRO_SESSION="cli:alice";
  const prompt=["statusline","--prompt"];
  const expected="Memro | claims 1 | messages 2 | inbox 1";
  for (const [exe,args] of [[binary,prompt],[process.execPath,[fallback,...prompt]]]) {
    const results=[];
    for (let i=0;i<(process.env.PROMPT_BENCH?30:2);i++) {
      const start=performance.now();
      assert.equal(execFileSync(exe,args,options).trim(),expected);
      results.push(performance.now()-start);
    }
    if (process.env.PROMPT_BENCH) {
      results.sort((a,b)=>a-b);
      t.diagnostic([engine,exe===binary?"Blood":"Node",results[14],results[28]].join(" "));
    }
  }
  const id="019ad73e-5b11-7b5e-b712-32cbae639a12";
  const {shortSessionId}=await import("../src/workspace.js");
  await post("intent",{resource:"inbox/claude-code:"+shortSessionId(id,"claude-code"),intent:"private"});
  const input=JSON.stringify({session_id:id});
  for (const [exe,args] of [[binary,prompt],[process.execPath,[fallback,...prompt]]]) {
    const line=execFileSync(exe,[...args,"--claude"],{...options,input}).trim();
    assert.equal(line,"Memro | claims 1 | messages 1 | inbox 1");
  }
  for (const [state,expected] of [["done","idle"],["waiting_for_you","working"]]) {
    const session_id="codex:turn";
    await post("claim",{session_id,resource:"agents/"+session_id,intent:state,status:{
      state,waiting_reason:"approval",state_since:"2026-12-31T01:00:00Z",now_at:"2026-12-31T01:00:01Z",
    }});
    const res=await fetch("http://127.0.0.1:"+port+"/coordination/active",{
      headers:{Authorization:"Bearer "+token},signal:AbortSignal.timeout(5000)});
    const {status}= (await res.json()).claims.find(c=>c.session_id===session_id);
    assert.equal(status.state,expected);
    assert.ok(!status.waiting_reason);
  }
  fs.writeFileSync(path.join(dir,"local.json"),JSON.stringify({enabled:true,port,token:"z".repeat(48)}));
  assert.throws(()=>run(binary,["claims","--local-json"]), e=>e.status===75 && !e.stdout);
});
