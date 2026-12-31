// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


import { fixture } from "./fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

test("standalone lite matches the Node tool contract and scopes distinct hits",async t=>{
  const {run,home,env,start}=fixture(t);
  run(["--init"]);
  await start();
  const list={method:"tools/list"};
  const tool=(name,args)=>({method:"tools/call",params:{name,arguments:args}});
  const input=rows=>rows.map((r,id)=>JSON.stringify({jsonrpc:"2.0",id,...r})+"\n").join("");
  const lite=rows=>run(["--mcp","--tools=lite"],input(rows)).trim().split("\n").map(line=>JSON.parse(line));
  const invalid=[list,tool("claim_task",{resource:"r",intent:"test"}),tool("remember",{content:"x",type:"profile"}),
    tool("recall",{query:"x",token_budget:100}),tool("recall",{query:"x",limit:51})];
  const reference=execFileSync(process.execPath,["--input-type=module","-e",
    'await (await import(process.argv[1])).serveMCP("lite")',new URL("../../cli/src/mcp-local.js",import.meta.url).href],
    {cwd:home,env,input:input(invalid),encoding:"utf8",timeout:8000});
  assert.deepEqual(lite(invalid),reference.trim().split("\n").map(line=>JSON.parse(line)));
  const save=(content,project_id)=>tool("remember",{content,project_id});
  const rows=lite([save("quartz public"),save("quartz private","other"),
    ...["one","two","three","three","three","three"].map(v=>save("quartz "+v,"p")),
    save("Replaces 11111111-1111-4111-8111-111111111111: quartz four","p")]);
  for(const row of rows) assert.ok(JSON.parse(row.result.content[0].text).id);
  const recall=args=>JSON.parse(lite([tool("recall",{query:"quartz",...args})])[0].result.content[0].text);
  const global=recall({});
  assert.deepEqual(global.results.map(r=>r.content),["quartz public"]);
  assert.equal(global.results[0].scope,"global");
  const page=recall({project_id:"p"});
  assert.equal(page.more,true);
  assert.equal(page.results.length,3);
  const one=recall({project_id:"p",limit:1});
  assert.deepEqual(one.results,page.results.slice(0,1));
  assert.equal(one.more,true);
  const all=recall({project_id:"p",limit:50});
  assert.deepEqual(all.results.map(r=>r.content).sort(),["four","one","public","three","two"].map(v=>"quartz "+v));
  assert.equal(all.more,undefined);
  for(const row of all.results) assert.deepEqual(Object.keys(row).sort(),["content","created_at","id",...(row.scope?["scope"]:[])]);
});
