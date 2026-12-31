// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Opt-in, one checkout, one event at a time. This process runs the actual
// Node policy. It does not interpret or synthesize an allow decision.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { memroHome } from "../../cli/src/home.js";
import { run, loadConfig, flushReports, prepareLocalHook } from "../../cli/src/hook.js";

const dir = path.join(memroHome(), ".memro");
const file = path.join(dir, "fast-hook.json");
const key = randomBytes(32);
const cwd = process.cwd();
const used = new Map();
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
const server = http.createServer(async (req,res) => {
  const refuse = () => { res.writeHead(409); res.end(); };
  const match = /^\/edit\/([a-f0-9]{24})\/(\d{13})\/(\d{1,10})$/.exec(req.url);
  if (!match || req.method !== "POST" || busy || !(Number(req.headers["content-length"]) <= 2097184)) return refuse();
  const [,id,stamp,parent] = match;
  let input;
  try {
    let hex = "";
    for await (const part of req) hex += part;
    if (Math.abs(Date.now()-Number(stamp)) > 30000 || used.has(id)) return refuse();
    const sealed = Buffer.from(hex,"hex");
    const cipher = createDecipheriv("aes-256-gcm",key,Buffer.from(id,"hex"));
    cipher.setAAD(Buffer.from([id,stamp,parent].join("/")));
    cipher.setAuthTag(sealed.subarray(-16));
    input = JSON.parse(Buffer.concat([cipher.update(sealed.subarray(0,-16)),cipher.final()]).toString());
    if (busy || input.cwd !== cwd || input.hook_event_name !== "PreToolUse" ||
        !["Edit","Write","MultiEdit","NotebookEdit"].includes(input.tool_name) ||
        !input.session_id || !offline()) return refuse();
  } catch { return refuse(); }
  busy = true;
  for (const [seen,until] of used) if (until < Date.now()) used.delete(seen);
  used.set(id, Date.now()+60000);
  try {
    const start = performance.now();
    prepareLocalHook(Number(parent));
    input.memro_event_at_ms ??= Number(stamp);
    const config = loadConfig();
    if (!config?.localOnly) return refuse();
    const result = await run(input,config,"claude-code");
    await flushReports();
    process.send?.({policyMs: performance.now()-start});
    const output = result ? JSON.stringify(result) : "";
    const mac = createHmac("sha256", key).update("reply/"+id+"/"+output).digest("hex");
    res.writeHead(200, {"Content-Type":"application/json"});
    res.end(JSON.stringify({output,mac}));
  } catch { refuse(); }
  finally { busy = false; }
});
server.requestTimeout = 5000;
server.listen(0,"127.0.0.1",()=>{
  const { port } = server.address();
  if (port === 47817) throw Error("Reserved port");
  const config = JSON.stringify({port, cwd, key:key.toString("hex")});
  fs.writeFileSync(file,config,{flag:"wx",mode:0o600});
  process.on("exit",()=>{ try { if (fs.readFileSync(file,"utf8") === config) fs.unlinkSync(file); } catch {} });
  for (const sig of ["SIGINT","SIGTERM"]) process.on(sig,()=>server.close(()=>process.exit()));
  console.log("Ready");
});
