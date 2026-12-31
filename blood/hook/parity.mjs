// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { spawn, execFileSync } from "../../cli/src/child.js";
import { startBlood } from "../../cli/test-support/blood.js";
import { stopCoordinator } from "../../cli/test-support/coordinator.js";

test("real hook grants and denies the same edits, including after worker loss", async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"memro-fast-edit-")));
  const dir = path.join(home,".memro");
  const stops = [];
  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
    fs.rmSync(home,{recursive:true,force:true,maxRetries:10});
  });
  fs.mkdirSync(dir);
  const {port, token} = await startBlood(home,false,stops);
  assert.ok(port > 0 && port !== 47817);
  const env = {HOME:home,USERPROFILE:home,MEMRO_HOME:home,MEMRO_LOCAL_PORT:String(port),MEMRO_KEYCHAIN:"off",
    MEMRO_HOOK_WAIT_SECONDS:"0",PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TMP:home,TEMP:home};
  const here = name => fileURLToPath(new URL(name,import.meta.url));
  const nativeWorker = process.platform !== "win32";
  const worker = nativeWorker && spawn(process.execPath,[here("worker.mjs")],{cwd:home,env,stdio:["ignore","pipe","inherit","ipc"]});
  const timings = [];
  if (worker) worker.on("message", m=>timings.push(m.policyMs));
  const stop = () => worker && stopCoordinator(worker);
  stops.push(stop);
  if (worker) await Promise.race([once(worker.stdout,"data"),once(worker,"exit").then(()=>{throw Error("worker terminated")})]);
  const binary = here(process.platform==="win32"?"fast-hook.exe":"fast-hook");
  let warm = nativeWorker;
  const run = (native, session, name="demo.txt") => {
    const input = JSON.stringify({session_id:session,hook_event_name:"PreToolUse",tool_name:"Edit",
      cwd:home,tool_input:{file_path:path.join(home,name),old_string:"synthetic",new_string:"sample"}});
    return execFileSync(native?binary:process.execPath,native?[]:[here("../../cli/src/hook.js"),"claude-code"],
      {input,env:native && warm ? {...env,PATH:home} : env,cwd:home,encoding:"utf8",timeout:10000});
  };
  const a = "11111111-1111-4111-8111-111111111111";
  const b = "22222222-2222-4222-8222-222222222222";
  assert.equal(run(true,a),"");
  const active = async () => (await (await fetch("http://127.0.0.1:"+port+"/coordination/active",{headers:{Authorization:"Bearer "+token}})).json()).claims;
  assert.ok((await active()).some(c=>c.resource.endsWith("demo.txt")));
  const deny = out=>JSON.parse(out).hookSpecificOutput.permissionDecision;
  assert.equal(deny(run(false,b)),"deny");
  assert.equal(deny(run(true,b)),"deny");
  assert.equal(run(true,a),"");
  if (process.env.MEMRO_HOOK_BENCH) {
    for (const native of [false,true]) {
      const times = Array.from({length:30},()=>{
        const start = performance.now();
        assert.equal(run(native,a),"");
        return performance.now()-start;
      });
      if (native) {
        for (let i=0;timings.length<33 && i<100;i++) await new Promise(r=>setTimeout(r,10));
        assert.equal(timings.length,33);
        const overhead = times.map((x,i)=>x-timings[i+3]).sort((x,y)=>x-y);
        console.log({overhead:overhead[14],p95:overhead[28]});
      }
      times.sort((x,y)=>x-y);
      console.log({native, median:times[14],p95:times[28]});
    }
  }
  if (worker) for (let i=0;timings.length<3 && i<100;i++) await new Promise(r=>setTimeout(r,10));
  if (worker) assert.ok(timings.length>=3,"expected the native transport to reach the worker");
  // Malformed events compare the standard hook with its accelerated entry point.
  // The separate, Node-free --hook contract must deny unconfirmed edits.
  const invoke = (exe, args, input, settings=env) => execFileSync(exe, args, {
    input, env:settings, cwd:home, encoding:"utf8", timeout:10000,
  }).trim();
  const node = input => invoke(process.execPath, [here("../../cli/src/hook.js"), "claude-code"], input);
  const event = {hook_event_name:"PreToolUse", cwd:home, session_id:a, tool_name:"Edit"};
  const decision = reply => reply ? deny(reply) : "allow";
  const standalone = {...env, MEMRO_WORKSPACE:home, PATH:home};
  const standaloneDecision = input => decision(invoke(process.env.MEMRO_BLOOD_TEST_BINARY, ["--hook"], input, standalone));
  for (const input of ["{", "null", "[]", "{}", ...[undefined, null, {}, {file_path:""}].map(
    tool_input => JSON.stringify({...event, tool_input}))]) {
    assert.equal(invoke(binary, [], input), node(input), input);
    assert.equal(standaloneDecision(input), "deny", input);
  }
  for (const tool_name of ["Edit", "Write", "MultiEdit"]) {
    for (const session_id of [a,b]) {
      for (const file_path of ["demo.txt", path.join(home, "demo.txt")]) {
        const input = JSON.stringify({...event, session_id, tool_name, tool_input:{file_path}});
        const reference = decision(node(input));
        assert.equal(reference, session_id === a ? "allow" : "deny");
        assert.equal(decision(invoke(binary, [], input, nativeWorker ? {...env,PATH:home} : env)), reference, input);
        assert.equal(standaloneDecision(input), reference, input);
      }
    }
  }
  await stop();
  stops.pop();
  warm = false;
  assert.equal(deny(run(true,b)),"deny");
  assert.equal(run(true,b,"independent.txt"),"");
  assert.ok((await active()).some(c=>c.resource.endsWith("independent.txt")));
});
