// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import test from "node:test";
import { cases, evaluateEvidence, traceEvidence } from "../bench/quality/evidence.mjs";

const gold = cases.find(c => c.name === "impact").gold;
const [caller, check] = gold.map(({ start, text, ...scope }) => ({
  ...scope, content: "\n".repeat(start - 1) + text,
}));

test("require both spans and separate a missed candidate from a packing loss", () => {
  const ranks = [caller, caller, caller, check];
  const trace = traceEvidence(gold, ranks, [caller]);
  assert.equal(trace.at3.hits, 1);
  assert.equal(trace.at5.complete, true);
  assert.equal(trace.missingAt, "packing");
  assert.deepEqual(trace.spans[1], { id: "test", start: 1, end: 1, retrievedRank: 4, contextRank: null });
  assert.equal(traceEvidence(gold, [caller], [caller]).missingAt, "retrieval");
  assert.equal(traceEvidence(gold, ranks, [caller, check]).missingAt, null);
  assert.throws(() => traceEvidence([], [], []), /reference/);
});

test("matching IDs cannot give credit for the wrong snapshot or a missing line", () => {
  for (const change of [{ project_id: "another" }, { repo: "fork" }, { revision: "rev1" },
    { id: "other" }, { content: "omitted" }, { content: "\n" + check.content }]) {
    const trace = traceEvidence(gold, [caller, check], [caller, { ...check, ...change }]);
    assert.equal(trace.missingAt, "packing");
    assert.equal(trace.context.outsideProject, change.project_id ? 1 : 0);
  }
  assert.equal(traceEvidence(gold, [caller, check], [
    { ...caller, content: caller.content.replace("\n", "\r\n") }, check,
  ]).context.complete, true);
});

test("the local ranker and packer exclude other projects and replaced policy notes", () => {
  for (const budget of [180, 512]) {
    const results = evaluateEvidence(budget);
    for (const { retrieved, context } of results) {
      for (const stage of [retrieved, context]) {
        assert.equal(stage.outsideProject, 0);
        assert.ok(!stage.ids.includes("old"));
      }
    }
    for (const name of ["caller", "decision"]) assert.ok(results.find(r => r.name === name).context.complete);
    // Allow improved ranking and packing at smaller budgets.
    if (budget === 512) {
      for (const name of ["impact", "packing"]) assert.ok(results.find(r => r.name === name).context.complete);
    }
  }
});
