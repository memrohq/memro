// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { createHmac,randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

async function runtime() {
  const [major,minor]=process.versions.node.split(".").map(Number);
  const advice=major>22 || major===22 && minor>=13 ? "" : " (upgrade to 22.13+)";
  let sqlite=false;
  try {
    const {DatabaseSync}=await import("node:sqlite");
    const db=new DatabaseSync(":memory:");
    try { sqlite=db.prepare("select 1 as n").get().n===1; }
    finally { db.close(); }
  } catch { /* report availability independently of the local listener */ }
  return "Node "+process.versions.node+advice+" | node:sqlite "+
    (sqlite?"ok":"unavailable. Install Node with built-in SQLite");
}

async function coordinator() {
  const dir=path.join(process.env.MEMRO_HOME || os.homedir(),".memro");
  const read=file=>JSON.parse(fs.readFileSync(path.join(dir,file),"utf8"));
  let creds,cfg;
  try { creds=read("credentials.json"); } catch { return "Missing or invalid credentials.json"; }
  if (creds?.mode!=="local" || "api_key" in creds || "local_stack" in creds) return "Not a local offline profile";
  try { cfg=read("local.json"); } catch { return "Missing or invalid local.json"; }
  if (cfg?.enabled!==true) return "Offline coordination disabled or invalid enabled flag";
  const {port,token}=cfg;
  if (!("port" in cfg)) return "Missing port";
  if (!Number.isSafeInteger(port) || port<0) return "Invalid port";
  if (port===47817 || port<1024 || port>65535) return "Port outside diagnostic range";
  if (!("token" in cfg)) return "Missing token";
  if (typeof token!=="string" || Buffer.byteLength(token)<32) return "Invalid token";
  const nonce=randomUUID();
  const bad="Port "+port+" occupied or stale credentials. Check local status before restarting";
  try {
    const response=await fetch("http://127.0.0.1:"+port+"/health?nonce="+nonce,
      {redirect:"manual",signal:AbortSignal.timeout(1200)});
    if (response.status!==200) return bad;
    const health=await response.json().catch(()=>null);
    if (health?.proof!==createHmac("sha256",token).update(nonce).digest("hex")) return bad;
    return "Verified offline coordinator on port "+port;
  } catch { return "Port "+port+" unreachable or stalled. Check the coordinator"; }
}
console.log(await runtime());
console.log(await coordinator());
