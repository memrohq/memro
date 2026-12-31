// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

test("doctor works without Node and rejects stale listeners without sending credentials",async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"doctor-"));
  const dir=path.join(home,".memro");
  fs.mkdirSync(dir);
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const token="private".repeat(8);
  const run=async (PATH=process.env.PATH)=>{
    const env={HOME:home,USERPROFILE:home,MEMRO_HOME:home,SystemRoot:process.env.SystemRoot,PATH};
    const {stdout}=await promisify(execFile)(process.env.DOCTOR_BINARY,[],{cwd:home,env,timeout:6000});
    assert.ok(!stdout.includes(token));
    const js=fileURLToPath(new URL("./diagnose.mjs",import.meta.url));
    const node=await promisify(execFile)(process.execPath,[js],{cwd:home,env:{...env,PATH:home},timeout:6000});
    assert.equal(node.stdout.trim().split(/\r?\n/).at(-1),stdout.trim().split(/\r?\n/).at(-1));
    assert.ok(!node.stdout.includes(token));
    return stdout;
  };
  assert.match(await run(home),/Node unavailable.*\nMissing or invalid credentials/);
  fs.writeFileSync(path.join(dir,"credentials.json"),'{"mode":"local"}');
  const file=path.join(dir,"local.json");
  fs.writeFileSync(file,"{");
  assert.match(await run(),/node:sqlite ok\nMissing or invalid local/);
  let valid=false;
  const server=createServer((req,res)=>{
    assert.equal(req.headers.authorization,undefined);
    assert.ok(!req.url.includes(token));
    const nonce=new URL(req.url,"http://localhost").searchParams.get("nonce");
    res.end(JSON.stringify({proof:valid?createHmac("sha256",token).update(nonce).digest("hex"):"wrong"}));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>server.close());
  const {port}=server.address();
  assert.notEqual(port,47817);
  fs.writeFileSync(file,JSON.stringify({port,token,enabled:true}));
  assert.match(await run(),/occupied or stale/);
  valid=true;
  assert.match(await run(home),/Verified offline coordinator/);
  await new Promise(resolve=>server.close(resolve));
  assert.match(await run(),/unreachable or stalled/);
});
