// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createHmac, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "./child.js";
import { addRules } from "./hook.js";

const owner = "planner:11111111", editor = "claude-code:22222222";
const summary = "Keep the cart total at 2.";
const initial = "// Cart\n";
function check(ok, step) {
  if (!ok) throw Error("The tour stopped at "+step+". No project files were changed.");
}

async function ready(child, dir) {
  for (let i=0; i<400; i++) {
    check(child.exitCode === null && !child.signalCode, "coordinator startup");
    await delay(15);
    let cfg;
    try { cfg = JSON.parse(fs.readFileSync(path.join(dir,"local.json"))); }
    catch { continue; } // Node publishes settings in place.
    const {pid, port, token} = cfg;
    if (!child.pid || pid !== child.pid) continue;
    check(Number.isInteger(port) && port>1023 && port<=65535 && port!==47817 && token, "test port");
    const url = "http://127.0.0.1:"+port;
    const nonce = randomBytes(24).toString("hex");
    const res = await fetch(url+"/health?nonce="+nonce,{redirect:"error",signal:AbortSignal.timeout(3000)});
    check(res.ok && (await res.json()).proof === createHmac("sha256",token).update(nonce).digest("hex"),"local identity");
    return async (route, body) => {
      const response = await fetch(url+"/coordination/"+route, {method:body ? "POST" : "GET",
        headers:{authorization:"Bearer "+token,"content-type":"application/json"},
        body:JSON.stringify(body), redirect:"error",signal:AbortSignal.timeout(3000)});
      check(response.ok,route);
      return response.json();
    };
  }
  check(false,"coordinator startup");
}

