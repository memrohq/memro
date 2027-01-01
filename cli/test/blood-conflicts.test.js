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
  // Fixture parity must not depend on how much of a 60 ms scan a busy
  // Windows runner can schedule. Keep the expiration cases relative to now.
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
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
  fs.writeFileSync(path.join(top,"index.js"), [
    "export { price as total } from './rates.js';",
    "export { price as other } from './other.js';",
    "// export { price as comment } from './rates.js';",
    "export * from './rates.js';",
  ].join("\n"));
  const cases = [
    ["forward", "import {total as quote} from './index.js';\nquote(2);",true],
    ["different forward", "import {other} from './index.js';\nother(2);",false],
    ["commented forward", "import {comment} from './index.js';\ncomment(2);",false],
    ["wildcard", "import {price} from './index.js';\nprice(2);",false],
    ["default binding", "import total from './index.js';\ntotal(2);",false],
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
  assert.deepEqual({tp,fp,fn},{tp:5,fp:0,fn:0});
  t.diagnostic("Live caller fixtures: 5 true positives, 13 true negatives, 0 false positives, 0 misses");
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

test("caller priority, consumed results, probe bounds and partial progress", async t => {
  // Await each scan without charging runner preemption to its 60 ms budget.
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { liveCallers } = await import("../src/symbol-conflicts.js");
  const { symbolParsers } = await import("../src/symbols.js");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const top = fs.mkdtempSync(path.join(os.tmpdir(),"caller-order-"));
  const before = process.env.MEMRO_FAST_CONFLICTS;
  process.env.MEMRO_FAST_CONFLICTS = "1";
  t.after(() => {
    if (before === undefined) delete process.env.MEMRO_FAST_CONFLICTS;
    else process.env.MEMRO_FAST_CONFLICTS = before;
    fs.rmSync(top,{recursive:true,force:true,maxRetries:5});
  });
  const write = (name,content) => fs.writeFileSync(path.join(top,name),content);
  write("rates.js","");
  write("rates.py","");
  const claims = [card("a",["x","y","z","price"].map(name=>({...changed,name,changes:["return_type"]}))),
    card("b"),{session_id:"a",resource:"demo/rates.js"}];
  const run = async files => symbolWarnings(claims,"b",await liveCallers(claims,"b",{top,repo:"demo",files}));
  const js = "import {x,y,z,price} from './rates.js';\n";
  for (const [expr,want] of [["price(1)\n.then(x => x.id)",1],["price(1)\n?.id",1],["ok &&\nprice(1)",1],
      ["<p>{price(1)}</p>",1],["if (ok) price(1);",0]]) {
    write("pay.jsx",js+expr);
    assert.equal((await run(["pay.jsx"])).length,want,expr);
  }
  write("pay.jsx",js+"const total = price(1)");
  write("held.js",js+"const a=x(), b=y(), c=z();");
  claims.push({session_id:"b",resource:"demo/held.js"});
  assert.match((await run(["pay.jsx"]))[0],/price .*pay.jsx/);
  write("pay.jsx",js+"price(1);");
  write("held.js",js+"const total = price(1);");
  assert.match((await run(["pay.jsx"]))[0],/price .*held.js/);
  assert.match((await run(Array.from({length:9},(_,i)=>i+".md")))[0],/held.js/);
  claims.pop();
  const parser = symbolParsers.find(p=>p.matches("pay.jsx"));
  const uses = parser.uses;
  // Expire the real parser budget only when the second caller reaches it.
  write("pay.jsx",js+"const total = x()");
  const parse = t.mock.method(parser, "uses", opts => {
    if (opts.file === "pay.jsx") now = opts.deadline;
    return uses(opts);
  });
  const partial = await run(["held.js","pay.jsx"]);
  assert.deepEqual(parse.mock.calls.map(c => c.arguments[0].file), ["held.js","pay.jsx"]);
  assert.equal(partial.length, 1);
  assert.match(partial[0], /price .*held.js/);
  claims[0].status.changed_symbols = [{...changed,file:"rates.py",changes:["parameters"]}];
  claims[2].resource = "demo/rates.py";
  write("pay.py",Array.from({length:25},(_,i)=>"import lib"+i+"\n").join("")+"from rates import price\nprice(1)");
  assert.match((await run(["pay.py"]))[0],/pay.py/);
});

test("canonical edit paths follow the checkout alias used for a lease", async t => {
  const { callerLocation } = await import("../src/hook.js");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const base = fs.mkdtempSync(path.join(os.tmpdir(),"caller-alias-"));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true,maxRetries:5}));
  const root = path.join(base,"repo"), alias = path.join(base,"alias");
  execFileSync("git",["init","-q",root]);
  fs.symlinkSync(root,alias,process.platform==="win32"?"junction":"dir");
  assert.deepEqual(callerLocation(["pay.js"],alias).files,["pay.js"]);
});

test("live forwarding stays bounded and preserves direct callers", async t => {
  const { liveCallers } = await import("../src/symbol-conflicts.js");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const top = fs.mkdtempSync(path.join(os.tmpdir(), "caller-exports-"));
  t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
  const write = (name, text) => fs.writeFileSync(path.join(top, name), text);
  const a = card("a", [{ ...changed, changes: ["parameters"] }]);
  const claims = [a, card("b"), { session_id: "a", resource: "demo/rates.js" }];
  const run = async () => nodeConflicts(await liveCallers(claims, "b", { top, repo: "demo", files: ["pay.js"] }));
  const forward = "export { price as quote } from './rates.js';";
  write("rates.js", "");
  write("pay.js", "import { quote } from './index.js';\nquote(1);");
  for (const text of [
    forward + " ".repeat(65536),
    forward + "\nexport { price as quote } from './other.js';",
    "export { price as quote } from './index.js';",
    "const example = \"export { price as quote } from './rates.js';\";",
  ]) {
    write("index.js", text);
    assert.deepEqual(await run(), []);
  }
  const lines = [];
  for (let i = 0; i < 9; i++) {
    write("m" + i + ".js", i === 8 ? forward : "");
    lines.push("import { quote as q" + i + " } from './m" + i + ".js';", "q" + i + "(2);");
  }
  write("pay.js", lines.join("\n"));
  assert.deepEqual(await run(), [], "the ninth forwarding module is outside the live read budget");
  write("pay.js", lines.join("\n") + "\nimport { price } from './rates.js';\nprice(2);");
  assert.deepEqual(await run(), high, "direct calls still resolve after the forwarding budget");

  // Six directory-index resolutions take 72 probes in addition to the
  // direct imports. They must not hide a direct caller in a later file.
  for (let i = 0; i < 6; i++) {
    fs.mkdirSync(path.join(top, "o" + i));
    write("o" + i + "/index.js", "export function price() {}");
    write("m" + i + ".js", "export { price as quote } from './o" + i + "';");
  }
  write("pay.js", lines.slice(0, 12).join("\n"));
  write("held.js", "import { price } from './rates.js';\nprice(1);");
  claims.push({session_id:"b", resource:"demo/held.js"});
  assert.deepEqual(await run(), high, "re-export probes cannot crowd out a later held file");
});
