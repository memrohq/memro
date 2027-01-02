// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { fileOwners, healthCharts, searchReason, timelineUrl } from "./src/lib/coordination-health.js";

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

test("search explanations distinguish rank, similarity and unknown project scope", () => {
  assert.equal(searchReason({score: 0.009, similarity: 0, matched: ["cart"], project_scope: "project"}),
    "Project · Score 0.009 · Similarity 0.00 · Matched cart");
  assert.equal(searchReason({project_scope: "global"}), "Global");
  assert.equal(searchReason({}), "Scope unavailable");
});

test("file owner snapshots drop old leases and private text and never infer an expiry", () => {
  const claims = [
    {resource:"agents/s", session_id:"s", status:{machine:"Mac"}},
    {resource:"shop/a", agent:"A", session_id:"s", reason:"private", expires_at:"2030-01-01"},
    {resource:"shop/old", expires_at:"2020-01-01"}, {resource:"shop/done", released_at:"2027-01-01"},
    {resource:"shop/b", session_id:"s", agent:"local", machine:"Windows"},
    {resource:"plans/s"}, {resource:"inbox/s"},
  ];
  assert.deepEqual(fileOwners(claims, Date.parse("2027-01-02")), [
    {path:"shop/a", session:"s", agent:"A", machine:"Mac", expiry:"2030-01-01"},
    {path:"shop/b", session:"s", agent:"local", machine:"Windows", expiry:null},
  ]);
});
