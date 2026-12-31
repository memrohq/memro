// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { plan, apply, selected } from "./login.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

for (const platform of ["darwin","linux","win32"]) test(platform+" explicit registration", t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"user & ' % $ test-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const def=install=>plan(platform,home,"/some node",home+"/login.mjs",install);
  const commands=[];
  const record=(bin,args)=>commands.push([bin,...args].join(" "));
  const {file,data}=def(true);
  apply(def(true),true,record);
  if (file) {
    assert.throws(()=>apply(def(true),true,record));
    if (platform==="darwin" && process.platform==="darwin") execFileSync("/usr/bin/plutil",["-lint",file]);
    fs.appendFileSync(file,"foreign");
    assert.throws(()=>apply(def(false),false,record));
    fs.writeFileSync(file,data);
  }
  apply(def(false),false,record);
  if (file) assert.ok(!fs.existsSync(file));
  if (platform==="linux") {
    assert.match(data,/%% \$\$/);
    assert.match(commands.join("\n"),/--user enable.*\n.*--user disable/);
    assert.throws(()=>apply(def(true),true,()=>{throw Error("unavailable")}));
    assert.ok(!fs.existsSync(file));
  }
  if (platform==="win32") {
    assert.match(commands[0],/-RunLevel Limited/);
    assert.match(commands[1],/Unregister-ScheduledTask/);
  }
});

test("default offline profile starts with only Node and refuses unsafe selections", async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"login-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const dir=path.join(home,".memro");
  fs.mkdirSync(dir);
  const file=path.join(dir,"local.json");
  const config=cfg=>fs.writeFileSync(file,JSON.stringify(cfg));
  const creds=cfg=>fs.writeFileSync(path.join(dir,"credentials.json"),JSON.stringify(cfg));
  creds({mode:"local"});
  for (const cfg of [{enabled:false},{enabled:true,engine:"blood"},{enabled:true,engine:"unknown"}]) {
    config(cfg);
    assert.equal(selected(home),undefined);
  }
  config({enabled:true});
  creds({mode:"cloud"});
  assert.equal(selected(home),undefined);
  creds({mode:"local"});
  assert.equal(selected(home),"node");
  const child=spawn(process.execPath,[path.resolve(import.meta.dirname,"login.mjs"),"run",home],{
    env:{HOME:home,USERPROFILE:home,MEMRO_HOME:home,MEMRO_KEYCHAIN:"off",PATH:home,SystemRoot:process.env.SystemRoot},
    stdio:"inherit"
  });
  const done=new Promise(resolve=>child.once("exit",resolve));
  try {
    for (let i=0;i<200 && child.exitCode===null;i++) {
      const cfg=JSON.parse(fs.readFileSync(file,"utf8"));
      if (cfg.pid===child.pid) {
        assert.ok(cfg.port>0 && cfg.port!==47817);
        const response=await fetch("http://127.0.0.1:"+cfg.port+"/health",{redirect:"error",signal:AbortSignal.timeout(2000)});
        assert.ok(response.ok);
        assert.equal((await response.json()).pid,child.pid);
        return;
      }
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    assert.fail("offline coordinator did not start");
  } finally {
    child.kill();
    await done;
  }
});
