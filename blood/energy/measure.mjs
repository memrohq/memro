// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { schedule } from "./schedule.mjs";
import { execFileSync } from "node:child_process";
import { statfsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";

export function reading(output) {
  const get = key => output.match(new RegExp('^\\s*"'+key+'" = (\\S+)$',"m"))?.[1];
  assert.ok(get("ExternalConnected")==="No" && get("IsCharging")==="No","Unplug AC before recording");
  const pct=Number(get("CurrentCapacity")), mv=Number(get("Voltage"));
  const ma=-Number(BigInt.asIntN(64,BigInt(get("InstantAmperage"))));
  assert.ok(pct>=20 && pct<=100,"Charge to at least 20% before recording");
  assert.ok(mv>0 && ma>=0 && ma<50000,"Invalid discharge reading");
  return {pct,watts:ma*mv/1e6};
}
function sample() {
  const disk = statfsSync("/");
  assert.ok(disk.bavail*disk.bsize>=2.5*1024**3,"Stop below 2.5 GiB free");
  const raw = execFileSync("/usr/sbin/ioreg",["-rn","AppleSmartBattery","-w0"],{encoding:"utf8"});
  return {...reading(raw),ms:performance.now()};
}
export function integrate(samples) {
  let wh=0;
  for (let i=1;i<samples.length;i++) {
    const a=samples[i-1], b=samples[i];
    assert.ok(b.ms>a.ms && b.ms-a.ms<60000,"Invalid sampling interval");
    wh+=(a.watts+b.watts)/2*(b.ms-a.ms)/3600000;
  }
  return {wh,seconds:(samples.at(-1).ms-samples[0].ms)/1000,
    startPercent:samples[0].pct,endPercent:samples.at(-1).pct,samples:samples.length};
}

if (resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  assert.ok(process.platform==="darwin" && process.argv[2]==="--measure","macOS only, pass --measure");
  const blocks=schedule(process.env.LOAD_ENGINE);
  const driver=process.env.MEMRO_LOAD_AGENT?"blood-process":"node-inline";
  const runner=resolve(process.argv[3] || "blood/load/run.mjs");
  const rounds=Number(process.argv[4] || 100);
  assert.ok(Number.isSafeInteger(rounds) && rounds>=1 && rounds<=1000);
  // Equal work. Reverse order in the second pair to reduce time-order bias.
  for (const engine of blocks) {
    const samples=[sample()];
    for (let i=0;i<rounds;i++) {
      const out=execFileSync(process.execPath,[runner],{encoding:"utf8",timeout:55000,
        env:{...process.env,LOAD_ENGINE:engine,LOAD_COUNT:"30"}});
      const result=JSON.parse(out);
      assert.ok(result.driver===driver && result.engine===engine && result.count===30 && result.persisted===30 &&
        result.failed.length===0 && result.lost===0);
      samples.push(sample());
    }
    console.log(JSON.stringify({engine,driver,rounds,agents:rounds*30,...integrate(samples)}));
  }
}