export async function tour() {
  const started = performance.now();
  const lines = createInterface({input:process.stdin, crlfDelay:Infinity});
  const input = lines[Symbol.asyncIterator]();
  const ask = async prompt => {
    console.log(prompt);
    return (await input.next()).value?.trim().toLowerCase();
  };
  const stop = () => console.log("Tour stopped. Your workspace is unchanged.");
  let home, server, closed;
  try {
    console.log("Pass a file between two tools · private practice workspace");
    console.log("The MCP planner owns cart.js. A sample editor uses the edit hook to change var total = 2;");
    const choice = await ask("Choose a rule for cart.js. Press Enter for const, type let for let, or q to quit.");
    if (!["","const","let"].includes(choice)) return stop();
    const rule = "Never use `var`, use `"+(choice || "const")+"` instead.";
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"memro-tour-")));
    const dir = path.join(home,".memro"), cwd = path.join(home,"shop");
    fs.mkdirSync(dir,{mode:0o700});
    fs.mkdirSync(cwd);
    // Confine rulesFile even if the system temp directory is inside a repo.
    fs.mkdirSync(path.join(cwd,".git"));
    fs.writeFileSync(path.join(dir,"credentials.json"),'{"mode":"local"}');
    fs.writeFileSync(path.join(dir,"local.json"),'{"enabled":true}');
    const file = path.join(cwd,"cart.js"), resource = file.replaceAll("\\","/");
    fs.writeFileSync(file,initial,{flag:"wx"});
    const env = {HOME:home,USERPROFILE:home,MEMRO_HOME:home,TMPDIR:home,TEMP:home,TMP:home,
      MEMRO_KEYCHAIN:"off",MEMRO_LOCAL_PORT:"0",MEMRO_HOOK_WAIT_SECONDS:"0",MEMRO_DISABLE_AUTO_UPDATE:"1",
      PATH:home,SystemRoot:process.env.SystemRoot};
    const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
    const hook = fileURLToPath(new URL("./hook.js",import.meta.url));
    const local = new URL("./local.js",import.meta.url).href;
    server = spawn(process.execPath,["--input-type=module","-e","import {serve} from "+JSON.stringify(local)+
      ";process.stdin.resume();process.stdin.once('end',()=>process.exit(0));await serve({port:0,cloud:null,loadCloud:()=>null})"],
      {cwd, env, stdio:["pipe","ignore","ignore"]});
    closed = once(server,"exit");
    const call = await ready(server,dir);
    const run = (args, body) => {
      const text = execFileSync(process.execPath,args,{cwd,env,input:JSON.stringify(body)+"\n",encoding:"utf8",timeout:8000});
      return text.trim() ? JSON.parse(text) : {};
    };
    const mcp = (name,args) => {
      const {result} = run([cli,"mcp"],{jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}});
      check(result && !result.isError,name);
      return JSON.parse(result.content[0].text);
    };
    const probe = (event, extra) => run([hook,"claude-code"],{
      cwd,session_id:"22222222",hook_event_name:event,...extra}).hookSpecificOutput;
    const holding = async (session, lease) => (await call("active")).claims.some(c =>
      c.resource === resource && c.session_id === session && c.lease_id === lease);
    addRules(cwd,[rule]);
    const decision = "The sample cart starts with 2 items.";
    const saved = mcp("remember",{ content:decision, project_id:"shop", holder_session:owner });
    check(saved.id,"saving the cart decision");
    const first = mcp("claim_task",{holder_session:owner,resource,intent:"Review cart.js"});
    check(first.granted && first.lease_id && await holding(owner,first.lease_id),"planner claim");
    console.log("1/4  Planner saved a cart decision and claimed cart.js. "+rule);

    // Each MCP invocation runs in a new process. Only use the exact practice
    // decision we just saved. Other recalled prose cannot become an edit.
    const recalled = mcp("recall",{query:"sample cart items", project_id:"shop",limit:1}).results?.[0];
    check(recalled?.id === saved.id && recalled.content === decision,"recalling the cart decision");
    console.log("Editor recalled from shop → "+recalled.content);
    const total = recalled.content.match(/with (\d+) items\.$/)?.[1];
    check(total,"reading the cart total");
    const context = probe("UserPromptSubmit",{prompt:"Set the cart total to "+total+"."})?.additionalContext || "";
    const keyword = context.match(/Never use `var`, use `(const|let)` instead\./)?.[1];
    check(keyword && context.includes(rule),"rule delivery");
    const proposed = keyword+" total = "+total+";";
    console.log("2/4  Editor applied the rule. Proposed edit → "+proposed);
    const edit = {tool_name:"Edit",tool_input:{file_path:file,old_string:initial,new_string:initial+proposed+"\n"}};
    check(probe("PreToolUse",edit)?.permissionDecision === "deny" &&
      await holding(owner,first.lease_id) && fs.readFileSync(file,"utf8") === initial,"wait");
    console.log("3/4  Editor is waiting. Planner still holds cart.js. No edit was written.");
    if (await ask("Press Enter to hand off cart.js, or q to quit.") !== "") return stop();
    check((await call("handoff",{resource,session_id:owner,lease_id:first.lease_id,summary})).handed_off,"handoff");
    const next = mcp("claim_task",{holder_session:editor,resource,intent:"Apply the edit"});
    check(next.granted && next.lease_id && next.lease_id !== first.lease_id && next.handoff_id &&
      next.handoff_from === owner && next.handoff_summary === summary,"handoff receipt");
    check(probe("PreToolUse",edit)?.permissionDecision !== "deny" && await holding(editor,next.lease_id) &&
      fs.readFileSync(file,"utf8") === initial,"retry");
    fs.writeFileSync(file,edit.tool_input.new_string);
    check(fs.readFileSync(file,"utf8") === edit.tool_input.new_string,"read back");
    const done = mcp("release_task",{resource,holder_session:editor,lease_id:next.lease_id,handoff_id:next.handoff_id});
    check(done.released && !(await call("active")).claims.some(c=>c.resource === resource),"release");
    console.log("4/4  Editor resumed and saved cart.js → "+proposed+" File released.");
    console.log("Handoff complete in "+Math.round(performance.now()-started)+" ms. Only the practice file changed.");
    await ask("Press Enter to remove the practice workspace.");
  } finally {
    lines.close();
    if (server && server.exitCode === null && !server.signalCode) server.kill("SIGKILL");
    if (closed) await closed;
    if (home) fs.rmSync(home,{recursive:true,force:true,maxRetries:10});
  }
}
