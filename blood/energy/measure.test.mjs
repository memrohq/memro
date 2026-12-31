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
