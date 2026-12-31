// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {search,fallback} = require("../resources/wasm-host.js");
const {localSearch} = require("../resources/local-search.cjs");
const {DatabaseSync} = require("node:sqlite");

test("actual WASM matches the JS fallback and only imports standard streams",()=>{
  const bytes = fs.readFileSync(path.join(__dirname,"../resources/search.wasm"));
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(bytes)).map(x=>x.name).sort(),["fd_read","fd_write","proc_exit"]);
  for (const query of ["red blue","red RED","東京","no-match","","naïve"]) {
    const notes = ["red","blue RED red","東京","naïve","redder",...Array(25).fill("blue")," ".repeat(150000)];
    assert.deepEqual(search(bytes,query,notes),{engine:"WebAssembly",ids:fallback(query,notes)});
    assert.deepEqual(search(new Uint8Array([0]),query,notes),{engine:"JavaScript",ids:fallback(query,notes)});
  }
});
test("local search only returns current, unexported notes in scope and never modifies the store", t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"wasm-notes-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:8}));
  const file=path.join(root,"test.sqlite");
  const db=new DatabaseSync(file);
  db.exec("CREATE TABLE notes(seq INTEGER PRIMARY KEY,record TEXT,exported INTEGER)");
  const add=db.prepare("INSERT INTO notes(record,exported) VALUES (?,?)");
  for(const [id,fields] of Object.entries({other:{project_id:"q"},archived:{},hidden:{is_superseded:true},old:{},new:{replaces:"old"},global:{project_id:""}})) {
    add.run(JSON.stringify({id,project_id:"p",content:"note "+id,...fields}),+(id==="archived"));
  }
  db.close();
  const before=fs.readFileSync(file);
  assert.deepEqual(localSearch({file,project:"p",query:"note"}),{engine:"WebAssembly",results:["note global","note new"]});
  assert.deepEqual(fs.readFileSync(file),before);
});
