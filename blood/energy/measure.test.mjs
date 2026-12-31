// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { reading, integrate } from "./measure.mjs";

test("validate discharging telemetry and integrate irregular intervals",()=>{
  const raw='"ExternalConnected" = No\n"IsCharging" = No\n"CurrentCapacity" = 80\n"Voltage" = 12000\n"InstantAmperage" = 18446744073709550616';
  const a=reading(raw);
  assert.equal(a.watts,12);
  assert.equal(integrate([{...a,ms:0},{...a,ms:10000},{...a,ms:30000}]).wh,.1);
  for (const bad of [raw.replace("No","Yes"),raw.replace("80","6"),""]) assert.throws(()=>reading(bad));
});

import { power } from "./ac.mjs";

test("AC power uses counter differences and rejects resets or stale windows",()=>{
  const a={time:10,count:40,sum:100000,pct:15};
  const b={time:130,count:156,sum:1492000,pct:16};
  assert.deepEqual(power(a,b),{seconds:120,samples:116,sum:1392000,watts:12,wh:.4,startPercent:15,endPercent:16});
  for (const invalid of [a,{...b,count:20},{...b,sum:50000},{...b,time:1000}])
    assert.throws(()=>power(a,invalid));
});

import { schedule } from "./schedule.mjs";

test("single-engine runs preserve both blocks and reject unknown engines",()=>{
  assert.deepEqual(schedule(),["node","blood","blood","node"]);
  assert.deepEqual(schedule("node"),["node","node"]);
  assert.deepEqual(schedule("blood"),["blood","blood"]);
  assert.throws(()=>schedule("other"),/LOAD_ENGINE/);
});
