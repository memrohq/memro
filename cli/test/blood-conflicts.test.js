// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import { execFileSync } from "../src/child.js";
import test from "node:test";
import { evidence, nodeConflicts, matchLocal } from "../src/symbol-conflicts.js";

const card = (session_id, changes = [], uses = [], extra = {}) => ({
  session_id, resource: "agents/"+session_id, repo_id:"repo",
  status:{ state:"working",repo:"demo",branch:session_id,changed_symbols:changes,used_symbols:uses,...extra },
});
const changed = {name:"price", file:"rates.js",contract_changed:true,contract_id:"a".repeat(32)};
const use = {kind:"call",name:"price",file:"rates.js"};
const source = card("a",[changed]);
const high = [["a","b","price","rates.js","high"]];
const binary = process.env.MEMRO_CONFLICT_TEST_BINARY;
function check(claims, want, session="a") {
  const cards = evidence(claims,session);
  assert.deepEqual(nodeConflicts(cards),want);
  assert.deepEqual(matchLocal(cards,"missing-test-file"),want);
  if (binary) {
    const output = execFileSync(binary, [], { input:JSON.stringify(cards), encoding:"utf8", timeout:5000 });
    assert.deepEqual(JSON.parse(output),want);
  }
}
test("caller and changed definition on different branches",()=>{
  const caller = card("b",[],[{name:"price"},use,use]);
  check([source,caller],high);
  for (const [part,kind,warn] of [["return_type","statement",false],["return_type","call",true],["parameters","import",false],["parameters","statement",true],["removed","import",true],["type","type",true]]) {
    check([card("a",[{...changed,changes:[part]}]),card("b",[],[{...use,kind}])],warn ? high : []);
  }
  check([source,caller],high,"b");
  check([source,card("b",[],[{name:"price"}])],[]);
  check([source,card("b",[],[{...use,file:"other.js"}])],[]);
  check([source,card("b",[changed],[use])],[]);
  check([source,card("b",[],[use],{branch:"a"})],[]);
  check([source,{...caller,repo_id:"elsewhere"}],[]);
  for (const state of ["crashed","stopped","finished"]) check([source,card("b",[],[use],{state})],[]);
  check([card("a",[changed],[],{symbol_snapshot:"same"}),card("b",[],[use],{symbol_snapshot:"same"})],[]);
  check([card("a",[{...changed,contract_changed:false}]),caller],[]);
  check([card("a",[{name:"newPrice",file:"new.js",previous_file:"rates.js",previous_name:"price"}]),caller],high);
  check([card("a",[{...changed,name:"env:PORT"}]),card("b",[],[{name:"env:PORT"}])],
    [["a","b","env:PORT","rates.js","high"]]);
});
test("one warning per definition at the projection limit",()=>{
  const rows = Array.from({length:200},(_,i)=>({...changed,name:"f"+i}));
  const claims = [card("a",rows),card("b",[],rows.map(r=>({name:r.name,file:r.file,kind:"call"})))];
  check(claims,rows.map(r=>["a","b",r.name,r.file,"high"]));
  if (binary && process.env.MEMRO_CONFLICT_BENCH) {
    const data = evidence(claims,"a");
    for (const fn of [nodeConflicts,x=>matchLocal(x,binary)]) {
      const times = Array.from({length:50},()=>{
        const t = performance.now();
        assert.equal(fn(data).length,200);
        return performance.now()-t;
      }).sort((a,b)=>a-b);
      console.log({median:times[24],p95:times[47]});
    }
  }
});
