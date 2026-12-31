// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { ensureBackup } from "../../cli/src/local-fast.js";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";

test("one binary bootstraps, serves MCP and protects file edits with no Node on PATH", {timeout:45000},async t=>{
  const bin = process.env.MEMRO_BLOOD_TEST_BINARY;
  assert.ok(path.isAbsolute(bin));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"memro-one-")));
  const dir = path.join(home,".memro");
  const env = {HOME:home,USERPROFILE:home,MEMRO_HOME:home,MEMRO_LOCAL_PORT:"0",MEMRO_WORKSPACE:home,
    MEMRO_PROJECT:"p",PATH:home,SystemRoot:process.env.SystemRoot,TEMP:home,TMP:home};
  const run = (cmd,input="")=>execFileSync(bin,[cmd],{env,cwd:home,input,encoding:"utf8",timeout:9000});
  let server;
  t.after(async()=>{
    if(server && server.exitCode===null && !server.signalCode) {
      const gone = once(server,"exit");
      server.kill("SIGKILL");
      await gone;
    }
    fs.rmSync(home,{recursive:true,force:true,maxRetries:10});
  });
  run("--init");
  assert.throws(()=>run("--init"));
  const file = path.join(dir,"local-memory.sqlite");
  const backup = path.join(dir,"local-memory.initial.sqlite");
  assert.deepEqual(fs.readFileSync(file),fs.readFileSync(backup));
  server = spawn(bin,["--offline"],{cwd:home,env,stdio:"inherit"});
  const config = ()=>JSON.parse(fs.readFileSync(path.join(dir,"local.json")));
  for(let i=0;i<300 && config().pid!==server.pid;i++) await wait(20);
  assert.equal(config().pid,server.pid);
  assert.ok(config().port>0 && config().port!==47817);
  assert.throws(()=>run("--offline"),e=>e.status===3);
  const tool=(name,args={})=>({method:"tools/call",params:{name,arguments:args}});
  const session={holder_session:"alice",resource:"shared"};
  const lines = [{method:"initialize",params:{protocolVersion:"2025-03-26"}},{method:"tools/list"},
    tool("remember",{content:"Synthetic unicorn"}),tool("recall",{query:"unicorn"}),
    tool("recall",{query:"unicorn",project_id:"q"}),tool("claim_task",{...session,intent:"work"}),
    tool("get_active_work"),tool("release_task",session),tool("get_active_work"),
    tool("remember",{content:"invalid",extra:"unexpected"}),tool("recall",{query:"test",limit:0}),
    tool("claim_task",{intent:"no resource"})];
  const out = run("--mcp",lines.map((q,id)=>JSON.stringify({jsonrpc:"2.0",id,...q})).join("\n")+"\n").trim().split("\n").map(x=>JSON.parse(x));
  assert.deepEqual(out.map(x=>x.id),lines.map((_,i)=>i));
  assert.equal(out[0].result.protocolVersion,"2025-03-26");
  assert.equal(out[1].result.tools.length,5);
  const data=i=>JSON.parse(out[i].result.content[0].text);
  assert.ok(data(2).id);
  assert.equal(data(3).results[0].id,data(2).id);
  assert.deepEqual(data(4).results,[]);
  assert.ok(data(5).granted);
  assert.equal(data(6).claims[0].session_id,"alice");
  assert.ok(data(7).released);
  assert.deepEqual(data(8).claims,[]);
  for (const row of out.slice(9)) assert.equal(row.result.isError,true);
  const edit=(session_id,file_path="one.txt")=>run("--hook",JSON.stringify({
    session_id,cwd:home,hook_event_name:"PreToolUse",tool_name:"Edit",tool_input:{file_path}
  }));
  assert.equal(edit("11111111"),"");
  assert.equal(edit("11111111",path.join(home,"one.txt")),"");
  for(const attempt of [edit("22222222"),edit("11111111","../unsafe")])
    assert.equal(JSON.parse(attempt).hookSpecificOutput.permissionDecision,"deny");
  for(const f of [file,backup]) {
    const db=new DatabaseSync(f,{readOnly:true});
    try {
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notes").get().n,f===file?1:0);
    } finally {db.close();}
    assert.equal(execFileSync("sqlite3",[f,"PRAGMA integrity_check"],{encoding:"utf8"}).trim(),"ok");
  }
  const exit=once(server,"exit");
  server.kill("SIGKILL");
  await exit;
  // Node later creates its own identity-bound snapshot. It must never
  // misidentify the standalone bootstrap backup as a broken receipt.
  const snapshot=await ensureBackup(file);
  assert.notEqual(snapshot,backup);
  assert.equal(await ensureBackup(file),snapshot);
  assert.ok(fs.existsSync(backup));
});

