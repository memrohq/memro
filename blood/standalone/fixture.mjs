// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export function fixture(t) {
  const bin=process.env.MEMRO_BLOOD_TEST_BINARY;
  assert.ok(path.isAbsolute(bin));
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"blood-only-")));
  const dir=path.join(home,".memro");
  const env={HOME:home,USERPROFILE:home,MEMRO_HOME:home,MEMRO_LOCAL_PORT:"0",MEMRO_SESSION:"alice",
    MEMRO_WORKSPACE:home,PATH:home,SystemRoot:process.env.SystemRoot,TEMP:home,TMP:home};
  const opts={env,cwd:home};
  const run=(args,input="")=>execFileSync(bin,args,{...opts,encoding:"utf8",input,timeout:8000,stdio:"pipe"});
  const call=(...args)=>JSON.parse(run(args));
  const cfg=()=>JSON.parse(fs.readFileSync(path.join(dir,"local.json")));
  let child;
  async function stop(){
    if (child && child.exitCode===null && !child.signalCode) {
      const gone=once(child,"exit");
      child.kill("SIGKILL");
      await gone;
    }
  }
  t.after(async()=>{await stop();fs.rmSync(home,{recursive:true,force:true,maxRetries:10});});
  async function start(){
    child=spawn(bin,["--offline"],{...opts,stdio:"inherit"});
    for(let i=0;i<400 && cfg().pid!==child.pid && child.exitCode===null;i++) await wait(20);
    assert.equal(cfg().pid,child.pid,"offline exit "+child.exitCode);
    assert.ok(cfg().port>0 && cfg().port!==47817);
  }
  async function request(route,body){
    const {port,token,pid}=cfg();
    assert.ok(port>0 && port!==47817 && child?.pid===pid);
    const res=await fetch("http://127.0.0.1:"+port+"/coordination/"+route,{
      headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
      redirect:"error",method:body?"POST":"GET",body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
    assert.equal(res.status,200);
    return res.json();
  }
  return {home,dir,env,bin,run,call,cfg,start,stop,request};
}
