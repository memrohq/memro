// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { startBlood } from "../../cli/test-support/blood.js";

test("opt-in replaces the local MCP only after a compatible probe", {timeout:30000}, async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"memro-mcp-")));
  const dir = path.join(home,".memro"), hooks = path.join(dir,"hooks");
  const stops = [];
  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
    fs.rmSync(home,{recursive:true,force:true,maxRetries:5});
  });
  fs.mkdirSync(path.join(dir,"bin"),{recursive:true});
  const cfg = await startBlood(home,false,stops);
  assert.ok(cfg.port && cfg.port!==47817);
  fs.cpSync(new URL("../../cli/src",import.meta.url),hooks,{recursive:true});
  fs.writeFileSync(path.join(hooks,"package.json"),'{"type":"module"}');
  fs.copyFileSync(path.join(hooks,"mcp-local.js"),path.join(hooks,"memro-mcp.mjs"));
  fs.writeFileSync(path.join(hooks,"memro-hook.mjs"),'export const projectOf=()=>"fixture"');
  const bin = path.join(dir,"bin","memro-blood");
  const tool = (name,args={}) => ({method:"tools/call",params:{name,arguments:args}});
  async function session(flag,expected,opts={}) {
    const env = { HOME:home, MEMRO_HOME:home, USERPROFILE:home, MEMRO_KEYCHAIN:"off", PATH:home,
      SystemRoot:process.env.SystemRoot, MEMRO_BLOOD_MCP:flag, ...opts };
    const child=spawn(process.execPath,[path.join(hooks,"memro-mcp.mjs")],{cwd:home,env,stdio:["pipe","pipe","inherit"]});
    const done=once(child,"exit");
    stops.push(async()=>{ if (child.exitCode===null && !child.signalCode) child.kill(); await done; });
    const rows=createInterface({input:child.stdout})[Symbol.asyncIterator]();
    let id=0;
    async function send(q) {
      child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:++id,...q})+"\n");
      const out=JSON.parse((await rows.next()).value);
      assert.equal(out.id,id);
      assert.ok(out.result && !out.result.isError,JSON.stringify(out));
      return out.result.content ? JSON.parse(out.result.content[0].text) : out.result;
    }
    const tools=await send({method:"tools/list"});
    if (process.platform!=="win32") {
      const ps=field=>execFileSync("ps",["-p",String(child.pid),"-o",field+"="],{encoding:"utf8"}).trim();
      assert.equal(ps("comm").endsWith("memro-blood"),expected);
      t.diagnostic((expected?"Blood":"Node")+" after tools/list RSS KiB "+ps("rss"));
    }
    return {send,tools,close:async()=>{child.stdin.end();assert.equal((await done)[0],0);}};
  }
  const missing=await session("1",false);
  await missing.close();
  fs.copyFileSync(process.env.MEMRO_BLOOD_TEST_BINARY,bin);
  const pins=path.join(hooks,"blood-release.json");
  const fixture=JSON.parse(fs.readFileSync(pins));
  const asset="memro-blood-"+process.platform+"-"+process.arch;
  fixture.sha256[asset]=createHash("sha256").update(fs.readFileSync(bin)).digest("hex");
  fs.writeFileSync(pins,JSON.stringify(fixture));
  const semantic=await session("1",false,{MEMRO_BLOOD_SEMANTIC:"1"});
  await semantic.close();
  const node=await session("0",false);
  const native=await session("1",process.platform!=="win32" && typeof process.execve==="function");
  assert.deepEqual(native.tools,node.tools);
  const who={resource:"demo/file",holder_session:"same-user"};
  for (const client of [node,native]) {
    const claim=await client.send(tool("claim_task",{...who,intent:"edit"}));
    assert.ok(claim.granted);
    assert.ok((await client.send(tool("get_active_work"))).claims.some(c=>c.session_id===who.holder_session));
    assert.ok((await client.send(tool("release_task",{...who,lease_id:claim.lease_id}))).released);
    assert.ok((await client.send(tool("remember",{content:"quartz "+(client===node?"one":"two"),holder_session:who.holder_session}))).id);
  }
  for (const args of [{query:"quartz"},{query:"quartz",limit:1},{query:"quartz",token_budget:100},{query:"quartz",project_id:"other"}]) {
    const q=tool("recall",args);
    assert.deepEqual(await native.send(q),await node.send(q));
  }
  const db=new DatabaseSync(path.join(dir,"local-memory.sqlite"),{readOnly:true});
  try {
    const notes=db.prepare("select record from notes").all().map(r=>JSON.parse(r.record));
    assert.equal(notes.length,2);
    assert.ok(notes[0].session_id);
    assert.equal(notes[0].session_id,notes[1].session_id);
  } finally { db.close(); }
  await native.close();
  await node.close();

  // Direct use with no project or Node on PATH must not expose fixture notes.
  const calls=[tool("remember",{content:"quartz global"}),tool("recall",{query:"quartz"})];
  const output=execFileSync(process.env.MEMRO_BLOOD_TEST_BINARY,["--mcp"],{
    env:{HOME:home,MEMRO_HOME:home,USERPROFILE:home,SystemRoot:process.env.SystemRoot,PATH:home},
    cwd:home,encoding:"utf8",timeout:5000,
    input:calls.map((call,id)=>JSON.stringify({jsonrpc:"2.0",id:id+1,...call})+"\n").join(""),
  });
  const [saved,found]=output.trim().split("\n").map(line=>{
    const {result}=JSON.parse(line);
    assert.ok(result && !result.isError,line);
    return JSON.parse(result.content[0].text);
  });
  assert.ok(saved.id);
  assert.deepEqual(found.results.map(row=>row.id),[saved.id]);
});
