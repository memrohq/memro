// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Use only isolated test profiles. No credentials or model providers.
import { spawn, execFileSync } from "../../cli/src/child.js";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import { startBlood } from "../../cli/test-support/blood.js";
import { waitForCoordinator } from "../../cli/test-support/coordinator.js";

import { nodeAgent } from "./node-agent.mjs";

const agent = process.env.MEMRO_LOAD_AGENT;
const binary = process.env.MEMRO_BLOOD_TEST_BINARY;
const filter = process.env.LOAD_ENGINE || (binary ? undefined : "node");
assert.ok(!filter || ["node","blood"].includes(filter),"Invalid LOAD_ENGINE");
assert.ok(!process.env.LOAD_COUNT || ["10","30","100"].includes(process.env.LOAD_COUNT),"Invalid LOAD_COUNT");
if (filter!=="node") assert.ok(binary && path.isAbsolute(binary) && fs.statSync(binary).isFile(),"Specify a Blood coordinator");
if (agent) assert.ok(path.isAbsolute(agent) && fs.statSync(agent).isFile());
const driver = agent ? "blood-process" : "node-inline";
const windows = process.platform === "win32";
// Starting PowerShell on every tick would block the inline driver. Read the
// OS high-water mark once outside the timer, while the child is still live.
function peakWorkingSet(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const shell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const bytes = Number(execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command",
    "[System.Diagnostics.Process]::GetProcessById(" + pid + ").PeakWorkingSet64"],
  { encoding: "utf8", timeout: 10000 }));
  assert.ok(Number.isSafeInteger(bytes) && bytes > 0, "Missing Windows working set");
  return Math.ceil(bytes / 1024);
}
const operations = ["claim", "save", "handoff", "take", "recall", "release"];
function percentiles(values) {
  values.sort((a,b) => a-b);
  const ms = p => +(values[Math.ceil(values.length*p)-1]/1e6).toFixed(3);
  return {median:ms(.5), p95:ms(.95)};
}
async function trial(engine, count) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"memro-load-")));
  const dir = path.join(home,".memro");
  const env = { HOME:home, MEMRO_HOME:home, USERPROFILE:home, TEMP:home, TMP:home, TMPDIR:home,
    MEMRO_KEYCHAIN:"off", MEMRO_LOCAL_PORT:"0", MEMRO_OFFLINE:"1", SystemRoot:process.env.SystemRoot };
  const stops = [];
  const launch = (file,args) => {
    const child = spawn(file,args,{cwd:home,env,stdio:["pipe","pipe","inherit"],timeout:60000});
    const exit = once(child,"exit");
    stops.push(async () => { if (child.exitCode===null && !child.signalCode) child.kill("SIGKILL"); await exit; });
    return {child,exit};
  };
  let timer;
  try {
    fs.mkdirSync(dir,{mode:0o700});
    let config, stop;
    if (engine==="blood") {
      config = await startBlood(home,false,stops);
      stop = config.crash;
    } else {
      const file = path.join(dir,"local.json");
      fs.writeFileSync(file,'{"enabled":true}');
      fs.writeFileSync(path.join(dir,"credentials.json"),'{"mode":"local"}');
      const src = new URL("../../cli/src/local.js",import.meta.url).href;
      const {child} = launch(process.execPath,["--input-type=module","-e",
        'import {serve} from '+JSON.stringify(src)+';await serve({port:0,cloud:null,loadCloud:()=>null})']);
      stop = stops.at(-1);
      config = await waitForCoordinator(child, file);
      assert.equal(config.pid,child.pid);
    }
    const {pid,port,token} = config;
    assert.ok(pid && port>=1024 && port<=65535 && port!==47817 && token);
    const clients = Array.from({length:count},() => {
      if (!agent) return null;
      const {child,exit} = launch(agent,[]);
      const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
      return {child,exit,lines};
    });
    if (agent) await Promise.all(clients.map(async c => assert.equal((await c.lines.next()).value,"ready")));
    let peakKiB = 0;
    function sample() {
      const rss = Number(execFileSync("ps",["-o","rss=","-p",String(pid)],{encoding:"utf8"}));
      assert.ok(rss>0);
      peakKiB = Math.max(peakKiB,rss);
    }
    if (!windows) {
      sample();
      timer = setInterval(sample,50);
    }
    const start = performance.now();
    const all = await Promise.all(clients.map(async (client,agent) => {
      if (!client) return nodeAgent({port,token,agent});
      const {child,exit,lines} = client;
      child.stdin.end(JSON.stringify({port,token,agent}));
      const replies = [];
      for await (const line of lines) replies.push(JSON.parse(line));
      const [code,signal] = await exit;
      return {agent,code,signal,id:replies[0],ns:replies[1]};
    }));
    const wallMs = Math.round(performance.now()-start);
    clearInterval(timer);
    if (windows) peakKiB = peakWorkingSet(pid);
    else sample();
    await stop();
    const db = new DatabaseSync(path.join(dir,"local-memory.sqlite"),{readOnly:true});
    let rows;
    try {
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
      rows = db.prepare("SELECT record FROM notes").all().map(r=>JSON.parse(r.record));
    } finally { db.close(); }
    const state = JSON.parse(fs.readFileSync(path.join(dir,"local-state.json"),"utf8"));
    const failed = all.filter(r=>r.code!==0 || r.ns?.length!==operations.length);
    const acknowledged = all.filter(r=>r.id);
    const lost = acknowledged.filter(r=>!rows.some(n=>n.id===r.id && n.content==="sample"+r.agent+"end"));
    const ok = all.filter(r=>!failed.includes(r));
    console.log(JSON.stringify({engine,driver,count,wallMs,peakKiB,acknowledged:acknowledged.length,
      memoryMethod: windows ? "lifetime-peak-working-set" : "sampled-rss",
      persisted:rows.length,lost:lost.length,failed:failed.map(r=>r.code??r.signal),
      leases:state.leases.length,pending:state.handoffs.length,ms:ok.length ?
        Object.fromEntries(operations.map((name,i)=>[name,percentiles(ok.map(r=>r.ns[i]))])) : null}));
    assert.equal(acknowledged.length,count);
    assert.equal(lost.length,0);
    assert.equal(failed.length+state.leases.length+state.handoffs.length,0);
    assert.equal(new Set(rows.map(r=>r.id)).size,count);
    assert.equal(rows.length,count);
  } finally {
    clearInterval(timer);
    await Promise.all(stops.map(stop=>stop()));
    fs.rmSync(home,{recursive:true,force:true,maxRetries:5});
  }
}

for (const count of [10,30,100]) {
  if (process.env.LOAD_COUNT && +process.env.LOAD_COUNT!==count) continue;
  for (const engine of ["node","blood"]) {
    if (!filter || filter===engine) await trial(engine,count);
  }
}
