// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "memro-task-wake-"));
process.env.HOME = process.env.USERPROFILE = process.env.MEMRO_HOME = HOME;
process.env.MEMRO_TASK_CHECK_MS = "60";
delete process.env.MEMRO_HOOKS_DIR;
const { serve, startRemoteRunner } = await import("../src/local.js");
const { writeState } = await import("../src/status.js");
test.after(() => fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));

const session = "codex:0123abcd4567";
const settings = (extra) => {
  fs.mkdirSync(path.join(HOME, ".memro"), { recursive: true });
  fs.writeFileSync(path.join(HOME, ".memro", "local.json"), JSON.stringify(extra));
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the coordinator checks for tasks only when that is on and an agent is idle in a verified window", async (t) => {
  settings({});
  const calls = [];
  const s = await serve({ port: 0, cloud: { api: "https://api.test", apiKey: "key" }, fetchImpl: async () => Response.json({ presence: [], intents: [], claims: [] }),
    startRunner: async (...args) => { calls.push(args); return true; } });
  t.after(() => s.close());
  const claim = (state, verified = true) => s.coordinator.routes["POST /coordination/claim"]({ resource: "agents/" + session, session_id: session, intent: state,
    status: { v: 1, state, repo: "memro", event_at_ms: Date.now(), workspace: { kind: "herdr", id: "w1:p2", verified } } });
  const quiet = async (why) => { await wait(120); calls.length = 0; await wait(250); assert.equal(calls.length, 0, why); };
  claim("idle");
  await quiet("off by default");
  fs.writeFileSync(path.join(HOME, ".memro", "local.json"), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(HOME, ".memro", "local.json"), "utf8")), start_tasks: true }));
  for (let i = 0; i < 200 && !calls.length; i++) await wait(25);
  const [options, script] = calls[0];
  assert.equal(script, "./task-pickup.js");
  assert.deepEqual([options.runs[0].session_id, options.runs[0].repo], [session, "memro"]);
  assert.equal(options.local.url, `http://127.0.0.1:${s.port}`);
  claim("working");
  await quiet("busy");
  claim("idle", false);
  await quiet("unverified window");
});

test("the real wake process asks Memro for ready tasks", async (t) => {
  settings({ start_tasks: true });
  writeState(session, { state: "idle", asked: false, at: Date.now() - 120_000 });
  const seen = [];
  const api = http.createServer((req, res) => { seen.push([req.url, req.headers.authorization]); res.setHeader("Content-Type", "application/json"); res.end('{"tasks":[]}'); });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => api.close());
  const options = { api: `http://127.0.0.1:${api.address().port}`, key: "secret", runs: [{ session_id: session, repo: "memro", state: "idle", workspace: { kind: "herdr", id: "w1:p2", verified: true } }] };
  assert.equal(await startRemoteRunner(options, "./task-pickup.js"), true);
  assert.deepEqual(seen, [["/coordination/tasks?state=ready", "Bearer secret"]]);
});
