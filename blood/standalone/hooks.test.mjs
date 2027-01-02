// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


import { fixture } from "./fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

test("standalone hook recognizes the local holder without hostname environment variables", async t => {
  const { home, env, run, start, request } = fixture(t);
  delete env.HOSTNAME;
  delete env.COMPUTERNAME;
  env.MEMRO_REPO = "shop";
  run(["--init"]);
  await start();
  const session_id = "codex:owner";
  await request("claim", { session_id, resource: "agents/" + session_id, status: { tool: "Codex", machine: os.hostname() } });
  await request("claim", { session_id, resource: "shop/cart.js" });
  const input = { session_id: "22222222", cwd: home, hook_event_name: "PreToolUse",
    tool_name: "Edit", tool_input: { file_path: "cart.js", new_string: "cart()" } };
  const block = JSON.parse(run(["--hook"], JSON.stringify(input))).hookSpecificOutput;
  assert.equal(block.permissionDecision, "deny");
  assert.match(block.permissionDecisionReason, /Codex holds shop\/cart\.js .*codex:owner/);
});

test("native Claude hooks guard edits, warn about Git, and wake only an opted-in idle window",async t=>{
  const {home,env,run,call,start,request}=fixture(t);
  run(["--init"]);
  await start();
  const base=path.join(home,"workspace");
  fs.mkdirSync(base);
  env.MEMRO_WORKSPACE=base;
  env.MEMRO_REPO="shop";
  const rule="Never use `obsolete`, use current instead";
  for(let n=0;n<2;n++) run(["rule","add",rule]);
  const rules=path.join(base,".memro","rules.md");
  fs.writeFileSync(rules,"# Header\n\n- "+rule+"\n");
  const who="claude-code:11111111";
  const hook=(event,other={})=>{
    const output=run(["--hook"],JSON.stringify({session_id:"11111111",cwd:base,hook_event_name:event,...other}));
    return output?JSON.parse(output):{};
  };
  assert.ok(hook("SessionStart").hookSpecificOutput.additionalContext.includes(rule));
  assert.equal(hook("UserPromptSubmit").hookSpecificOutput.additionalContext.split(rule).length,2);
  const edit={tool_name:"Edit",tool_input:{file_path:"one",new_string:"obsolete()"}};
  assert.ok(hook("PreToolUse",edit).hookSpecificOutput.additionalContext.includes(rule));
  assert.match(hook("PreToolUse",edit).hookSpecificOutput.additionalContext,/rules\.md:3\b/);
  const denial=hook("PreToolUse",{...edit,session_id:"22222222"}).hookSpecificOutput;
  assert.equal(denial.permissionDecision,"deny");
  assert.match(denial.permissionDecisionReason,/memro-blood holds shop\/one .*claude-code:11111111.*expires/);
  const shell=command=>hook("PreToolUse",{tool_name:"Bash",tool_input:{command}});
  await request("claim",{resource:"shop/two",session_id:"bob",repo_id:"shop"});
  assert.match(shell("git reset --hard").hookSpecificOutput.additionalContext,/another session/);
  assert.deepEqual(shell("git status"),{});
  hook("PermissionRequest");
  const live=async()=> (await request("active")).claims.filter(c=>c.session_id===who && !c.released_at);
  assert.equal((await live()).find(c=>c.resource==="agents/"+who).status.state,"waiting");
  call("send",who,"PRIVATE INBOX DATA");
  assert.deepEqual(hook("Stop"),{});
  env.MEMRO_WAKE_SECONDS="1";
  const wake=hook("Stop");
  assert.equal(wake.decision,"block");
  assert.ok(!JSON.stringify(wake).includes("PRIVATE"));
  assert.deepEqual(hook("Stop"),{});
  call("send",who,"next");
  assert.deepEqual(hook("Stop",{stop_hook_active:true}),{});
  hook("SessionEnd");
  assert.deepEqual(await live(),[]);
  assert.ok((await request("active")).claims.some(c=>c.resource==="shop/two"));
});
