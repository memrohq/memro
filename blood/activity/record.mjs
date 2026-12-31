// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";

// No inverse mapping goes to disk. Each recording starts with fresh aliases.
export function recorder() {
  const ids = new Map();
  const alias = value => {
    if (typeof value!=="string" || !value) throw Error("Invalid grant");
    if (!ids.has(value)) ids.set(value,ids.size+1);
    return ids.get(value);
  };
  return ({leases},now) => {
    if (!Array.isArray(leases)) throw Error("Missing lease array");
    const live=[];
    for (const row of leases) {
      if (!Number.isSafeInteger(row.expires)) throw Error("Invalid expiry");
      if (row.expires>now) live.push({path:alias(row.resource),owner:alias(row.session),grant:alias(row.id)});
    }
    return JSON.stringify(live);
  };
}

export async function capture([flag,dest,duration,...extra]) {
  if (flag!=="--consent" || !dest || extra.length || !/^[1-9]\d{0,3}$/.test(duration??"") || +duration>3600)
    throw Error("Usage: node record.mjs --consent NEW_FILE SECONDS (1–3600)");
  const dir=path.join(process.env.MEMRO_HOME||os.homedir(),".memro");
  const read=name=>{
    const file=path.join(dir,name);
    if (!fs.lstatSync(file).isFile()) throw Error("Expected a regular coordination file");
    try { return JSON.parse(fs.readFileSync(file,"utf8")); }
    catch { throw Error("Unreadable coordination file"); }
  };
  const local=()=>{
    const c=read("credentials.json");
    if (c.mode!=="local" || "local_stack" in c || "api_key" in c || read("local.json").enabled!==true)
      throw Error("Requires an enabled offline profile");
  };
  local();
  const encode=recorder();
  const fd=fs.openSync(dest,"wx",0o600);
  let last, size=0, failure, watcher, timer;
  const abort=new AbortController();
  function sample() {
    try {
      local();
      const frame=encode(read("local-state.json"),Date.now());
      if (last===frame) return;
      size+=frame.length+1;
      if (size>8*1024*1024) throw Error("Recording limit reached");
      fs.writeFileSync(fd,frame+"\n");
      last=frame;
    } catch (err) { failure=err; abort.abort(); }
  }
  try {
    watcher=fs.watch(dir,(_,file)=>{if (!file || file==="local-state.json") sample();});
    watcher.on("error",err=>{failure=err;abort.abort();});
    timer=setInterval(sample,250);
    sample();
    await wait(+duration*1000,undefined,{signal:abort.signal}).catch(err=>{throw failure||err;});
  } finally {
    clearInterval(timer);
    watcher?.close();
    fs.closeSync(fd);
  }
}

if (path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) await capture(process.argv.slice(2));
