// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.MEMRO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "memro-note-"));
const { note } = await import("../src/cli.js");
const { startTask } = await import("../src/task-pickup.js");

test("memro note adds a decision to this task's working memory as the agent (ADR 0056)", async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { sent.push({ url, init }); return new Response("{}", { status: 200 }); };
  const oldKey = process.env.MEMRO_API_KEY;
  process.env.MEMRO_API_KEY = "memro_sk_fake";
  try {
    const lines = [];
    await note({ args: ["Use", "integer", "cents"], api: "https://memro.test", env: { CLAUDE_CODE_SESSION_ID: "abcd1234-0000-0000-0000-000000000000" } },
      { key: "shop@feat/coupons", log: (l) => lines.push(l) });
    const body = JSON.parse(sent[0].init.body);
    assert.equal(sent[0].url, "https://memro.test/coordination/working-memory");
    assert.deepEqual(body.lines, [{ kind: "decision", text: "Use integer cents" }]);
    assert.equal(body.key, "shop@feat/coupons");
    assert.match(sent[0].init.headers["X-Session-Id"], /^claude-code:/);
    assert.match(lines[0], /Noted for shop@feat\/coupons: decision: Use integer cents/);
    await assert.rejects(note({ args: ["x", "--kind", "mood"], api: "https://memro.test", env: {} }, { key: "a@b" }), /Usage/);
  } finally {
    globalThis.fetch = realFetch;
    if (oldKey === undefined) delete process.env.MEMRO_API_KEY;
    else process.env.MEMRO_API_KEY = oldKey;
  }
});

test("a picked-up task brings its working memory", () => {
  const task = { id: "tsk_1", title: "Rank recall", repo: "memro", brief: "Rank by repo first." };
  assert.match(startTask(task, "codex:b", "- decision: Boost own project"), /This task's working memory:\n- decision: Boost own project/);
  assert.doesNotMatch(startTask(task, "codex:b"), /working memory/);
});
