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
  // node:test runs after hooks in registration order. Release SQLite first.
  let server;
  t.after(() => server?.close());
  coordinatorHome(t, "memro-runtime-");
  server = await serve({ port: 0, cloud: null });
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

test("the standalone coordinator refuses port zero without a SQLite writer lock", {
  skip: !process.allowedNodeEnvironmentFlags.has("--no-experimental-sqlite"),
}, async t => {
  const { spawnSync } = await import("../src/child.js");
  const { fileURLToPath } = await import("node:url");
  const home = coordinatorHome(t, "memro-runtime-no-sqlite-");
  const child = spawnSync(process.execPath, ["--no-experimental-sqlite", fileURLToPath(new URL("../src/local.js", import.meta.url))], {
    cwd: home, env: { ...process.env, MEMRO_LOCAL_PORT: "0" }, encoding: "utf8", timeout: 5000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 1);
  assert.match(child.stderr, /MEMRO_LOCAL_PORT=0 requires node:sqlite/);
});

test("two agent list launches wait for the installed writer-lock winner", { timeout: 20000 }, async t => {
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { spawn } = await import("../src/child.js");
  const { once } = await import("node:events");
  const home = coordinatorHome(t, "memro-runtime-launch-");
  const state = path.join(home, ".memro");
  const dir = path.join(state, "hooks");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "local.json"), '{"enabled":true}');
  // Let the daemon own the ephemeral bind, without a close/rebind race.
  const registration = path.join(state, "local.json");
  // Hold the shared read lock that a competing SQLite opener briefly takes.
  // This makes the collision deterministic without timing the two children.
  const { DatabaseSync } = await import("node:sqlite");
  const reader = new DatabaseSync(path.join(state, "local-writer.sqlite"));
  try {
    reader.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
    // The CLI starts a detached grandchild. Wait for the CLI's exit, not EOF
    // on a pipe that a Windows descendant could keep open until home cleanup.
    // Race startup, not hook installation. Hold the actual SQLite writer
    // until its competitor observes SQLITE_BUSY, then delay registration.
    const { installHookFiles } = await import("../src/clients.js");
    installHookFiles(dir);
    const preload = path.join(home, "cold-start.cjs");
    const lost = path.join(home, "lost-lock");
    fs.writeFileSync(preload, `
      if (process.argv[1]?.endsWith("memro-local.mjs")) {
        const fs = require("node:fs");
        const lost = require("node:path").join(__dirname, "lost-lock");
        const proto = require("node:sqlite").DatabaseSync.prototype;
        const exec = proto.exec;
        const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
        proto.exec = function(sql) {
          if (sql !== "BEGIN EXCLUSIVE" && sql !== "BEGIN IMMEDIATE") return exec.call(this, sql);
          try { exec.call(this, sql); } catch (err) {
            if (err.errcode === 5) fs.writeFileSync(lost, String(process.pid));
            throw err;
          }
          fs.writeFileSync(require("node:path").join(__dirname, "won-lock"), String(process.pid));
          const limit = Date.now() + 5000;
          while (!fs.existsSync(lost) && Date.now() < limit) sleep(20);
          sleep(2500);
        };
      }
    `);
    async function launch(id) {
      const output = path.join(home, "list-" + id + ".json");
      const fd = fs.openSync(output, "w");
      try {
        const child = spawn(process.execPath, [fileURLToPath(new URL("../bin/memro.js", import.meta.url)), "agent", "list"],
          { cwd: home, env: { ...process.env, NODE_OPTIONS: `--require="${preload.replaceAll("\\", "/")}"`, MEMRO_HOME: ".", MEMRO_API_KEY: "observer-fixture", MEMRO_API_URL: "http://127.0.0.1:1", MEMRO_LOCAL_PORT: "0", MEMRO_DISABLE_AUTO_UPDATE: "1" },
            stdio: ["ignore", fd, "pipe"], timeout: 15000, signal: t.signal });
        let diagnostic = "";
        child.stderr.on("data", chunk => { diagnostic += chunk; });
        const [code, signal] = await once(child, "exit");
        assert.equal(code, 0, "agent list exited with " + (signal || code) + " " + diagnostic);
      } finally {
        fs.closeSync(fd);
      }
      assert.deepEqual(JSON.parse(fs.readFileSync(output, "utf8")), []);
    }
    // Wait for both exits before removing the winner's registration, even
    // when the other CLI failed early.
    const runs = await Promise.allSettled([launch(1), launch(2)]);
    assert.ok(fs.existsSync(lost), "expected one launcher to lose the writer lock");
    const won = path.join(home, "won-lock");
    assert.ok(fs.existsSync(won), "neither daemon acquired the writer lock");
    const local = JSON.parse(fs.readFileSync(registration, "utf8"));
    assert.equal(local.pid, Number(fs.readFileSync(won, "utf8")), "writer did not publish its listener");
    for (const run of runs) if (run.status === "rejected") throw run.reason;
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).type, "module");
    reader.exec("ROLLBACK");
    assert.throws(() => reader.exec("BEGIN EXCLUSIVE"), { errcode: 5 }, "a second writer must still be excluded");
    const { port } = local;
    assert.ok(Number.isInteger(port) && port > 0 && port !== 47817);
    const memory = await fetch("http://127.0.0.1:" + port + "/search?query=fixture", {
      headers: { Authorization: "Bearer " + local.token }, signal: AbortSignal.timeout(2000),
    });
    assert.equal(memory.status, 200, "observer overrides must not switch an offline daemon to cloud");
    await memory.text();
  } finally {
    reader.close();
    let port;
    try { ({ port } = JSON.parse(fs.readFileSync(registration, "utf8"))); } catch { /* startup failed */ }
    fs.rmSync(registration, { force: true });
    const deadline = Date.now() + 5000;
    while (port && port !== 47817) {
      const response = await fetch("http://127.0.0.1:" + port + "/health", { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (!response) break;
      await response.body?.cancel();
      assert.ok(Date.now() < deadline, "coordinator outlived its registration");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
});

test("shutdown cannot wait for a reader that stopped draining", () => {
  let destroyed = false;
  const feed = runtimeFeed(() => []);
  feed.subscribe({ writeHead() {}, once() {}, write() { this.writableNeedDrain = true; },
    destroy() { destroyed = true; } });
  feed.close();
  assert.equal(destroyed, true);
});

test("a local wait never picks up another machine's session or files", () => {
  const peer = { ...lease("finished"), machine: "peer" };
  const rows = runtimeRows([lease("working"), peer,
    { machine: "peer", resource: "repo/peer", session_id: session },
    { resource: "repo/local", session_id: session }]);
  assert.equal(rows.get(session).state, "working");
  assert.deepEqual(rows.get(session).files, ["repo/local"]);
  assert.equal(runtimeRows([peer]).size, 0);
});

test("a replacement lease disconnects the previous wait before its completion", async () => {
  let claims = [{ ...lease("working"), lease_id: "first" }];
  const events = [];
  const feed = runtimeFeed(() => claims);
  feed.subscribe({ writeHead() {}, once() {}, write(line) { events.push(JSON.parse(line)); }, end() {} });
  claims = [{ ...lease("finished"), lease_id: "second" }];
  feed.changed();
  await Promise.resolve();
  feed.close();
  assert.deepEqual(events.slice(1).map(e => [e.type, e.agent.run_id]), [
    ["agent.disconnected", "first"], ["agent.registered", "second"], ["agent.completed", "second"],
  ]);
});

test("a delayed terminal result cannot end a newer run or release its files", () => {
  const c = createCoordinator();
  const claim = c.routes["POST /coordination/claim"];
  const active = () => c.routes["GET /coordination/active"]({})[1].claims;
  claim(lease("working"));
  const previous = active()[0];
  c.routes["POST /coordination/release"](lease("working"));
  claim(lease("working"));
  claim({ session_id: session, resource: "repo/new.js" });
  c.endSession(session, previous);
  assert.equal(active().find(x => x.resource === previous.resource).status.state, "working");
  assert.ok(active().some(x => x.resource === "repo/new.js"));
  c.endSession(session, active().find(x => x.resource === previous.resource));
  assert.equal(active().find(x => x.resource === previous.resource).status.state, "finished");
  assert.ok(!active().some(x => x.resource === "repo/new.js"));
});
