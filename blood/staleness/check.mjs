// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "../../cli/src/child.js";
import { openLightStore } from "../../cli/src/light-store.js";

const native = fs.realpathSync(process.env.MEMRO_BLOOD_TEST_BINARY);
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memro-stale-")));
const dir = path.join(home, ".memro"), repo = path.join(home,"checkout");
const env = {HOME:home, USERPROFILE:home, MEMRO_HOME:home, MEMRO_LOCAL_PORT:"0", MEMRO_PROJECT:"shop",
  MEMRO_KEYCHAIN:"off", MEMRO_DISABLE_AUTO_UPDATE:"1", MEMRO_OFFLINE:"1", TMPDIR:home, TEMP:home,
  TMP:home, PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, GIT_CONFIG_NOSYSTEM:"1"};
const options = {env,cwd:repo,encoding:"utf8",timeout:15000};
const git = (...args) => execFileSync("git",args,options);
const config = path.join(dir,"local.json");
const db = path.join(dir,"local-memory.sqlite");
const original = [];
const runCount = process.argv.includes("--measure") ? 200 : 2;
const source = new URL("../../cli/src/mcp-local.js", import.meta.url).href;
const serverSource = new URL("../../cli/src/local.js", import.meta.url).href;

function seed() {
  fs.mkdirSync(dir);
  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(repo,"src"));
  fs.mkdirSync(path.join(repo,".memro"));
  fs.writeFileSync(path.join(repo,".memro","project"),"shop");
  git("init","-q");
  git("config","user.name","Test");
  git("config","user.email","test@example.invalid");
  git("config","core.autocrlf","false");
  fs.writeFileSync(path.join(dir,"credentials.json"), '{"mode":"local"}');
  const store = openLightStore(path.join(dir,"local-memory.json"));
  try {
    const facts = [
      ["file","Use `src/cart.js` for billing."], ["symbol","Keep compileWidget() for now."],
      ["recent","Recent decision in src/cart.js."], ["minor","Low churn in tiny.js."],
      ["once","Review rewrite.js."], ["other","Leave src/cart.jsx alone."],
      ["global","Check src/cart.js.",""], ["foreign","Old src/cart.js.","other"],
      ["old","This still mentions src/cart.js."], ["unrelated","Keep the launch date."],
    ];
    for (const [id, text, project_id="shop"] of facts) {
      const date = id === "recent" ? 3 : 1;
      store.insert({id, content:"fixture "+text, memory_type:"decision", project_id, saved_by:"agent:alice",
        created_at:"2025-01-0"+date+"T12:00:00.000Z"});
    }
    if (runCount > 2) {
      store.db.exec("BEGIN");
      for (let i=0; i<990; i++) store.insert({id:"noise"+i,content:"unrelated note "+i,
        project_id:"shop",created_at:"2025-01-01T00:00:00.000Z"});
      store.db.exec("COMMIT");
    }
    original.push(...store.records());
  } finally { store.close(); }
  fs.copyFileSync(db, path.join(dir,"local-memory.before-blood.sqlite"));
}

function commit(i) {
  const write = (file, lines) => fs.writeFileSync(path.join(repo,file),
    "function "+(file === "src/cart.js" ? "compileWidget" : "other")+"() {\n"+
    ("  return "+i+";\n").repeat(lines)+"}\n");
  write("src/cart.js",7);
  write("tiny.js",1);
  if (i < 2) write("rewrite.js",100);
  git("add","src","tiny.js","rewrite.js");
  const stamp = "2025-01-0"+(i+1)+"T00:00:00Z";
  execFileSync("git",["commit","-qm","change"],{...options,env:{...env,GIT_AUTHOR_DATE:stamp,GIT_COMMITTER_DATE:stamp}});
}

async function start(blood) {
  fs.writeFileSync(config,JSON.stringify({enabled:true,engine:blood ? "blood" : undefined}));
  const p = spawn(blood ? native : process.execPath, blood ? ["--offline"] : ["--input-type=module","-e",
    "import {serve} from "+JSON.stringify(serverSource)+"; await serve({port:0,cloud:null,loadCloud:()=>null})"],
    {cwd:home, env, stdio:"inherit"});
  const done = once(p,"exit");
  const stop = async () => { p.kill("SIGKILL"); await done; };
  try {
    for (let i=0; i<500; ++i) {
      assert.equal(p.exitCode,null);
      let cfg;
      try { cfg = JSON.parse(fs.readFileSync(config)); } catch { /* Node publishes in place */ }
      if (p.pid && cfg?.pid === p.pid) {
        assert.ok(cfg.port > 1024 && cfg.port !== 47817 && cfg.token);
        return stop;
      }
      await wait(10);
    }
    throw Error("server startup timeout");
  } catch (err) { await stop(); throw err; }
}

async function client(kind, extra, fn) {
  const child = spawn(kind === "blood" ? native : process.execPath, kind === "blood" ? ["--mcp"] :
    ["--input-type=module","-e","import {serveMCP} from "+JSON.stringify(source)+";await serveMCP("+JSON.stringify(kind)+")"],
    {env:{...env,...extra},cwd:repo,stdio:["pipe","pipe","inherit"],timeout:45000});
  const done = once(child,"exit");
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({jsonrpc:"2.0",method,params,id:++id})+"\n");
    const answer = JSON.parse((await lines.next()).value);
    assert.equal(answer.id,id);
    assert.ok(!answer.error && !answer.result.isError, JSON.stringify(answer));
    return answer.result;
  }
  try {
    await rpc("ping");
    await fn(async args => {
      const result = await rpc("tools/call",{name:"recall",arguments:{query:"fixture",project_id:"shop",limit:10,...args}});
      return JSON.parse(result.content[0].text);
    }, async args => {
      const result = await rpc("tools/call",{name:"remember",arguments:args});
      return JSON.parse(result.content[0].text);
    });
  } finally { child.stdin.end(); await done; }
}

