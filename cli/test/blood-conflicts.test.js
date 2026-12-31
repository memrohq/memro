// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import { execFileSync } from "../src/child.js";
import test from "node:test";
import { evidence, nodeConflicts, matchLocal, symbolWarnings } from "../src/symbol-conflicts.js";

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

test("live caller cases compare Node and standalone Blood, including untouched lines", async t => {
  const { liveCallers } = await import("../src/symbol-conflicts.js");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "live-callers-"));
  t.after(() => fs.rmSync(top,{recursive:true,force:true,maxRetries:5}));
  const before = process.env.MEMRO_FAST_CONFLICTS;
  process.env.MEMRO_FAST_CONFLICTS = "1";
  t.after(() => { if (before === undefined) delete process.env.MEMRO_FAST_CONFLICTS; else process.env.MEMRO_FAST_CONFLICTS = before; });
  for (const file of ["rates.js","rates.py","other.js","index.js"]) fs.writeFileSync(path.join(top,file),"");
  const caller = card("b");
  let tp=0,fp=0,fn=0;
  const js = "import {price as cost} from './rates.js';\n";
  const cases = [
    ["alias", js+"const total = cost(2);",true],
    ["held", js+"cost(3);",true],
    ["py", "from rates import price as cost\ntotal = cost(2)",true],
    ["return",js+"const total = cost(2);",true],
    ["discarded",js+"cost(2);",false],
    ["other definition", "import {price as cost} from './other.js';\ncost(2);",false],
    ["comment",js+"// cost(2)",false],
    ["literal",js+"const x='cost(1)';",false],
    ["shadow",js+"function f(cost){cost(2)}",false],
    ["bare", "price(3);",false],
    ["expired",js+"cost(3);",false],
    ["body",js+"cost(3);",false],
    ["wrong repo",js+"cost(3);",false],
  ];
  for (const [label,content,want] of cases) {
    const file = label === "py" ? "rates.py" : "rates.js";
    const target = label === "py" ? "pay.py" : "pay.js";
    fs.writeFileSync(path.join(top,target),content+"\n# private_canary".replace("#",label==="py"?"#":"//"));
    const def = card("a",[{...changed,file,contract_changed:label!=="body",
      changes:[["return","discarded"].includes(label)?"return_type":"parameters"]}]);
    const claims = [def,caller,{ session_id:"a", resource:(label==="wrong repo"?"else/":"demo/")+file,
      expires_at:new Date(Date.now()+(label==="expired"?-60000:60000)).toISOString() }];
    if (label==="held") claims.push({session_id:"b",resource:"demo/"+target});
    const cards = await liveCallers(claims,"b",{top,repo:"demo",files:label==="held"?["index.js"]:[target]});
    const result = nodeConflicts(cards);
    if (label === "held") {
      const warnings = symbolWarnings([def,card("b",[],[use])],"b",cards);
      assert.equal(warnings.length,1);
      assert.match(warnings[0],/price in rates\.js used by b in pay\.js/);
    }
    assert.ok(!JSON.stringify(cards).includes("private_canary"));
    if (result.length && want) tp++;
    if (result.length && !want) fp++;
    if (!result.length && want) fn++;
    assert.deepEqual(result,want?[["a","b","price",file,"high"]]:[],label);
    if (binary) assert.deepEqual(JSON.parse(execFileSync(binary,[],{
      input:JSON.stringify(cards),encoding:"utf8",timeout:5000})),result,label);
  }
  assert.deepEqual({tp,fp,fn},{tp:4,fp:0,fn:0});
  t.diagnostic("Live caller fixtures: 4 true positives, 9 true negatives, 0 false positives, 0 misses");
});

test("live callers skip symlinks, oversized files and parent traversal", async t => {
  const { liveCallers } = await import("../src/symbol-conflicts.js");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const base = fs.mkdtempSync(path.join(os.tmpdir(),"caller-safety-"));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true,maxRetries:5}));
  const top = path.join(base,"repo");
  fs.mkdirSync(top);
  const call = "import {price} from './rates.js';price(3);";
  fs.writeFileSync(path.join(top,"rates.js"),"");
  fs.writeFileSync(path.join(base,"outside.js"),call);
  fs.writeFileSync(path.join(top,"long.js"),call+" ".repeat(65536));
  if (process.platform !== "win32") fs.symlinkSync(path.join(base,"outside.js"),path.join(top,"link.js"));
  const a = card("a",[{...changed,changes:["parameters"]}]);
  const cards = await liveCallers([a,card("b"),{session_id:"a",resource:"demo/rates.js"}],"b",
    {top,repo:"demo",files:["link.js","long.js","../outside.js"]});
  assert.deepEqual(cards[0].uses,[]);
});
