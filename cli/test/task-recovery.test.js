// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { taskCommand } from "../src/tasks.js";
import { taskListText } from "../src/cli.js";

test("recover without flags previews once and never posts a decision", async () => {
  const calls = [];
  const result = await taskCommand(["recover", "tsk_1"], {
    api: "https://example.test", key: "reader", humanToken: "", out() {},
    fetchImpl: async (url, init) => {
      calls.push([String(url), init.method]);
      return Response.json({ assessment: "likely_abandoned", suggest_retry: true, attempt_id: "att_1" });
    },
  });
  assert.deepEqual(calls, [["https://example.test/coordination/tasks/tsk_1/recover", "GET"]]);
  assert.match(result.retry_command, /task recover tsk_1 --action retry --attempt-id att_1$/);
  assert.match(taskListText([{ id: "tsk_1", state: "needs_attention" }]), /task recover tsk_1/);
  assert.doesNotMatch(taskListText([{ id: "tsk_1", state: "running" }]), /task recover/);
});

test("a quiet worker or a malformed attempt never produces a retry command", async () => {
  for (const data of [{ suggest_retry: false, attempt_id: "att_1" }, { suggest_retry: true, attempt_id: "att_1 --extra" }]) {
    const result = await taskCommand(["recover", "tsk_1"], {
      api: "https://example.test", key: "reader", out() {},
      fetchImpl: async () => Response.json(data),
    });
    assert.equal(result.retry_command, undefined);
  }
});
