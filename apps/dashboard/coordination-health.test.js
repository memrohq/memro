// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { healthCharts, timelineUrl } from "./src/lib/coordination-health.js";

test("missing days are distinct from zero, hook timings split by event and OS", () => {
  const charts = healthCharts(["stale_block_pct", "hook/linux/Stop", "hook/win32/Stop"].map((metric, value) =>
    ({ day: "2027-01-01", metric, value })), ["2027-01-01", "2027-01-02"]);
  assert.equal(charts[0].max, 100);
  assert.equal(charts[0].last.value, 0);
  assert.equal(charts[0].points[1], undefined);
  assert.equal(charts[1].last, undefined);
  assert.deepEqual(charts.slice(-2).map(c => c.last.value), [1, 2]);
});

test("the session stays a single query value", () => {
  const p = new URL(timelineUrl("a&team_id=b"), "https://example.test").searchParams;
  assert.equal(p.get("session"), "a&team_id=b");
  assert.equal(p.has("team_id"), false);
});
