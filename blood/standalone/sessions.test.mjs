// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


import { fixture } from "./fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

test("native inbox and generation-fenced session lifecycle without Node",async t=>{
  const {dir,call,run,start,stop,request}=fixture(t);
  run(["--init"]);
  await start();
  call("intent","repo/file","planning");
  call("send","bob","private");
  const id=call("send","alice","hello 🌱");
  assert.deepEqual(call("inbox").map(m=>m.id),[id]);
  const lock=path.join(dir,"hooks","seen-alice.json.lock");
  fs.mkdirSync(path.dirname(lock),{recursive:true});
  fs.writeFileSync(lock,"busy");
  assert.throws(()=>call("inbox","--read"));
  fs.unlinkSync(lock);
  assert.deepEqual(call("inbox","--read").map(m=>m.id),[id]);
  assert.deepEqual(call("inbox","--read"),[]);
  assert.equal(call("inbox").length,1);
  const session=(...args)=>call("session",...args);
  const first=session("start").lease_id;
  assert.ok(first);
  assert.throws(()=>session("start"));
  for(const state of ["idle","waiting","working"]) assert.equal(session(state,first).status.state,state);
  for(const who of ["alice","bob"]) await request("claim",{resource:"repo/"+who,session_id:who});
  assert.throws(()=>session("finished","stale"));
  assert.equal((await request("active")).claims.length,3);
  if (process.platform!=="win32" && process.getuid()!==0) {
    fs.chmodSync(dir,0o500);
    try { assert.throws(()=>session("finished",first)); }
    finally { fs.chmodSync(dir,0o700); }
    assert.equal((await request("active")).claims.length,3);
  }
  assert.ok(session("finished",first).released_at);
  await stop();
  await start();
  const {claims,intents}=await request("active");
  assert.equal(intents.length,0);
  assert.deepEqual(claims.map(c=>c.resource),["repo/bob","agents/alice"]);
  assert.equal(claims[1].status.state,"finished");
  assert.ok(claims[1].released_at);
  const second=session("start").lease_id;
  assert.notEqual(first,second);
  assert.throws(()=>session("stopped",first));
  assert.equal((await request("active")).claims.length,2);
  session("crashed",second);
  const event={resource:"agents/test",session_id:"test"};
  const lease=await request("claim",{...event,status:{state:"finished",event_at_ms:20,trust:"fake"}});
  await request("release",{...event,lease_id:lease.lease_id});
  for(const at of [19,20]) assert.ok((await request("claim",{...event,status:{state:"working",event_at_ms:at}})).ignored);
  const old=(await request("active")).claims.find(c=>c.resource===event.resource);
  assert.ok(old.released_at && !old.status.trust);
  await request("claim",{...event,status:{state:"working",event_at_ms:21}});
  const live=(await request("active")).claims.filter(c=>c.resource===event.resource);
  assert.equal(live.length,1);
  assert.equal(live[0].status.state,"working");
});
