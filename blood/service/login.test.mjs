// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { plan, apply } from "./login.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

for (const platform of ["darwin","linux","win32"]) test(platform+" explicit registration", t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"user & ' % $ test-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const def=install=>plan(platform,home,"/some node",home+"/login.mjs",install);
  const commands=[];
  const record=(bin,args)=>commands.push([bin,...args].join(" "));
  const {file,data}=def(true);
  apply(def(true),true,record);
  if (file) {
    assert.throws(()=>apply(def(true),true,record));
    if (platform==="darwin" && process.platform==="darwin") execFileSync("/usr/bin/plutil",["-lint",file]);
    fs.appendFileSync(file,"foreign");
    assert.throws(()=>apply(def(false),false,record));
    fs.writeFileSync(file,data);
  }
  apply(def(false),false,record);
  if (file) assert.ok(!fs.existsSync(file));
  if (platform==="linux") {
    assert.match(data,/%% \$\$/);
    assert.match(commands.join("\n"),/--user enable.*\n.*--user disable/);
    assert.throws(()=>apply(def(true),true,()=>{throw Error("unavailable")}));
    assert.ok(!fs.existsSync(file));
  }
  if (platform==="win32") {
    assert.match(commands[0],/-RunLevel Limited/);
    assert.match(commands[1],/Unregister-ScheduledTask/);
  }
});
