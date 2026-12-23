// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";
import { createCoordinator } from "../src/local.js";
import { flushReports, handle, run, sessionOf } from "../src/hook.js";
import { readState, writeState } from "../src/status.js";

const session = "ses_1234567890abcdefgh";
const owner = sessionOf({ session_id: session }, "opencode");
const lease = (state, stamp, extra = {}) => ({
  resource: "agents/" + owner, session_id: owner, intent: state,
  status: { v: 1, machine: "studio", state, event_at_ms: stamp, ...extra },
});
const active = c => c.routes["GET /coordination/active"]()[1].claims;
const claim = (c, body) => c.routes["POST /coordination/claim"](body)[1];

test("OpenCode afterTool delivered after idle cannot turn the session back to working", async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "memro event order "));
  const original = process.env;
  process.env = { ...original, MEMRO_HOME: cwd, MEMRO_HOOKS_DIR: path.join(cwd, ".memro", "hooks"),
    MEMRO_DISABLE_CONFLICT_SCAN: "1", MEMRO_HOOK_WAIT_SECONDS: "0" };
  delete process.env.MEMRO_API_KEY;
  t.after(() => {
    process.env = original;
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  const c = createCoordinator();
  const writes = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const route = new URL(url).pathname;
    const body = opts.body ? JSON.parse(opts.body) : {};
    if (route === "/coordination/claim" && body.status) {
      writes.push(body);
      return Response.json(claim(c, body));
    }
    return Response.json({ claims: [], intents: [], results: [], granted: true });
  });
  const at = Date.now() - 1000;
  writeState(owner, { state: "working", repo: "shop", git_status_cwd: cwd, git_status_at: at,
    changed_files_at: at, changed_files: [], status: { state: "working" } });
  fs.writeFileSync(path.join(cwd, ".memro", "local.json"), '{"enabled":false}');
  const fire = async (event, stamp) => {
    await run({ ...event, cwd, session_id: session, memro_event_at_ms: stamp }, { api: "https://example.invalid" }, "opencode");
    await flushReports();
  };
  const afterTool = { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "node --test" },
    tool_response: "passed", exit_code: 0 };
  await fire({ hook_event_name: "Stop", stop_hook_active: true }, at + 2);
  await fire(afterTool, at + 1);
  assert.deepEqual(writes.map(b => [b.status.state, b.status.event_at_ms]), [["idle", at + 2]]);
  assert.equal(readState(owner).state, "idle");
  assert.equal(active(c)[0].status.state, "idle");
  await fire({ hook_event_name: "PreToolUse", tool_name: "Read", status_only: true }, at + 3);
  assert.equal(active(c)[0].status.state, "working");

  // This time the event starts first. Deliver idle during the probes,
  // before the hook writes its snapshot or sends its claim.
  let probed = false;
  await handle({ ...afterTool, cwd, session_id: session, memro_event_at_ms: at + 4 },
    { api: "https://example.invalid" }, "opencode", () => {
      probed = true;
      const current = readState(owner);
      const status = { ...current.status, state: "idle", event_at_ms: at + 5 };
      writeState(owner, { ...current, ...status, status });
      claim(c, { ...writes.at(-1), status, intent: "idle" });
      return { kind: "terminal" };
    });
  await flushReports();
  assert.equal(probed, true);
  assert.equal(readState(owner).event_at_ms, at + 5);
  assert.equal(active(c)[0].status.state, "idle");
  assert.deepEqual(writes.map(b => b.status.state), ["idle", "working"]);
});

test("an in-flight claim arriving after a newer stop keeps its label, expiry and private sync stamp", () => {
  let now = 5000;
  const c = createCoordinator({ now: () => now, shareIntents: false });
  const late = lease("working", 100);
  claim(c, lease("idle", 101, { task: "private task" }));
  const before = active(c);
  now += 2000;
  assert.equal(claim(c, late).ignored, true);
  assert.equal(claim(c, lease("working", 101)).ignored, true);
  assert.deepEqual(active(c), before);
  const sent = c.syncPayload("studio").payload.leases[0].status;
  assert.equal(sent.event_at_ms, 101);
  assert.equal(sent.state, "idle");
  assert.equal(sent.task, undefined);
  claim(c, lease("working", 102));
  assert.equal(active(c)[0].status.state, "working");
});

test("a late tool cannot resurrect a finished session, even after release and restart", () => {
  const c = createCoordinator();
  const end = lease("finished", 420);
  claim(c, end);
  assert.equal(claim(c, lease("working", 408)).ignored, true);
  c.routes["POST /coordination/release"](end);
  const next = createCoordinator({ initial: c.snapshot() });
  assert.equal(claim(next, lease("working", 409)).ignored, true);
  assert.equal(next.adopt({ ...lease("working", 409), session: owner, expires: Date.now() + 10000 }), false);
  assert.equal(next.syncPayload("studio").payload.leases.length, 0);
  assert.equal(active(next)[0].status.state, "finished");
  claim(next, lease("working", 421));
  assert.equal(next.syncPayload("studio").payload.leases[0].status.state, "working");
});

test("legacy and other-machine claims keep arrival order and file leases are unaffected", () => {
  const c = createCoordinator();
  claim(c, lease("idle", 200));
  claim(c, lease("working", 100, { machine: "other" }));
  assert.equal(active(c)[0].status.machine, "other");
  claim(c, lease("idle", undefined));
  assert.equal(active(c)[0].status.state, "idle");
  const file = { ...lease("idle", 200), resource: "shop/cart.ts" };
  claim(c, file);
  claim(c, { ...file, intent: "editing", status: lease("working", 50).status });
  assert.equal(active(c).find(r => r.resource === file.resource).reason, "editing");
});
