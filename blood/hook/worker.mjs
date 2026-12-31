// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Opt-in, one checkout, one event at a time. This process runs the actual
// Node policy. It does not interpret or synthesize an allow decision.
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { memroHome } from "../../cli/src/home.js";
import { run, loadConfig, flushReports, prepareLocalHook } from "../../cli/src/hook.js";

const dir = path.join(memroHome(), ".memro");
const file = path.join(dir, "fast-hook.json");
const cwd = process.cwd();
let busy = false;
process.env.GIT_OPTIONAL_LOCKS ??= "0";

function offline() {
  const read = name => JSON.parse(fs.readFileSync(path.join(dir,name), "utf8"));
  const c = read("credentials.json");
  const local = read("local.json");
  return c.mode === "local" && !("api_key" in c) && !c.local_stack && local.enabled === true &&
    Number.isInteger(local.port) && local.port > 1023 && local.port !== 47817 &&
    !["MEMRO_API_KEY","MEMRO_API_URL","MEMRO_TASK_ID","MEMRO_ATTEMPT_ID","MEMRO_SESSION_ID","GIT_DIR","GIT_WORK_TREE"].some(k=>process.env[k]);
}
if (!offline()) throw Error("Start a dedicated offline coordinator first.");
// The directory is private and short enough for Darwin's sockaddr_un.
// The descriptor lives in the profile, never in the watched checkout.
if (process.platform === "win32") throw Error("Use the standard hook on Windows.");
const privateDir = fs.mkdtempSync("/tmp/memro-hook-");
fs.chmodSync(privateDir,0o700);
const socket = path.join(privateDir,"edit.sock");
const config = JSON.stringify({socket,cwd,pid:process.pid,uid:process.getuid()});
const server = net.createServer({allowHalfOpen:true},async conn=>{
  conn.on("error",()=>conn.destroy());
  conn.setTimeout(96000,()=>conn.destroy());
  if (busy) return conn.end();
  busy = true;
  try {
    const chunks = [];
    let size = 0;
    await new Promise((resolve,reject)=>{
      conn.on("data",chunk=>{
        if ((size+=chunk.length)>1048640) conn.destroy();
        else chunks.push(chunk);
      });
      conn.once("end",resolve);
      conn.once("close",reject);
    });
    const raw = Buffer.concat(chunks).toString();
    const split = raw.indexOf("\n");
    const match = /^(\d{13})\/(\d{1,10})$/.exec(raw.slice(0,split));
    if (!match || Math.abs(Date.now()-Number(match[1]))>30000) return conn.end();
    const input = JSON.parse(raw.slice(split+1));
    if (input.cwd !== cwd || input.hook_event_name !== "PreToolUse" ||
        !["Edit","Write","MultiEdit","NotebookEdit"].includes(input.tool_name) ||
        !input.session_id || !offline()) return conn.end();
    const start = performance.now();
    prepareLocalHook(Number(match[2]));
    input.memro_event_at_ms ??= Number(match[1]);
    const settings = loadConfig();
    if (!settings?.localOnly) return conn.end();
    const result = await run(input,settings,"claude-code");
    await flushReports();
    process.send?.({policyMs:performance.now()-start});
    conn.end(JSON.stringify({output:result ? JSON.stringify(result) : ""}));
  } catch { conn.destroy(); }
  finally { busy = false; }
});
process.on("exit",()=>{
  try { if (fs.readFileSync(file,"utf8") === config) fs.unlinkSync(file); } catch {}
  fs.rmSync(privateDir,{recursive:true,force:true});
});
server.listen(socket,()=>{
  fs.writeFileSync(file,config,{flag:"wx",mode:0o600});
  for (const sig of ["SIGINT","SIGTERM"]) process.on(sig,()=>server.close(()=>process.exit()));
  console.log("Ready");
});
