// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync, spawn } from "../src/child.js";
import { startBlood } from "../test-support/blood.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
const engines = process.env.MEMRO_BLOOD_TEST_BINARY ? ["node","blood"] : ["node"];
function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"memro-migration-")));
  const dir = path.join(home,".memro"), stops = [];
  const env = { HOME:home, USERPROFILE:home, MEMRO_HOME:home, MEMRO_KEYCHAIN:"off", MEMRO_LOCAL_PORT:"0",
    TMPDIR:home, TMP:home, TEMP:home, PATH:process.env.PATH, SystemRoot:process.env.SystemRoot };
  fs.mkdirSync(dir);
  t.after(async () => {
    for (const stop of stops) await stop();
    fs.rmSync(home,{recursive:true,force:true,maxRetries:10});
  });
  async function start(engine) {
    if (engine === "blood") return startBlood(home,false,stops);
    fs.writeFileSync(path.join(dir,"credentials.json"),'{"mode":"local"}');
    fs.writeFileSync(path.join(dir,"local.json"),'{"enabled":true}');
    const url = new URL("../src/local.js",import.meta.url).href;
    const script = 'import {serve} from '+JSON.stringify(url)+';const {port,token}=await serve({port:0,cloud:null,loadCloud:()=>null});process.send({port,token})';
    const child = spawn(process.execPath,["--input-type=module","-e",script],{
      cwd:home,env,stdio:["ignore","ignore","inherit","ipc"],
    });
    const exit=once(child,"exit");
    const crash=async()=>{
      if (child.exitCode===null && !child.signalCode) child.kill("SIGKILL");
      await exit;
    };
    stops.push(crash);
    const [cfg]=await Promise.race([once(child,"message"),exit.then(()=>{throw Error("Node failed to start");})]);
    return {...cfg,crash};
  }
  return {home,dir,env,start};
}

function client({port,token}) {
  assert.ok(port>0 && port!==47817);
  return async (body,status=200)=>{
    const res=await fetch("http://127.0.0.1:"+port+"/coordination/migration",{
      method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
      body:JSON.stringify({stream:"demo",number:102,session_id:"A",action:"reserve",...body}),
    });
    assert.equal(res.status,status);
    return res.json();
  };
}

for (const engine of engines) {
  test(engine+" serializes competing plans and fences stale finishes across restart",async t=>{
    const {start,dir}=fixture(t);
    const server=await start(engine);
    const post=client(server);
    // Both sessions looked at the same prefix before either received a grant.
    const requests=["A","B"].map(session_id=>({session_id}));
    const results=await Promise.all(requests.map(body=>post(body)));
    assert.equal(results.filter(r=>r.granted).length,1);
    const i=results.findIndex(r=>r.granted);
    const first=results[i], owner=requests[i], other=requests[1-i];
    assert.ok(first.lease_id && Date.parse(first.expires_at)>Date.now());
    assert.equal(results[1-i].lease_id,undefined);
    const second=await post({...other,action:"claim"});
    assert.equal(second.number,103);
    assert.equal((await post({...other,stream:"different"})).number,102);
    const finish={...owner,lease_id:first.lease_id};
    for (const action of ["renew","release","merge"]) {
      await post({...finish,...other,action},409);
      await post({...owner,action},409);
    }
    assert.equal((await post({...finish,action:"renew"})).lease_id,first.lease_id);
    assert.ok((await post({...finish,action:"release"})).released);
    assert.deepEqual(await post({...other,action:"claim"}),second);
    const next=await post(owner);
    assert.notEqual(next.lease_id,first.lease_id);
    for (const action of ["release","merge","renew"]) await post({...finish,action},409);
    assert.ok((await post({...owner,lease_id:next.lease_id,action:"merge"})).merged);
    await server.crash();
    const after=client(await start(engines.find(x=>x!==engine) || engine));
    assert.deepEqual(await after(other),{number:102,granted:false,merged:true});
    assert.equal((await after({...owner,action:"claim"})).number,104);
    for (const number of ["0102",0,-1,1.5,1e12]) await after({number},400);
    const file=path.join(dir,"local-migrations.json");
    fs.writeFileSync(file,"[broken");
    await after(owner,503);
    assert.equal(fs.readFileSync(file,"utf8"),"[broken");
  });

  test(engine+" expires a grant and rejects its delayed merge",async t=>{
    const {start}=fixture(t);
    const post=client(await start(engine));
    const a=await post({ttl_seconds:1});
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,Date.parse(a.expires_at)-Date.now()+50)));
    const b=await post({session_id:"B"});
    assert.ok(b.granted && b.lease_id!==a.lease_id);
    await post({lease_id:a.lease_id,action:"merge"},409);
    assert.equal((await post({session_id:"B"})).lease_id,b.lease_id);
  });

  test(engine+" CLI shares the numeric prefix across linked worktrees and different SQL suffixes",async t=>{
    const {home,env,start}=fixture(t);
    const git=(...args)=>execFileSync("git",args,{cwd:home,env,stdio:"pipe"});
    git("init","repo");
    const dir=path.join(home,"repo","migrations");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir,"0101_first.sql"),"");
    git("-C","repo","add",".");
    git("-C","repo","-c","user.name=Test","-c","user.email=test@example.invalid","commit","-m","fixture");
    git("-C","repo","worktree","add","--detach","../other","HEAD");
    const server=await start(engine);
    assert.notEqual(server.port,47817);
    const run=async (cwd,...args)=>{
      // In the native matrix, race a Node process with the standalone client.
      // Its PATH contains neither Node nor git. Both must derive the same key.
      const native = process.env.MEMRO_BLOOD_TEST_BINARY && cwd === "other";
      const exe = native ? process.env.MEMRO_BLOOD_TEST_BINARY : process.execPath;
      const command = [...(native ? [] : [cli]),"migration",...args,"--from",cwd];
      const stdout=await promisify(execFile)(exe,command,{
        cwd:path.join(home,cwd),env:native ? {...env,PATH:home} : env,timeout:15000,
      });
      return JSON.parse(stdout);
    };
    const { migrationStream } = await import("../src/migration-command.js");
    assert.equal(migrationStream(dir), migrationStream(path.join(home,"other","migrations")));
    // Windows may spell TEMP with an 8.3 alias while Git writes its long form.
    assert.equal(migrationStream(dir), migrationStream(path.join(os.tmpdir(),path.basename(home),"repo","migrations")));
    const sessions=["repo","other"];
    const receipts=await Promise.all(sessions.map(s=>run(s,"claim","migrations")));
    assert.deepEqual(receipts.map(r=>r.prefix).sort(),["0102","0103"]);
    for (const [i,r] of receipts.entries()) {
      fs.writeFileSync(path.join(home,sessions[i],"migrations",r.prefix+"_"+sessions[i]+".sql"),"");
      assert.ok((await run(sessions[i],"merge","migrations",r.prefix,r.lease_id)).merged);
    }
    assert.equal((await run("repo","claim","migrations")).prefix,"0104");
  });
}
