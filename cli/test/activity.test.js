// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";

process.env.MEMRO_HOOKS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "memro-activity-test-"));
const { shareActivity } = await import("../src/hook.js");

test("shareActivity posts prompt, step and reply lines, redacted, and pauses after a 403", async () => {
  const posts = [];
  const ok = async (cfg, route, json) => { posts.push({ route, json }); return null; };
  await shareActivity({}, "claude-code:aa", [
    { kind: "prompt", text: "deploy with token=abc123secret" },
    { kind: "step", text: "" }, // empty lines are dropped
    { kind: "message", text: "Done." },
  ], ok);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].route, "/coordination/activity");
  assert.deepEqual(posts[0].json.activity.map((l) => l.kind), ["prompt", "message"]);
  assert.ok(posts[0].json.activity.every((l) => l.session === "claude-code:aa"));
  assert.ok(!posts[0].json.activity[0].text.includes("abc123secret"), posts[0].json.activity[0].text);

  // Sharing off: the server refuses, and the next events don't call at all.
  let calls = 0;
  const refused = async () => { calls++; throw Object.assign(new Error("403"), { status: 403 }); };
  await shareActivity({}, "codex:bb", [{ kind: "step", text: "Running npm test" }], refused);
  await shareActivity({}, "codex:bb", [{ kind: "step", text: "Editing a.js" }], refused);
  assert.equal(calls, 1);

  // A network failure doesn't pause sharing.
  fs.rmSync(path.join(process.env.MEMRO_HOOKS_DIR, "activity-off"), { force: true });
  let tries = 0;
  const offline = async () => { tries++; throw new Error("fetch failed"); };
  await shareActivity({}, "codex:bb", [{ kind: "step", text: "a" }], offline);
  await shareActivity({}, "codex:bb", [{ kind: "step", text: "b" }], offline);
  assert.equal(tries, 2);
});
