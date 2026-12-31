// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { distribution, validatePort } from "./measure.mjs";

test("nearest-rank latencies exclude warmup and preserve sample order", () => {
  const times = Array.from({ length: 100 }, (_, i) => 100 - i);
  assert.deepEqual(distribution(times), { samples: 100, p50_ms: 50, p95_ms: 95 });
  assert.equal(times[0], 100);
});

test("only an assigned test port is allowed", () => {
  for (const port of [undefined, "9000", 0, 80, 47817, 65536]) assert.throws(() => validatePort(port));
  assert.equal(validatePort(49000), 49000);
});