function verify(rows) {
  assert.equal(rows.length,9);
  for (const row of rows) {
    if (["file","symbol","old"].includes(row.id)) {
      assert.deepEqual(row.staleness,{label:"may be stale",reference:row.id === "symbol" ? "compileWidget()" : "src/cart.js",
        commits:3,changed_lines:42},row.id);
      assert.equal(row.saved_by,"agent:alice");
      assert.equal(row.project_id,"shop");
      assert.equal(row.created_at,"2025-01-01T12:00:00.000Z");
    } else assert.equal(row.staleness,undefined,row.id);
  }
}

async function exercise(kind) {
  let baseline, tight;
  for (const enabled of [false,true]) {
    await client(kind,{MEMRO_STALE:enabled?"1":"0"},async recall => {
      const t = performance.now();
      const found = await recall();
      const first = performance.now()-t;
      if (enabled) {
        verify(found.results);
        const clean = found.results.map(({staleness,...row}) => row);
        assert.deepEqual(clean,baseline.results);
      } else {
        baseline = found;
        assert.ok(found.results.every(r => !r.staleness));
      }
      const times = [];
      for (let i=0; i<runCount; ++i) {
        const start = performance.now();
        const next = await recall();
        times.push(performance.now()-start);
        assert.deepEqual(next,found);
      }
      times.sort((a,b) => a-b);
      const ms = n => +n.toFixed(3);
      console.log(JSON.stringify({kind,enabled,samples:times.length,first:ms(first),
        p50:ms(times[Math.ceil(times.length*.5)-1]),p95:ms(times[Math.ceil(times.length*.95)-1])}));
      if (enabled && runCount > 2) {
        await wait(2050);
        const start = performance.now();
        const same = await recall();
        console.log(JSON.stringify({kind,unchanged_head_ms:ms(performance.now()-start)}));
        assert.deepEqual(same,found);
      }
      const small = await recall({token_budget:130});
      assert.ok(Buffer.byteLength(JSON.stringify(small))<=520);
      if (enabled) assert.deepEqual(small.results.map(r=>r.id),tight);
      else tight = small.results.map(r=>r.id);
      const foreign = await recall({project_id:"other"});
      assert.ok(foreign.results.every(row=>!row.staleness));
    });
  }
  await client(kind,{PATH:home}, async recall => assert.deepEqual(await recall(),baseline));
  await client(kind,{MEMRO_CONTEXT:"1"}, async recall => assert.ok((await recall()).results.every(r=>!r.staleness)));
}

try {
  seed();
  if (runCount > 2) {
    // Fill the bounded history window with unrelated hunks and declarations.
    for (let i=0; i<62; i++) {
      for (let j=0; j<12; j++) fs.writeFileSync(path.join(repo,"noise"+j+".js"),
        "function task"+j+"() {\n"+("  counter += "+i+";\n").repeat(25)+"}\n");
      git("add",".");
      git("commit","-qm","other work");
    }
  }
  for (let i=0; i<4; i++) commit(i);
  for (const kind of ["node","blood"]) {
    const stop = await start(kind === "blood");
    try {
      await exercise(kind);
      if (kind === "node") {
        await client("lite",{}, async recall => verify((await recall()).results));
        const cli = fileURLToPath(new URL("../../cli/bin/memro.js",import.meta.url));
        const text = execFileSync(process.execPath,[cli,"recall","fixture"],options);
        for (const value of ["may be stale","agent:alice","shop","2025-01-01","compileWidget()"]) assert.ok(text.includes(value),text);
      }
    } finally { await stop(); }
  }
  const store = openLightStore(path.join(dir,"local-memory.json"));
  try { assert.deepEqual(store.records(),original); } finally { store.close(); }
  for (const kind of ["node","blood"]) {
    const stop = await start(kind === "blood");
    try {
      if (kind === "node") {
        const cli = fileURLToPath(new URL("../../cli/bin/memro.js",import.meta.url));
        execFileSync(process.execPath,[cli,"remember","cliprovenance"],options);
        await client(kind,{}, async recall => {
          const [row] = (await recall({query:"cliprovenance"})).results;
          assert.equal(row.saved_by,"user");
          assert.equal(row.saved_via,"cli");
        });
      }
      await client(kind,{}, async (recall,remember) => {
        const query = kind+"provenance";
        const {id} = await remember({content:query+" src/cart.js",holder_session:"agent:tester",project_id:"shop"});
        const [row] = (await recall({query})).results;
        assert.equal(row.id,id);
        assert.equal(row.saved_by,"agent:tester");
        assert.equal(row.saved_via,"mcp");
        assert.equal(row.project_id,"shop");
        assert.ok(Number.isFinite(Date.parse(row.created_at)));
        assert.equal(row.staleness,undefined);
        const count = async () => (await recall()).results.find(r=>r.id === "file").staleness.commits;
        const before = await count();
        commit(before+1);
        await wait(2050);
        assert.equal(await count(),before+1);
      });
    } finally { await stop(); }
  }
} finally {
  fs.rmSync(home,{recursive:true,force:true,maxRetries:8});
}
