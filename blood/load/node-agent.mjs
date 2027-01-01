// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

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
    const signal = AbortSignal.timeout(30000);
    async function send(path, data) {
      const options = {
        headers:{authorization:"Bearer "+token,"content-type":"application/json"},
        method:data?"POST":"GET", body:JSON.stringify(data), redirect:"error", signal,
      };
      for (let attempt = 0; ; attempt++) {
        const response = await fetch("http://127.0.0.1:"+port+path, options);
        const row = await response.json();
        if (response.status === 200) return row;
        assert.equal(response.status, 503);
        if (data && row.code === "outcome_unknown") return row;
        const seconds = response.headers.get("retry-after");
        assert.ok(attempt < 8 && row.code === "queue_full" && row.accepted === false && /^\d+$/.test(seconds));
        const ms = Number(seconds)*1000;
        assert.ok(ms < 30000 - Number(process.hrtime.bigint()-start)/1e6);
        await wait(ms, undefined, {signal});
      }
    }
    let row = await send(route,body);
    if (row.code === "outcome_unknown") {
      if (body?.lease_id && body.lease_id === row.lease_id) {
        const {claims} = await send("/coordination/active");
        const present = claims.some(c => c.lease_id === body.lease_id);
        console.error(route, present ? "original lease still present" : "lease absent without receipt");
        throw Error("Missing receipt");
      }
      assert.ok(body?.save_id && row.save_id === body.save_id);
      const {results} = await send("/search?query="+key+"&project_id=load&limit=1");
      row = results[0];
      assert.ok(row.save_id === body.save_id && row.content === key && row.project_id === "load");
    }
    ns.push(Number(process.hrtime.bigint()-start));
    return row;
  }
  try {
    const lease = await call("/coordination/claim",{...first,intent:"test"});
    assert.ok(lease.granted && lease.lease_id);
    ({id} = await call("/memory",{save_id:randomUUID(),content:key,project_id:"load"}));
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
