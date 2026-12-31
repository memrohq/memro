// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


import { ensureBackup } from "../../cli/src/local-fast.js";
import { fixture } from "./fixture.mjs";
import { DatabaseSync } from "node:sqlite";
import { openLightStore, acquireWriter } from "../../cli/src/light-store.js";
import { execFileSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

function rows(file) {
  const sql="SELECT seq,hex(record),exported FROM notes ORDER BY seq;SELECT seq,model,version,dims,status,hex(embedding) FROM vectors;SELECT digest FROM imports";
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
    const lines=sql.split(";").flatMap(q=>db.prepare(q).all().map(r=>Object.values(r).join("|")));
    assert.deepEqual(execFileSync("sqlite3",["-readonly",file,"PRAGMA integrity_check;"+sql],{encoding:"utf8"}).trim().split(/\r?\n/),["ok",...lines]);
    return lines;
  } finally { db.close(); }
}
test("Node SQLite to native and back, lock refusal, recovery and tamper checks",async t=>{
  const {home,dir,cfg,start,stop,run}=fixture(t);
  fs.mkdirSync(dir);
  const json=(name,value)=>fs.writeFileSync(path.join(dir,name),JSON.stringify(value));
  json("local.json",{enabled:true});
  json("credentials.json",{mode:"local"});
  const file=path.join(dir,"local-memory.sqlite");
  const backup=path.join(dir,"native-backup","memory.sqlite");
  const store=openLightStore(path.join(dir,"local-memory.json"));
  store.insert({id:"a",content:"before",project_id:"p"});
  store.close();
  const db=new DatabaseSync(file);
  const wal=process.platform!=="win32";
  if (wal) db.exec("PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0");
  db.exec("INSERT INTO vectors VALUES(1,'m','v',1,'ready',x'00FF0001');INSERT INTO imports VALUES('digest')");
  if (!wal) db.close();
  const expected=rows(file);
  const unlock=acquireWriter(dir);
  try { assert.throws(()=>run(["local","blood"]),e=>e.status===3); }
  finally { unlock(); }
  const select=mode=>run(["local",mode]);
  try {
    select("blood");
    assert.equal(cfg().engine,"blood");
    assert.deepEqual(rows(backup),expected);
  } finally { if (wal) db.close(); }
  const bytes=fs.readFileSync(backup);
  await start();
  assert.throws(()=>acquireWriter(dir),/writer lock/);
  assert.throws(()=>select("node"),e=>e.status===3);
  const request={jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"remember",arguments:{content:"after"}}};
  assert.ok(!JSON.parse(run(["--mcp"],JSON.stringify(request)+"\n")).result.isError);
  await stop();
  select("node");
  assert.equal(cfg().engine,undefined);
  assert.equal(cfg().enabled,true);
  const after=rows(file);
  assert.equal(after.length,expected.length+1);
  assert.deepEqual(after.filter((_,i)=>i!==1),expected);
  const nodeBackup=await ensureBackup(file);
  const receipt=nodeBackup+".source";
  const proof=fs.readFileSync(receipt,"utf8");
  fs.writeFileSync(receipt,proof.slice(0,-1)+"x");
  assert.throws(()=>select("blood"));
  fs.writeFileSync(receipt,proof);
  select("blood");
  assert.deepEqual(fs.readFileSync(backup),bytes);
  select("off");
  assert.equal(cfg().enabled,false);
  const target=path.join(home,"recovered");
  fs.mkdirSync(target);
  run(["recover",target]);
  assert.deepEqual(rows(path.join(target,".memro","local-memory.sqlite")),expected);
  assert.throws(()=>run(["recover",target]));
  assert.deepEqual(rows(file),after);
  fs.renameSync(file,file+".old");
  fs.copyFileSync(file+".old",file);
  assert.throws(()=>select("blood"),e=>e.status===5);
  fs.unlinkSync(file);
  fs.renameSync(file+".old",file);
  fs.writeFileSync(backup,"corrupt");
  assert.throws(()=>select("blood"),e=>e.status===5);
  assert.equal(cfg().enabled,false);
  assert.deepEqual(rows(file),after);
});

test("native hook installation preserves unrelated settings and refuses unsafe paths",t=>{
  const {home,bin,run}=fixture(t);
  run(["--init"]);
  const dir=path.join(home,".claude");
  fs.mkdirSync(dir);
  const file=path.join(dir,"settings.json");
  const existing={model:"unchanged",hooks:{PreToolUse:[{matcher:"Read",hooks:[]}]}};
  fs.writeFileSync(file,JSON.stringify(existing));
  const read=()=>JSON.parse(fs.readFileSync(file,"utf8"));
  const install=()=>run(["hooks","install",bin]);
  assert.throws(()=>run(["hooks","install",bin+";echo bad"]));
  install();
  install();
  assert.equal(read().hooks.PreToolUse.length,2);
  assert.equal(read().hooks.PreToolUse[1].hooks[0].command,'"'+bin+'" --hook');
  run(["hooks","uninstall",bin]);
  assert.deepEqual(read(),existing);
  fs.writeFileSync(file,"broken");
  assert.throws(install);
  assert.equal(fs.readFileSync(file,"utf8"),"broken");
});
