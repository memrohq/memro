// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { taskCommand } from "../src/tasks.js";

test("task suggest asks for a read-only shortlist and never assigns a worker", async () => {
  const output = [];
  const requests = [];
  const result = { task_id: "tsk_1234", suggestions: [
    { session: "codex:worker", machine: "mac", remaining_quota_percent: 76 },
  ] };
  const options = {
    api: "https://memro.test", key: "fixture", session: "claude-code:lead", out: value => output.push(value),
    fetchImpl: async (url, init) => {
      requests.push([url, init.method, init.headers["X-Session-Id"]]);
      return Response.json(result);
    },
  };
  await taskCommand(["suggest", "tsk_1234"], options);
  assert.deepEqual(output, [result]);
  await assert.rejects(taskCommand(["suggest", "tsk_1234", "--assign"], options), /Usage/);
  assert.deepEqual(requests, [["https://memro.test/coordination/tasks/tsk_1234?suggest=true", "GET", "claude-code:lead"]]);
  await assert.rejects(taskCommand(["suggest", "tsk_1234"], {
    ...options, fetchImpl: async () => Response.json({ id: "tsk_1234", brief: "old server" }),
  }), /does not support/);
  assert.deepEqual(output, [result]);
});
