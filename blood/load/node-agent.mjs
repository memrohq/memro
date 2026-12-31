// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


import assert from "node:assert/strict";

// Match main.blood without launching a copy of Node per simulated agent.
export async function nodeAgent({agent,port,token}) {
  const key = "sample"+agent+"end";
  const resource = "test/"+key;
  const first = {resource,session_id:"a"+agent};
  const second = {resource,session_id:"b"+agent};
  const ns = [];
  let id, step=0;
  async function call(route,body) {
    step++;
    const start = process.hrtime.bigint();
    const response = await fetch("http://127.0.0.1:"+port+route,{
      headers:{authorization:"Bearer "+token,"content-type":"application/json"},
      method:body?"POST":"GET", body:JSON.stringify(body),
      redirect:"error",signal:AbortSignal.timeout(30000),
    });
    assert.equal(response.status,200);
    const row = await response.json();
    ns.push(Number(process.hrtime.bigint()-start));
    return row;
  }
  try {
    const lease = await call("/coordination/claim",{...first,intent:"test"});
    assert.ok(lease.granted && lease.lease_id);
    ({id} = await call("/memory",{content:key,project_id:"load"}));
    assert.ok(id);
    const sent = await call("/coordination/handoff",{...first,lease_id:lease.lease_id,summary:key});
    assert.ok(sent.handed_off);
    const next = await call("/coordination/claim",{...second,intent:"finish"});
    assert.ok(next.granted && next.handoff_summary===key && next.handoff_id && next.lease_id);
    const found = await call("/search?query="+key+"&project_id=load&limit=1");
    assert.equal(found.results[0].id,id);
    const done = await call("/coordination/release",{...second,lease_id:next.lease_id,
      handoff_ack:next.handoff_id,status:"completed"});
    assert.ok(done.released);
    return {agent,id,ns,code:0};
  } catch {
    return {agent,id,ns,code:10+step};
  }
}
