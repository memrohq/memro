// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../test-support/temp.js";
import { sqliteAvailable } from "../src/light-store.js";
import { meetsRoundCoverage, runSoak, waitUntil } from "../bench/endurance/soak.mjs";
import { evaluate } from "../bench/endurance/coding.mjs";

test("an early timer cannot start another round before the deadline", async () => {
  let now = 0;
  const delays = [];
  await waitUntil(1000, async delay => {
    delays.push(delay);
    now += delay - (delays.length === 1 ? 0.25 : 0);
  }, () => now);
  assert.deepEqual(delays, [1000, 1]);
  assert.ok(now >= 1000);
  await waitUntil(1000, assert.fail, () => now);
});

test("99% requires full coverage on short runs and rounds up at the daily boundary", () => {
  assert.equal(meetsRoundCoverage(0, 1, 10000), false);
  assert.equal(meetsRoundCoverage(1, 1, 10000), true);
  assert.equal(meetsRoundCoverage(1, 2, 1000), false);
  assert.equal(meetsRoundCoverage(1, 11, 10000), false);
  assert.equal(meetsRoundCoverage(2, 11, 10000), true);
  assert.equal(meetsRoundCoverage(98, 100, 1000), false);
  assert.equal(meetsRoundCoverage(99, 100, 1000), true);
  assert.equal(meetsRoundCoverage(8553, 86400, 10000), false);
  assert.equal(meetsRoundCoverage(8554, 86400, 10000), true);
});

test("a ten-session race preserves ownership and keyed saves across a forced restart",
  { skip: !sqliteAvailable() }, async () => {
    const out = path.join(tempDir("memro-soak-report-"), "run");
    const state = await runSoak({ out, seconds: 1, restartEvery: 1 });
    assert.equal(state.state, "passed");
    assert.equal(state.rounds, 1);
    assert.equal(state.granted, 1);
    assert.equal(state.denied, 9);
    assert.equal(state.handoffs, 1);
    assert.equal(state.acknowledged, 1);
    assert.equal(state.replayed, 1);
    assert.equal(state.inspected, 1);
    assert.equal(state.restarts, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, "progress.json"), "utf8")), state);
    await assert.rejects(runSoak({ out }), { code: "EEXIST" });
    await assert.rejects(runSoak({ out, seconds: 0 }), /Invalid seconds/);
    await assert.rejects(runSoak({ out, interval: 100 }), /20,000 rounds/);
  });

test("coding evaluation scores source IDs and skips neither missing evidence nor repeated questions", () => {
  const row = { metadata: { repo: "example/shop", number: 4 },
    event_date: "2026-08-01T00:00:00Z", content: "Retry the payment using the same receipt." };
  const question = { id: "one", question: "payment receipt", evidence: [4], answer: "not indexed" };
  const missing = { id: "two", question: "another receipt", evidence: [8] };
  const full = evaluate([row], [question]);
  assert.equal(full.hit3, 1);
  assert.equal(full.met, true);
  const partial = evaluate([row], [question, missing]);
  assert.equal(partial.missing, 1);
  assert.equal(partial.met, false);
  assert.equal(evaluate([row], [missing]).top3Percent, null);
  assert.equal(evaluate([row], [{ ...question, question: "indexed" }]).hit3, 0);
  assert.throws(() => evaluate([row], [question, question]), /repeated/);
  assert.throws(() => evaluate([{ ...row, metadata: { number: 4 } }], [question]), /single repository/);
  assert.throws(() => evaluate([row, { ...row, metadata: { repo: "other", number: 4 } }], [question]),
    /single repository/);
});
