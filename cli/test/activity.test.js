// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { tempDir } from "../test-support/temp.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import "../test-support/workspace-env.js";

process.env.MEMRO_HOME = tempDir("memro-activity-home-");
process.env.MEMRO_HOOKS_DIR = tempDir("memro-activity-test-");
const { shareActivity } = await import("../src/hook.js");

test("shareActivity posts prompt, step and reply lines, redacted, and pauses after a 403", async () => {
  const posts = [];
  const ok = async (cfg, route, json) => {
    if (route === "/coordination/settings") return { share_activity: true };
    posts.push({ route, json });
  };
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

test("full replies require confirmed sharing and never leave an offline or opted-out machine", async () => {
  const reply = [{ kind: "message", text: "Private reply".repeat(200) }];
  const requests = [];
  const request = async (_, route, payload) => {
    requests.push({ route, payload });
    return { share_activity: true };
  };
  await shareActivity({ localOnly: true }, "offline", reply, request);
  const prefs = path.join(process.env.MEMRO_HOME, ".memro", "local.json");
  fs.mkdirSync(path.dirname(prefs), { recursive: true });
  fs.writeFileSync(prefs, JSON.stringify({ share_intents: false }));
  try { await shareActivity({}, "private", reply, request); }
  finally { fs.unlinkSync(prefs); }
  assert.deepEqual(requests, []);
  for (const setting of [false, undefined, "true", "timeout"]) {
    const seen = [];
    await shareActivity({}, "test", reply, async (_, route, payload) => {
      seen.push([route, payload]);
      if (setting === "timeout") throw new Error("timeout");
      return { share_activity: setting };
    });
    assert.deepEqual(seen, [["/coordination/settings", undefined]]);
  }
});

test("reply bound counts Unicode characters, includes its marker and redacts before cutting", async () => {
  const messages = [];
  const send = async (_, route, data) => {
    if (route === "/coordination/settings") return { share_activity: true };
    messages.push(...data.activity.map(l => l.text));
  };
  const exact = "🔧".repeat(20000);
  await shareActivity({}, "test", [exact, exact + "x", "a".repeat(19989) + " sk-" + "X".repeat(20)].map(text => ({ kind: "message", text })), send);
  assert.deepEqual(messages, [exact, "🔧".repeat(19990) + "…truncated", "a".repeat(19989) + " [redacted]"]);
});
