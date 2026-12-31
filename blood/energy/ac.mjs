// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// AC experiment. Measure whole-machine load over complete sensor windows.
// No elevated permissions, power setting changes, or raw device dumps.
import assert from "node:assert/strict";
import { schedule } from "./schedule.mjs";
import { execFileSync } from "node:child_process";
import { statfsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";

function sample() {
  const disk=statfsSync("/");
  assert.ok(disk.bavail*disk.bsize>=2.5*1024**3,"Stop below 2.5 GiB free");
  const text=execFileSync("/usr/sbin/ioreg",["-rn","AppleSmartBattery","-w0"],{encoding:"utf8"});
  assert.match(text,/^\s*"ExternalConnected" = Yes$/m);
  const field=key=>{
    const n=Number(text.match(new RegExp('"'+key+'" *= *(\\d+)'))?.[1]);
    assert.ok(Number.isSafeInteger(n) && n>0,key);
    return n;
  };
  return {time:field("UpdateTime"),sum:field("AccumulatedSystemLoad"),
    count:field("SystemLoadAccumulatorCount"),pct:field("CurrentCapacity")};
}

export function power(a,b) {
  const seconds=b.time-a.time, samples=b.count-a.count, sum=b.sum-a.sum;
  assert.ok(seconds>0 && samples>0 && sum>0 && Math.abs(samples-seconds)<seconds*.15);
  const watts=sum/samples/1000;
  return {seconds,samples,sum,watts,wh:watts*seconds/3600,startPercent:a.pct,endPercent:b.pct};
}

if (resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  assert.ok(process.platform==="darwin" && process.argv[2]==="--measure-ac" && process.argv[3]);
  const blocks=schedule(process.env.LOAD_ENGINE);
  const driver=process.env.MEMRO_LOAD_AGENT?"blood-process":"node-inline";
  const runner=resolve(process.argv[3]);
  let current=sample();
  const initial=current.time;
  const deadline=performance.now()+100000;
  while (current.time===initial) {
    assert.ok(performance.now()<deadline,"Sensor did not update");
    await wait(1000);
    current=sample();
  }
  for (const engine of blocks) {
    const start=current, at=performance.now();
    let rounds=0;
    do {
      const result=JSON.parse(execFileSync(process.execPath,[runner],{encoding:"utf8",timeout:55000,
        env:{...process.env,LOAD_ENGINE:engine,LOAD_COUNT:"30"}}));
      assert.ok(result.driver===driver && result.engine===engine && result.count===30 && result.persisted===30 &&
        result.failed.length===0 && result.lost===0);
      rounds++;
      current=sample();
      assert.ok(performance.now()-at<220000,"Sensor stopped updating");
    } while (current.time-start.time<110);
    console.log(JSON.stringify({engine,driver,rounds,agents:rounds*30,elapsedMs:Math.round(performance.now()-at),
      ...power(start,current)}));
  }
}
