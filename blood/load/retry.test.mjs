// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn } from "../../cli/src/child.js";
import { nodeAgent } from "./node-agent.mjs";

const binary = process.env.MEMRO_LOAD_AGENT;
const full = {code:"queue_full", accepted:false};
const unknown = {code:"outcome_unknown"};

async function run(t, native, reply) {
  const calls = [];
  const server = http.createServer(async (req,res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    calls.push({route:req.url, text, at:performance.now()});
    const [status,data,after] = reply(calls.length, text && JSON.parse(text));
    if (after !== undefined) res.setHeader("Retry-After",after);
    res.writeHead(status,{"Content-Type":"application/json"}).end(JSON.stringify(data));
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const port = server.address().port;
  assert.ok(port > 0 && port !== 47817);
  const input = {agent:0,port,token:"t".repeat(32)};
  if (!native) return {calls, code:(await nodeAgent(input)).code};
  const home = fs.mkdtempSync(path.join(os.tmpdir(),"memro-load-retry-"));
  t.after(() => fs.rmSync(home,{recursive:true,force:true,maxRetries:5}));
  const child = spawn(binary,[],{cwd:home,timeout:8000,env:{
    HOME:home,USERPROFILE:home,MEMRO_HOME:home,MEMRO_LOCAL_PORT:"0",SystemRoot:process.env.SystemRoot,
  }});
  const exit = once(child,"exit");
  child.stdin.end(JSON.stringify(input));
  return {calls,code:(await exit)[0]};
}

for (const native of binary ? [false,true] : [false]) {
  const name = native ? "Blood" : "Node";
  test(name+" waits, repeats identical bytes and checks uncertain writes by key",async t => {
    let note;
    const {calls,code} = await run(t,native,(n,body) => {
      if (n === 1) return [200,{granted:true,lease_id:"L"}];
      if (n === 2) return [503,full,1];
      if (n === 3) { note = body; return [503,{...unknown,save_id:body.save_id},0]; }
      if (n === 4) return [200,{results:[{...note,id:"note"}]}];
      if (n === 5) return [503,{...unknown,lease_id:"L"},0];
      return [200,{claims:[]}];
    });
    assert.equal(code,13,"a missing lease cannot prove the handoff");
    assert.deepEqual(calls.map(c=>c.route),["/coordination/claim","/memory","/memory",
      "/search?query=sample0end&project_id=load&limit=1","/coordination/handoff","/coordination/active"]);
    assert.ok(note.save_id);
    assert.equal(calls[1].text,calls[2].text);
    assert.ok(calls[2].at-calls[1].at >= 990);
  });
  test(name+" rejects a search hit for a different save",async t => {
    const {calls,code} = await run(t,native,(n,body) => {
      if (n === 1) return [200,{granted:true,lease_id:"L"}];
      if (n === 2) return [503,{...unknown,save_id:body.save_id}];
      return [200,{results:[{id:"other",save_id:"wrong",content:"sample0end",project_id:"load"}]}];
    });
    assert.equal(code,12);
    assert.equal(calls.length,3);
    assert.ok(calls[2].route.startsWith("/search?"));
  });
  for (const [reason,body,seconds,count] of [
    ["no explicit rejection",{code:"queue_full"},0,1],["unkeyed uncertainty",unknown,0,1],
    ["ambiguous flag",{...full,accepted:"false"},0,1],["missing delay",full,undefined,1],
    ["delay past deadline",full,31,1],["attempt cap",full,0,9],
  ]) test(name+" stops on "+reason,async t => {
    const {calls,code} = await run(t,native,()=>[503,body,seconds]);
    assert.equal(code,11);
    assert.equal(calls.length,count);
  });
}
