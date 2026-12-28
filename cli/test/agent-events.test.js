// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { coordinatorHome } from "../test-support/coordinator.js";
import { agentCommand, runtimeEvents, runtimeFeed, runtimeRows } from "../src/agent-events.js";
import { createCoordinator, serve } from "../src/local.js";
import { parseArgs } from "../src/cli.js";

const session = "codex:demo";
const lease = state => ({ resource: "agents/" + session, session_id: session,
  status: { state, task: "Review docs", machine: "dev", waiting_reason: state === "waiting_for_you" ? "approval" : null } });

async function start(t) {
  coordinatorHome(t, "memro-runtime-");
  const server = await serve({ port: 0, cloud: null });
  t.after(() => server.close());
  return server;
}

test("watch reports an initial snapshot, transitions and no duplicate heartbeat", { timeout: 10000 }, async t => {
  const s = await start(t);
  const url = "http://127.0.0.1:" + s.port + "/coordination/runtime/stream";
  assert.equal((await fetch(url)).status, 401);
  await assert.rejects(runtimeEvents({ port: s.port, token: "wrong" }).next(), /verify/);
  const stream = runtimeEvents(s, AbortSignal.timeout(8000));
  t.after(() => stream.return());
  assert.deepEqual((await stream.next()).value, { type: "snapshot", agents: [] });
  const claim = s.coordinator.routes["POST /coordination/claim"];
  claim(lease("working"));
  assert.equal((await stream.next()).value.type, "agent.registered");
  assert.equal((await stream.next()).value.type, "agent.started");
  claim(lease("working"));
  await Promise.resolve();
  claim(lease("waiting_for_you"));
  const event = (await stream.next()).value;
  assert.equal(event.type, "agent.blocked");
  assert.equal(event.agent.waiting_reason, "approval");
  claim(lease("idle"));
  assert.equal((await stream.next()).value.type, "agent.idle");
  claim(lease("finished"));
  assert.equal((await stream.next()).value.type, "agent.completed");
  s.coordinator.routes["POST /coordination/release"](lease("finished"));
  const rows = [];
  await agentCommand(["wait", session, "--until", "completed"], async () => s, value => rows.push(JSON.parse(value)));
  assert.equal(rows[0].state, "completed");
  assert.equal(rows[0].task, "Review docs");
  assert.equal(rows[0].approved, undefined);
});

test("wait observes a later change, expires silently lost leases and fails on shutdown", { timeout: 10000 }, async t => {
  const s = await start(t);
  const claim = s.coordinator.routes["POST /coordination/claim"];
  claim(lease("idle"));
  const wait = state => agentCommand(["wait", session, "--until", state], async () => s, JSON.parse);
  const subscribed = () => new Promise(resolve => s.server.on("request", function seen(req) {
    if (req.url.endsWith("/stream")) { s.server.off("request", seen); resolve(); }
  }));
  const ready = subscribed();
  const blocked = wait("blocked");
  await ready;
  claim({ ...lease("waiting_for_you"), ttl_seconds: 1 });
  assert.equal((await blocked).state, "blocked");
  await assert.rejects(wait("completed"), /disconnected before completed/);
  const next = subscribed();
  const interrupted = assert.rejects(wait("completed"), /disconnected/);
  await next;
  s.close();
  await interrupted;
});

test("a live session wins over its old history and a file hold alone is not discovery", () => {
  const rows = runtimeRows([lease("working"), { ...lease("finished"), released_at: "2026-01-01" },
    { session_id: "other", resource: "repo/x" }, { session_id: session, resource: "repo/y" }]);
  assert.equal(rows.size, 1);
  assert.equal(rows.get(session).state, "working");
  assert.deepEqual(rows.get(session).files, ["repo/y"]);
  assert.deepEqual(parseArgs(["agent", "wait", session, "--until", "completed"]).args, ["wait", session, "--until", "completed"]);
  assert.deepEqual(parseArgs(["events", "--watch"]).args, ["--watch"]);
});

test("expired resumed session never falls back to its previous completion", () => {
  let at = Date.now();
  const now = () => at;
  const c = createCoordinator({ now });
  c.routes["POST /coordination/claim"](lease("finished"));
  c.routes["POST /coordination/release"](lease("finished"));
  at += 1000;
  c.routes["POST /coordination/claim"]({ ...lease("working"), ttl_seconds: 1 });
  at += 2000;
  const restarted = createCoordinator({ now, initial: c.snapshot() });
  assert.equal(runtimeRows(restarted.routes["GET /coordination/active"]({})[1].claims).has(session), false);
  assert.equal(restarted.syncPayload("dev").payload.history.length, 1);
});

test("shutdown cancels a queued update before ending subscribers", async () => {
  let claims = [], writes = 0;
  const feed = runtimeFeed(() => claims);
  feed.subscribe({ writeHead() {}, once() {}, write() { writes++; }, end() {} });
  claims = [lease("working")];
  feed.changed();
  feed.close();
  await Promise.resolve();
  assert.equal(writes, 1);
});

test("agent list cold-starts the installed restart-capable coordinator", { timeout: 20000 }, async t => {
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { execFileSync } = await import("../src/child.js");
  const { installHookFiles } = await import("../src/clients.js");
  const home = coordinatorHome(t, "memro-runtime-launch-");
  const dir = path.join(home, ".memro", "hooks");
  installHookFiles(dir);
  fs.writeFileSync(path.join(home, ".memro", "local.json"), '{"enabled":true}');
  const entry = path.join(dir, "memro-local.mjs");
  // Keep the installed implementation, but give its entry point a single
  // request lifetime and a free port. No detached process survives the test.
  fs.renameSync(entry, path.join(dir, "coordinator.mjs"));
  fs.writeFileSync(entry, `
    import { serve } from "./coordinator.mjs";
    import fs from "node:fs";
    setTimeout(() => process.exit(1), 15000).unref();
    const local = await serve({ port: 0, cloud: null });
    local.server.on("request", (req, res) => {
      if (req.url !== "/coordination/runtime/stream") return;
      res.once("close", () => {
        local.close();
        process.once("exit", code => fs.writeFileSync(new URL("./closed", import.meta.url), String(code)));
      });
    });
  `);
  const output = execFileSync(process.execPath, [fileURLToPath(new URL("../bin/memro.js", import.meta.url)), "agent", "list"],
    { cwd: home, env: { ...process.env, MEMRO_DISABLE_AUTO_UPDATE: "1" }, encoding: "utf8", timeout: 15000 });
  assert.deepEqual(JSON.parse(output), []);
  const closed = path.join(dir, "closed");
  const deadline = Date.now() + 4000;
  while (!fs.existsSync(closed) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(fs.readFileSync(closed, "utf8"), "0");
});
