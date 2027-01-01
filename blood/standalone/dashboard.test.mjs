// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fixture } from "./fixture.mjs";

function client(cfg) {
  return (route,token,body,headers={})=>new Promise((resolve,reject)=>{
    const {port}=cfg();
    assert.ok(port>0 && port!==47817);
    const req=http.request({host:"127.0.0.1",port,path:route,method:body?"POST":"GET",
      signal:AbortSignal.timeout(5000),headers:{
        ...(token && {Authorization:"Bearer "+token}),...(body && {"Content-Type":"application/json"}),...headers
      }},res=>{
      let text="";
      res.setEncoding("utf8");
      res.on("data",s=>text+=s);
      res.on("end",()=>resolve({code:res.statusCode,headers:res.headers,text}));
    });
    req.on("error",reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

test("one-file web board rejects other sites, duplicate headers and credential reuse",async t=>{
  const {run,start,stop,env,cfg}=fixture(t);
  run(["--init"]);
  await start();
  const request=client(cfg);
  const {token,port}=cfg();
  const origin="http://127.0.0.1:"+port;
  env.MEMRO_PROJECT="shop";
  const link=new URL(run(["board","--web"]).trim());
  assert.equal(link.origin,origin);
  assert.equal(link.pathname,"/dashboard");
  assert.equal(link.search,"");
  const ticket=link.hash.slice(1);
  assert.match(ticket,/^[a-f0-9]{64}$/);
  assert.notEqual(ticket,token);
  const shell=await request("/dashboard");
  assert.equal(shell.code,200);
  assert.match(shell.headers["content-type"],/^text\/html/);
  assert.equal(shell.headers["cache-control"],"no-store");
  assert.equal(shell.headers["x-content-type-options"],"nosniff");
  assert.equal(shell.headers["referrer-policy"],"no-referrer");
  assert.equal(shell.headers["x-frame-options"],"DENY");
  assert.ok(!shell.text.includes(token) && !shell.text.includes(ticket));
  const policy=shell.headers["content-security-policy"];
  for(const tag of ["script","style"]) {
    const code=shell.text.split("<"+tag+">")[1].split("</"+tag+">")[0];
    const hash=createHash("sha256").update(code).digest("base64");
    assert.ok(policy.includes(tag+"-src 'sha256-"+hash+"'"));
  }
  assert.match(policy,/default-src 'none'/);
  assert.match(policy,/connect-src 'self'/);
  assert.match(policy,/frame-ancestors 'none'/);
  const mint="/dashboard/ticket", view="/dashboard/view";
  const scope={project_id:"shop"}, query={query:""};
  for(const headers of [{Origin:"null"},{Origin:"https://other.example"},{Host:"localhost:"+port},
    {Host:"127.0.0.1:1"},{"Sec-Fetch-Site":"same-site"},{"Sec-Fetch-Site":"cross-site"},
    {Origin:[origin,"https://other.example"]}]) {
    for(const [route,auth,body] of [["/dashboard"],[mint,token,scope],[view,ticket,query]]) {
      const res=await request(route,auth,body,headers);
      assert.equal(res.code,403);
      assert.equal(res.headers["access-control-allow-origin"],undefined);
    }
  }
  assert.equal((await request(mint,token,scope,{Origin:origin})).code,403);
  assert.equal((await request(mint,token,scope,{"Sec-Fetch-Site":"same-origin"})).code,403);
  for(const auth of [null,ticket]) assert.equal((await request(mint,auth,scope)).code,401);
  for(const auth of [null,token,ticket+"x"]) assert.equal((await request(view,auth,query)).code,401);
  for(const route of ["/memory","/coordination/claim","/coordination/intent"])
    assert.equal((await request(route,ticket,{content:"no"})).code,401);
  assert.equal((await request("/coordination/active",ticket)).code,401);
  for(const body of [{query:"",project_id:"other"},{query:123},{query:"🌱".repeat(251)},{}])
    assert.equal((await request(view,ticket,body)).code,400);
  assert.equal((await request(mint,token,{project_id:"a".repeat(201)})).code,400);
  assert.equal((await request(view,ticket,query,{"Content-Type":"text/plain"})).code,400);
  assert.equal((await request(view,ticket,query,{Origin:origin,"Sec-Fetch-Site":"same-origin"})).code,200);
  for(let i=0;i<32;i++) assert.equal((await request(mint,token,scope)).code,200);
  assert.equal((await request(view,ticket,query)).code,401);
  const current=JSON.parse((await request(mint,token,scope)).text).ticket;
  await stop();
  await start();
  assert.equal((await request(view,current,query)).code,401);
});

test("project-bound views project safe fields, omit retired data and explain the original ranking",async t=>{
  const {dir,env,run,start,cfg,request:coord}=fixture(t);
  run(["--init"]);
  const db=new DatabaseSync(path.join(dir,"local-memory.sqlite"));
  const add=db.prepare("INSERT INTO notes(record) VALUES(?)");
  const save=(id,project_id,content,rest={})=>add.run(JSON.stringify({id,project_id,content,
    created_at:"2026-02-01T00:00:00Z",saved_by:"author",internal:"hidden",...rest}));
  try {
    for(let i=1;i<=12;i++) save("n"+i,"shop","note "+i,{event_date:"2026-02-"+String(i).padStart(2,"0")});
    save("global","","Checkout café.");
    save("local","shop","Checkout café nightly",{replaces:"old"});
    save("old","shop","checkout retired");
    save("expired","shop","checkout retired",{valid_until:"2000-01-01T00:00:00Z"});
    save("future","shop","checkout retired",{valid_from:"2080-01-01T00:00:00Z"});
    save("other","other","checkout elsewhere");
  } finally { db.close(); }
  await start();
  const {token}=cfg();
  const request=client(cfg);
  const ticket=()=>new URL(run(["board","--web"])).hash.slice(1);
  async function view(key,query) {
    const r=await request("/dashboard/view",key,{query});
    assert.equal(r.code,200);
    assert.doesNotMatch(r.text,/elsewhere|retired|lease_id|hidden|private/);
    return JSON.parse(r.text);
  }
  await coord("claim",{session_id:"s",resource:"shop/file",intent:"private reason"});
  await coord("intent",{session_id:"s",resource:"inbox/s",intent:"private message"});
  run(["session","start"]);
  const lease=(await coord("active")).claims.find(c=>c.resource==="agents/alice");
  run(["session","finished",lease.lease_id]);
  const state=path.join(dir,"local-state.json");
  const before=fs.readFileSync(state);
  const query="CAFÉ Checkout checkout missing";
  const outside=await view(ticket(),query);
  assert.deepEqual(outside.results.map(r=>r.id),["global"]);
  env.MEMRO_PROJECT="shop";
  const key=ticket();
  const data=await view(key,query);
  assert.equal(data.machine_id,cfg().machine_id);
  assert.equal(data.search_mode,"keyword");
  assert.equal(data.claims.length,1);
  assert.deepEqual(Object.keys(data.claims[0]).sort(),["expires_at","holder","resource","session_id"]);
  assert.deepEqual(data.results.map(r=>r.id).sort(),["global","local"]);
  for(const hit of data.results) {
    assert.deepEqual(hit.matched,["café","checkout"]);
    assert.equal(hit.similarity,2/3);
    assert.equal(hit.saved_by,"author");
  }
  const recent=await view(key,"");
  assert.equal(recent.results.length,10);
  assert.deepEqual(recent.results.map(r=>r.id),Array.from({length:10},(_,i)=>"n"+(12-i)));
  assert.ok(recent.results.every(r=>r.similarity===0 && r.matched.length===0));
  const search="/search?project_id=shop&query="+encodeURIComponent(query);
  const regular=JSON.parse((await request(search,token)).text).results;
  const explained=JSON.parse((await request(search+"&explain=true",token)).text).results;
  assert.deepEqual(explained.map(({matched,score,...r})=>r),regular);
  assert.ok(explained.every((r,i)=>Number.isFinite(r.score) && r.score===data.results[i].score));
  assert.deepEqual(explained.map(r=>r.matched),data.results.map(r=>r.matched));
  assert.deepEqual(fs.readFileSync(state),before);
  const board=run(["board","--why"]);
  assert.ok(board.includes("shop/file") && board.includes(cfg().machine_id));
  assert.match(board,/expires /);
  assert.doesNotMatch(board,/private|lease_id|agents\/alice/);
  const why=run(["recall","--why","checkout"]);
  assert.match(why,/project · keyword · matched checkout · similarity 1/);
  assert.match(why,/global · keyword · matched checkout · similarity 1/);
  assert.match(why,/similarity 1(?:\.0)? · score [0-9]/);
  assert.doesNotMatch(why,/elsewhere|retired/);
  const short=run(["recall","--why","--token-budget","16","checkout"]);
  assert.match(short,/2 omitted/);
  assert.doesNotMatch(short,/Checkout café/);
});
