// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture } from "./fixture.mjs";

test("a replaced wait survives restart and a late update cannot revive it after work resumes", async t => {
  const { request, run, start, stop } = fixture(t);
  run(["--init"]);
  await start();
  await request("claim", { session_id: "bob", resource: "agents/bob", status: { state: "working" } });
  const wait = {
    state: "waiting_for_you", waiting_reason: "approval", machine: "laptop",
    state_since: "2026-12-01T12:00:00.001Z", task: "checkout",
    approval: { tool: "edit" }, action_digest: "same-edit",
  };
  const update = (request_id, event_at_ms, now_at) => request("claim", {
    resource: "agents/alice", session_id: "alice",
    status: { ...wait, request_id, event_at_ms, now_at },
  });
  const status = async () => {
    const rows = (await request("active")).claims.filter(c => c.resource === "agents/alice");
    assert.equal(rows.length, 1);
    return rows[0].status;
  };

  await update("first", 10);
  await update("replacement", 20, wait.state_since);
  await stop();
  await start();
  assert.equal((await update("first", 10)).ignored, true);
  assert.equal((await status()).request_id, "replacement");
  const view = run(["board"]);
  assert.match(view, /! alice.*waiting_for_you[\s\S]*Waiting  approval[\s\S]*bob.*working/);
  assert.doesNotMatch(view, /same-edit|replacement/);

  await update("replacement", 30, "2026-12-01T12:00:00.002Z");
  await stop();
  await start();
  assert.equal((await update("replacement", 20)).ignored, true);
  const resumed = await status();
  assert.equal(resumed.state, "working");
  assert.equal(resumed.task, "checkout");
  assert.equal(resumed.waiting_reason, null);
  for (const key of ["request_id", "action_digest", "approval"]) assert.ok(!Object.hasOwn(resumed, key));
  assert.doesNotMatch(run(["board"]), /waiting_for_you|Waiting  approval/);
});

test("a corrupt receipt fails visibly and releases the lock without swallowing new messages", async t => {
  const { call, run, start, dir } = fixture(t);
  run(["--init"]);
  await start();
  const first = call("send", "alice", "same text");
  assert.deepEqual(call("inbox", "--read").map(m => m.id), [first]);
  const file = path.join(dir, "hooks", "seen-alice.json");
  const saved = fs.readFileSync(file);
  const next = call("send", "alice", "same text");
  assert.notEqual(first, next);
  call("send", "alice2", "other session");
  fs.writeFileSync(file, "[");
  assert.throws(() => run(["inbox", "--read"]), e => e.status === 1 && !e.stdout);
  assert.equal(fs.readFileSync(file, "utf8"), "[");
  assert.equal(fs.existsSync(file + ".lock"), false);
  fs.writeFileSync(file, saved);
  assert.deepEqual(call("inbox", "--read").map(m => m.id), [next]);
  assert.deepEqual(call("inbox", "--read"), []);
});

test("the listener assigns message identity and clamps expiry from its own clock", async t => {
  const { request, run, start } = fixture(t);
  run(["--init"]);
  await start();
  for (const [ttl_seconds, seconds] of [[-1, 60], [0, 7200], [90, 90], [86401, 86400]]) {
    const row = await request("intent", {
      session_id: "bob", resource: "inbox/alice", intent: "hello", ttl_seconds,
      id: "client-id", trust: "verified", expires_at: "2099-01-01T00:00:00Z",
    });
    assert.ok(row.id && row.id !== "client-id");
    assert.ok(!Object.hasOwn(row, "trust"));
    assert.equal(Date.parse(row.expires_at) - Date.parse(row.created_at), seconds * 1000);
  }
});
