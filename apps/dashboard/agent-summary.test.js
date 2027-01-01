// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { summaryView, testResult } from "./src/lib/agent-summary.js";

test("a session on each machine, including a waiter outside the latest page", () => {
  const a = { session: "a", machine: "mac", state: "waiting_for_you" };
  const b = { session: "b", machine: "win", state: "stopped" };
  const report = summaryView({ agents: [b, a], waiting_for_you: [a, { session: "older" }],
    tasks: { counts: { completed: 2, retried: 1 }, problems: [{ state: "blocked", note: "Needs approval" }] },
    conflicts: { deny: 2, warn: 1 } });
  assert.equal(report.waiting, 2);
  assert.deepEqual(report.agents.map(a => [a.session, a.machine, a.waiting]),
    [["a", "mac", true], ["older", undefined, true], ["b", "win", false]]);
  assert.equal(report.problems[0].note, "Needs approval");
  assert.deepEqual(report.counts, [["completed", 2], ["retried", 1]]);
  assert.deepEqual(report.conflicts, [["deny", 2], ["warn", 1]]);
});

test("revisions stay distinct, totals survive pagination and only GitHub PRs can be links", () => {
  const url = "https://github.com/owner/shop/pull/3";
  const changes = ["opened", "updated", "updated", "merged"].map(action => ({ url, action }));
  const data = summaryView({ pr_count: 105, prs: [...changes, { url: "javascript:alert(1)" }, { url: url + "?other" }] });
  assert.equal(data.changes, 105);
  assert.deepEqual(data.prs, changes);
  assert.equal(testResult({ ok: true }), "Tests passed");
  assert.equal(testResult({ ok: false, command: "npm test" }), "Tests failed · npm test");
  assert.equal(testResult({}), "");
  assert.equal(summaryView({}).changes, 0);
});
