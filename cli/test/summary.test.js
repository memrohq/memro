// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { summaryLines } from "../src/summary.js";

test("summary lists PRs, task problems, conflicts, who waits, agents' tests and cost (#294)", () => {
  const text = summaryLines({
    prs: [{ action: "merged", url: "https://github.com/o/r/pull/1", session: "claude-code:aa" }],
    tasks: { counts: { completed: 2, needs_attention: 1, failed: 0 }, problems: [{ state: "needs_attention", title: "fix login", note: "lease expired" }] },
    conflicts: { deny: 3, warn: 1 },
    waiting_for_you: [{ session: "codex:bb", machine: "win", task: "approve npm install" }],
    agents: [{ session: "codex:bb", machine: "win", state: "waiting_for_you", task: "approve npm install", tests: { ok: false, command: "npm test" } },
      { session: "claude-code:aa", state: "finished", tests: { ok: true } }],
    spend: { total_usd: 1.5, by_agent: [{ agent_id: "codex:bb", usd: 1.5 }] },
  }, "12h").join("\n");
  for (const want of [
    "Summary for the last 12h",
    "PRs: 1 change", "  merged  https://github.com/o/r/pull/1  (claude-code:aa)",
    "Tasks: completed 2, needs_attention 1", "  needs_attention: fix login (lease expired)",
    "Conflicts caught: deny 3, warn 1",
    "Waiting for you: 1", "  codex:bb on win: approve npm install",
    "  codex:bb  waiting_for_you  approve npm install  tests failed: npm test  on win",
    "npx memro-cli timeline codex:bb", "npx memro-cli timeline claude-code:aa",
    "  claude-code:aa  finished  tests passed",
    "Cost: $1.50", "  codex:bb  $1.50",
  ]) assert.ok(text.includes(want), `missing ${JSON.stringify(want)} in:\n${text}`);
  assert.ok(!text.includes("failed 0"), "zero counts are left out");
});

test("an empty period says so instead of printing blank sections", () => {
  const text = summaryLines({}, "24h").join("\n");
  for (const want of ["PRs: none", "Tasks: none", "Conflicts caught: none", "Waiting for you: nobody", "Agents: none active", "Cost: $0.00"]) {
    assert.ok(text.includes(want), want);
  }
  assert.ok(!text.includes("npx memro-cli timeline"));
});

test("summary labels a partial PR page and avoids commands with unsafe session names", () => {
  const text = summaryLines({
    pr_count: 3,
    prs: [{ action: "updated", url: "https://github.com/o/r/pull/1", session: "codex:bb" }],
    agents: [{ session: "codex:bb && other" }, { session: "--help" }],
  }, "12h").join("\n");
  assert.ok(text.includes("PRs: 3 changes (latest 1 shown)"));
  assert.ok(!text.includes("npx memro-cli timeline"));
});
