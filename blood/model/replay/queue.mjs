// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Run from a checkout containing #632, or pass that checkout as argv[2].
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = pathToFileURL(path.resolve(process.argv[2] || ".", "cli/src") + path.sep);
const { orderPRs } = await import(new URL("task-queue.js", root));
const { rehearse } = await import(new URL("queue-check.js", root));
const repo = "demo/checkout", ids = [1, 2, 3];
const prs = ids.map(number => ({ number, headRefName: "p" + number, baseRefName: "main",
  createdAt: new Date(number * 1000).toISOString(), files: [{ path: "shared" }], changedFiles: 1 }));
function plan(parents) {
  const tasks = ids.map(id => ({ id: "t" + id, state: "ready", after: parents(id).map(p => "t" + p),
    result: { pr_url: "https://github.com/" + repo + "/pull/" + id } }));
  return orderPRs({ repo, target: "main", prs, tasks });
}

for (let graph = 0; graph < 512; graph++) {
  const parents = id => ids.filter(p => graph & (1 << (3 * (id - 1) + p - 1)));
  // An independent DFS over input edges checks cycle reachability.
  const cyclic = (id, path = []) => path.includes(id) || parents(id).some(p => cyclic(p, [...path, id]));
  const { order, review } = plan(parents);
  const actual = order.map(row => row.number);
  assert.deepEqual([...actual, ...review.map(row => row.number)].sort(), ids);
  assert.deepEqual([...actual].sort(), ids.filter(id => !cyclic(id)), "graph " + graph);
  for (const [i, id] of actual.entries()) {
    for (const parent of parents(id)) assert.ok(actual.slice(0, i).includes(parent), "graph " + graph);
  }
}

const dir = mkdtempSync(path.join(tmpdir(), "memro-queue-model-"));
try {
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(dir, "empty") } }).trim();
  git("init", "-q", "-b", "main");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=disabled",
    "commit", "--allow-empty", "-qm", "base");
  const tip = git("rev-parse", "HEAD");
  for (const pr of prs) Object.assign(pr, { baseRefOid: tip, headRefOid: pr.number === 1 ? "a".repeat(tip.length) : tip });
  const queue = plan(id => id === 2 ? [1] : []);
  rehearse(dir, queue);
  assert.deepEqual(Object.fromEntries(queue.order.map(row => [row.number, row.check])),
    { 1: "missing local commit", 2: "waiting for predecessor", 3: "clean" });
  assert.equal(git("rev-parse", "HEAD"), tip);
  console.log("512 dependency graphs passed. A failed parent held its child and independent work proceeded.");
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
