// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "../src/child.js";
import { startBlood } from "../test-support/blood.js";
import { queryHelper } from "../src/blood-query.js";
import { openLightStore } from "../src/light-store.js";
import { localProfile } from "../src/light-model.js";
import { createSearch } from "../src/local-search.js";
import { vectorIndex } from "../src/light-vectors.js";

function unit(x) {
  const data = new Float32Array(localProfile.dims);
  data[0] = x;
  data[1] = Math.sqrt(1-x*x);
  return data;
}

test("local embedder starts lazily, stays warm and discards a stalled worker", async () => {
  let starts = 0, stops = 0;
  const helper = queryHelper(os.tmpdir(), {timeout:50,create() {
    starts++;
    return Object.assign(new EventEmitter(), {unref(){},terminate(){stops++;},postMessage({id,text}) {
      if (text !== "timeout") queueMicrotask(()=>this.emit("message",{id,vector:unit(1)}));
    }});
  }});
  assert.equal(starts,0);
  for (const q of ["first","second"]) assert.deepEqual(await helper.embed(q),{...localProfile,vector:[...unit(1)]});
  assert.equal(starts,1);
  assert.equal(await helper.embed("timeout"),null);
  assert.equal(stops,1);
  assert.ok(await helper.embed("restarted"));
  assert.equal(starts,2);
  helper.close();
});

test("Blood and Node rank the same SQLite notes without mixing embeddings", {
  skip: !process.env.MEMRO_BLOOD_TEST_BINARY,
}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),"memro-meaning-"));
  const dir = path.join(home,".memro"), stops = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    fs.rmSync(home,{recursive:true,force:true,maxRetries:8});
  });
  fs.mkdirSync(dir);
  const store = openLightStore(path.join(dir,"local-memory.json"));
  const index = vectorIndex(384,1);
  const {model,version,dims} = localProfile;
  const insert = store.db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?)");
  for (const [id,content,project_id,x] of [
    ["exact","bicycle","p",0.1], ["near","two wheels","p",0.88], ["global","pedal power","",0.7],
    ["hidden","transport","q",1], ["stale","race","p",1], ["short","cycle","p",1],
    ["archive","bike","p",1], ["far","train","p",0.2], ["invalid","malformed","p",1],
  ]) {
    const seq = store.insert({id,content,project_id,created_at:"2026-01-01T00:00:00.000Z"});
    const data = unit(x);
    if (id === "invalid") data[1] = NaN;
    insert.run(seq,model,id === "stale" ? "other" : version,dims,"ready",Buffer.from(data.buffer,0,id === "short" ? 12 : data.byteLength));
    if (id === "archive") store.db.prepare("UPDATE notes SET exported=1 WHERE seq=?").run(seq);
  }
  const rows = store.records();
  const get = store.db.prepare("SELECT embedding FROM vectors WHERE seq=? AND model=? AND version=? AND dims=? AND status='ready'");
  store.sequences.forEach((seq,i)=>{
    const blob = get.get(seq,model,version,dims)?.embedding;
    if (blob?.length !== 1536) return;
    const vec = new Float32Array(Uint8Array.from(blob).buffer);
    if (vec.every(Number.isFinite)) index.put(i,vec);
  });
  store.close();
  const {port,token} = await startBlood(home,false,stops);
  assert.ok(port > 0 && port !== 47817);
  const post = async extra => {
    const response = await fetch("http://127.0.0.1:"+port+"/search",{method:"POST",
      headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
      body:JSON.stringify({query:"bicycle",project_id:"p",...localProfile,vector:[...unit(1)],...extra})});
    assert.equal(response.status,200);
    return response.json();
  };
  const ids = rows => rows.map(r=>r.id);
  for (const query of ["bicycle","cycling","train"]) {
    const want = createSearch().rank(rows,query,{project:"p",semantic:await index.scores(unit(1))});
    const got = await post({query});
    assert.equal(got.search_mode,"hybrid");
    assert.deepEqual(ids(got.results),ids(want));
    assert.ok(ids(want).includes("near"));
  }
  for (const args of [{model:"other"},{version:"other"},{dims:2},{vector:[1,0]},{vector:Array(384).fill(0)}]) {
    const got = await post(args);
    assert.equal(got.search_mode,"keyword");
    assert.match(got.notice,/keyword/);
    assert.deepEqual(ids(got.results),["exact"]);
  }
  for (const n of [16,64,128]) {
    const got = await post({token_budget:String(n)});
    assert.ok(Buffer.byteLength(JSON.stringify(got)) <= 4*n);
  }
  // No model files are installed in this home. Even if configured for
  // local inference the persistent MCP must announce fallback, never fetch.
  fs.writeFileSync(path.join(dir,"light-search.json"),JSON.stringify({provider:"local",model}));
  const rpc = JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{
    name:"recall",arguments:{query:"bicycle",project_id:"p"}
  }});
  const output = execFileSync(process.execPath,["--input-type=module","-e",
    'import {serveMCP} from "./cli/src/mcp-local.js"; await serveMCP();'],{
    encoding:"utf8",timeout:12000,input:rpc+"\n",
    env:{HOME:home,USERPROFILE:home,MEMRO_HOME:home,MEMRO_LOCAL_PORT:String(port),MEMRO_BLOOD_SEMANTIC:"1",
      MEMRO_KEYCHAIN:"off",SystemRoot:process.env.SystemRoot,PATH:process.env.PATH}
  });
  const fallback = JSON.parse(JSON.parse(output).result.content[0].text);
  assert.equal(fallback.search_mode,"keyword");
  assert.match(fallback.notice,/keyword/);
  assert.deepEqual(ids(fallback.results),["exact"]);
  assert.equal(fs.existsSync(path.join(dir,"models")),false);
});