// Keep the corpus deterministic and bounded. These calls exercise only
// protocol handling and validation, without starting a coordinator.
test("Node and Blood agree on JSON-RPC framing and validation", {timeout:30000}, t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memro-rpc-")));
  t.after(() => fs.rmSync(home, {recursive:true, force:true, maxRetries:10}));
  const env = { HOME:home, USERPROFILE:home, MEMRO_HOME:home, MEMRO_LOCAL_PORT:"0",
    MEMRO_KEYCHAIN:"off", PATH:home, SystemRoot:process.env.SystemRoot, TMPDIR:home, TEMP:home, TMP:home };
  const lines = ["{", "null", "[]", "{}"];
  const request = (id, method, params) => ({jsonrpc:"2.0", id, method, params});
  const tool = (name, args) => ({name, arguments:args});
  const badTools = [
    null, {}, tool("unknown", {}), tool("recall", []), tool("remember", {}),
    tool("claim_task", {resource:"demo"}), tool("remember", {content:" "}),
    tool("recall", {query:"demo", limit:0}), tool("recall", {query:"demo", token_budget:15}),
    tool("claim_task", {resource:"demo", intent:"test", ttl:7201}),
    tool("release_task", {resource:"demo", handoff_id:"test"}),
    tool("get_active_work", {extra:true}), tool("remember", null),
    tool("recall", {query:false}), tool("get_active_work", {'field"名':true}),
  ];
  const ids = [undefined, null, 0, 37, "request-水"];
  for (const id of ids) {
    for (const version of [undefined, null, "1.0", "2.0"]) {
      for (const method of [undefined, false, "ping", "unknown"]) {
        lines.push(JSON.stringify({jsonrpc:version, id, method}));
      }
    }
    for (const protocolVersion of ["2024-11-05", "2025-03-26", "2025-06-18", "unknown"]) {
      lines.push(JSON.stringify(request(id, "initialize", {protocolVersion})));
    }
    for (const params of badTools) lines.push(JSON.stringify(request(id, "tools/call", params)));
  }
  // A healthy stream must also answer a final request without a trailing LF.
  lines.push(JSON.stringify(request("last", "ping")));
  // Reproducible stream fuzzing. Vary separators and insignificant whitespace
  // independently of the request fields, keeping the final probe at EOF.
  let seed = 695;
  const pick = values => values[(seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % values.length];
  const input = lines.map((line, i) => pick(["", " ", "\t"]) + line +
    (i === lines.length - 1 ? "" : pick(["\n", "\r", "\r\n"]))).join("");
  const run = (bin, args) => execFileSync(bin, args, {cwd:home, env, input, timeout:10000,
    encoding:"utf8"}).trimEnd().split("\n").map(line => JSON.parse(line));
  const node = run(process.execPath, ["--input-type=module", "-e",
    'await (await import(process.argv[1])).serveMCP()', new URL("../../cli/src/mcp-local.js", import.meta.url).href]);
  const blood = run(process.env.MEMRO_BLOOD_TEST_BINARY, ["--mcp"]);
  assert.deepEqual(node.at(-1), {jsonrpc:"2.0", id:"last", result:{}});
  assert.equal(blood.length, node.length, "reply count including notification suppression");
  for (let i=0; i<node.length; i++) assert.deepEqual(blood[i], node[i], "reply " + i);
});
