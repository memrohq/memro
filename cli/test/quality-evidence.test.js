// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import test from "node:test";
import { packContext, score } from "../bench/quality/pack-evidence.mjs";
import { cases, evaluateAnswer, evaluateEvidence, now, suite, summarize, traceEvidence } from "../bench/quality/evidence.mjs";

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

test("coverage excludes retrieval misses and the reader is graded only with an explicit verdict", () => {
  const partial = traceEvidence(gold, [caller], [caller]);
  assert.equal(partial.coverage, 1);
  assert.equal(partial.retention, .5);
  assert.equal(traceEvidence(gold, [], []).coverage, null);
  assert.equal(evaluateAnswer(partial), null);
  assert.throws(() => traceEvidence(gold, [], [caller]), /absent/);
  const complete = traceEvidence(gold, [caller, check], [check, caller]);
  const answer = { correct: false, references: [
    { id: check.id, start: 1, end: 1 }, { id: caller.id, start: 1, end: 1 },
  ] };
  assert.deepEqual(evaluateAnswer(complete, answer),
    { correct: false, cited: 1, failureWithCompleteEvidence: true });
  assert.equal(evaluateAnswer(partial, answer).failureWithCompleteEvidence, false);
});

test("all labelled spans survive the 180-token experimental pack when retrieved", () => {
  assert.equal(new Set(suite.map(t => t.name)).size, 100);
  assert.equal(new Set(suite.map(t => t.query)).size, 100);
  const rows = evaluateEvidence(180, "preview");
  const totals = summarize(rows);
  assert.equal(totals.available, 133);
  assert.ok(totals.retrieved >= 131);
  assert.ok(totals.complete >= 98);
  assert.equal(totals.coverage, 1);
  assert.equal(totals.graded, 0);
  assert.ok(rows.find(r => r.name === "impact").context.complete);
  assert.ok(rows.find(r => r.name === "packing").context.complete);
});

test("candidate packing keeps individual baseline hits and source boundaries across budgets", () => {
  for (const budget of [96, 128, 180, 256, 512]) {
    const baseline = evaluateEvidence(budget);
    for (const mode of ["rank", "preview"]) {
      for (const [i, row] of evaluateEvidence(budget, mode).entries()) {
        const key = row.name + " " + mode + " " + budget;
        assert.deepEqual(row.retrieved, baseline[i].retrieved, key);
        assert.ok(row.size <= 4 * budget, key);
        for (const stage of [row.retrieved, row.context]) {
          assert.equal(stage.outsideProject, 0, key);
          assert.ok(!stage.ids.some(id => ["old", "expired", "foreign"].includes(id)), key);
        }
        for (const [j, ref] of baseline[i].spans.entries()) {
          if (ref.contextRank) assert.ok(row.spans[j].contextRank, key);
        }
      }
    }
  }
});

test("never shorten a checklist with an independent qualifier, or promote a tiny weak hit on cost alone", () => {
  const content = "Restore checklist\n" + "Read the manual.\n".repeat(50) +
    "Run the backup before cutover.\nDo not run the backup during maintenance.";
  const page = packContext("What must run before backup cutover?", [{ ...caller, content }], 120, now);
  assert.deepEqual(page.results, []);
  assert.equal(page.budget_exceeded, true);
  assert.ok(score({ relevance: 80, support: 100, source: 10, freshness: 10, cost: 400 }) >
    score({ relevance: 30, support: 0, source: 0, freshness: 10, cost: 1 }));
});

test("the optional replay reader sees only packed input and no answer labels", () => {
  const result = evaluateEvidence(180, "baseline", [suite[1]], (query, json) => {
    assert.equal(query, suite[1].query);
    const page = JSON.parse(json);
    assert.ok(Array.isArray(page.results));
    assert.equal(page.gold, undefined);
    assert.ok(!page.results.some(row => row.id === "foreign"));
    return { correct: false, references: [] };
  });
  assert.equal(summarize(result).graded, 1);
  assert.equal(summarize(result).correct, 0);
  assert.equal(summarize(result).wrongWithCompleteEvidence, Number(result[0].context.complete));
});

test("history comparison requires every referenced commit and separates unavailable labels", async () => {
  const { compareHistory } = await import("../bench/quality/evidence-history.mjs");
  const items = ["User decided on a retry limit.", "Queue retries stop after five attempts."]
    .map((content,i) => ({ project_id:"demo", id:String(i), content, created_at:"2026-01-01T00:00:00Z" }));
  const result = compareHistory("demo",items,[
    ["retry limit", "0"], ["retry limit","0","unavailable"], ["queue","0","1"],
  ],180);
  assert.deepEqual(result,{ project:"demo", budget:180, questions:3, available:2,
    retrieved:1, baseline:1, candidate:1, wins:[], losses:[] });
});
