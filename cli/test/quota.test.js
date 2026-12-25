// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";
import { codexQuota, run, flushReports } from "../src/hook.js";
import { quotaLine } from "../src/board.js";

// The shape Codex writes to its session file (token_count events).
const tokenCount = (primary, secondary = null) => JSON.stringify({ type: "event_msg",
  payload: { type: "token_count", rate_limits: { limit_id: "codex", primary, secondary, credits: { has_credits: false } } } });

function session(t, lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro quota "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "rollout.jsonl");
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return { dir, file };
}

test("codexQuota reads the newest, most-used window from the session file (#296)", (t) => {
  const resets = 1798493474;
  const { file } = session(t, [
    '{"cut line from a previous buffer', // a partial first line is skipped
    tokenCount({ used_percent: 10, window_minutes: 300, resets_at: 1 }),
    JSON.stringify({ type: "response_item", payload: { role: "assistant", content: "rate_limits are fine" } }),
    tokenCount({ used_percent: 40, window_minutes: 300, resets_at: 2 }, { used_percent: 85, window_minutes: 10080, resets_at: resets }),
  ]);
  assert.deepEqual(codexQuota(file), { used_percent: 85, window_minutes: 10080, resets_at: new Date(resets * 1000).toISOString() });
  assert.equal(codexQuota(path.join(os.tmpdir(), "no-such-memro-rollout.jsonl")), null);
  assert.equal(codexQuota(session(t, [tokenCount(null)]).file), null);
});

test("quotaLine names the window, flags a reached limit and says when it resets", () => {
  const now = Date.parse("2026-12-25T00:00:00Z");
  assert.equal(quotaLine({ used_percent: 85.4, window_minutes: 10080, resets_at: "2026-12-28T00:00:00Z" }, now),
    "85% of weekly limit used · resets in 3d");
  assert.equal(quotaLine({ used_percent: 100, window_minutes: 300, resets_at: "2026-12-25T02:30:00Z" }, now),
    "100% of 5-hour limit used (limit reached) · resets in 3h");
  assert.equal(quotaLine({ used_percent: 5 }, now), "5% of limit used");
  assert.equal(quotaLine(undefined, now), "");
});

test("a Codex agent's status carries its quota, and keeps it on events without one", async (t) => {
  const { dir, file } = session(t, [tokenCount({ used_percent: 85, window_minutes: 10080, resets_at: 1798493474 })]);
  const old = process.env.MEMRO_HOME;
  process.env.MEMRO_HOME = dir;
  process.env.MEMRO_DISABLE_CONFLICT_SCAN = "1";
  t.after(async () => {
    await flushReports();
    if (old === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = old;
  });
  fs.mkdirSync(path.join(dir, ".memro"));
  fs.writeFileSync(path.join(dir, ".memro", "local.json"), '{"enabled":false}');
  const statuses = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = url.endsWith("/coordination/claim") && JSON.parse(options.body);
    if (body?.status) statuses.push(body.status);
    return { ok: true, json: async () => ({ granted: true, intents: [], claims: [] }) };
  });
  const cfg = { api: "https://example.invalid" };
  await run({ cwd: dir, hook_event_name: "UserPromptSubmit", session_id: "quota01", user_prompt: "Ship it", transcript_path: file }, cfg, "codex");
  assert.equal(statuses.at(-1).quota.used_percent, 85);
  await new Promise((resolve) => setTimeout(resolve, 2));
  await run({ cwd: dir, hook_event_name: "UserPromptSubmit", session_id: "quota01", user_prompt: "Next step" }, cfg, "codex");
  assert.equal(statuses.at(-1).task, "Next step");
  assert.equal(statuses.at(-1).quota.used_percent, 85);
  // Other tools don't read Codex session files.
  await run({ cwd: dir, hook_event_name: "UserPromptSubmit", session_id: "quota02", prompt: "Hi", transcript_path: file }, cfg, "claude-code");
  assert.equal("quota" in statuses.at(-1), false);
});
