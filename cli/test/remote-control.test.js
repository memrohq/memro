// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "../test-support/workspace-env.js";
import { execFile } from "../src/child.js";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "memro-remote-control-"));
process.env.HOME = process.env.USERPROFILE = process.env.MEMRO_HOME = HOME;
process.env.MEMRO_TASK_RETRY_MS = "300";
const { createCoordinator, serve, startRemoteRunner } = await import("../src/local.js");
const { canonicalJson, executeRemoteCommand } = await import("../src/remote-runner.js");

const session = "codex:0123abcd4567";
const owner = { agent_id: "agent-1", owner_id: "user-1" };
const claim = (c, state = "working", extra = {}) => c.routes["POST /coordination/claim"]({ resource: "agents/" + session, session_id: session,
  intent: state + " [herdr main w1:p2@" + os.hostname() + "]", status: { v: 1, state, machine: os.hostname(), ...extra } })[1];
const settings = (value) => {
  fs.mkdirSync(path.join(HOME, ".memro"), { recursive: true });
  fs.writeFileSync(path.join(HOME, ".memro", "local.json"), JSON.stringify(value));
};
const until = async (check) => {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(check());
};

test("runs are only published while remote prompts are on, and never after they end", () => {
  for (const shareIntents of [true, false]) {
    const c = createCoordinator({ shareIntents });
    claim(c);
    const card = (who) => c.syncPayload("m1", who).payload.leases[0]?.status;
    assert.equal(card(null).run_id, undefined);
    const { agent_id, owner_id, run_id, generation, session_id } = card(owner);
    assert.deepEqual({ agent_id, owner_id, session_id }, { ...owner, session_id: session });
    assert.ok(run_id && generation);
    const [run] = c.controllableRuns("m1", owner);
    assert.deepEqual([run.run_id, run.generation, run.machine_id, run.state, run.session_name], [run_id, generation, "m1", "working", "main"]);
    assert.equal(run.team_control, undefined);
    claim(c, "idle");
    assert.equal(c.controllableRuns("m1", owner)[0].run_id, run_id, "the same run between turns");
    claim(c, "finished");
    assert.equal(c.controllableRuns("m1", owner).length, 0);
    assert.equal(card(owner).run_id, undefined);
    c.routes["POST /coordination/release"]({ resource: "agents/" + session, session_id: session });
    claim(c);
    assert.notEqual(c.controllableRuns("m1", owner)[0].generation, generation, "a new run is a new generation");
  }
});

async function coordinator(t, { remote, queued = () => true, who = { auth: "api_key", agent_id: "agent-1", user_id: "user-1" }, startRunner }) {
  settings(remote === undefined ? {} : { remote_control: remote });
  const seen = { whoami: 0, syncs: [] };
  const s = await serve({ port: 0, cloud: { api: "https://api.test", apiKey: "key" }, startRunner, fetchImpl: async (url, init) => {
    if (url.endsWith("/auth/whoami")) { seen.whoami++; return Response.json(who); }
    if (url.endsWith("/coordination/sync")) { seen.syncs.push(JSON.parse(init.body)); return Response.json({ presence: [], intents: [], commands_queued: queued() }); }
    return Response.json({ claims: [] });
  } });
  t.after(() => s.close());
  return { s, seen };
}

test("remote prompts stay off unless this machine's user turned them on", async (t) => {
  for (const remote of [undefined, false, "yes"]) {
    let started = 0;
    const { s, seen } = await coordinator(t, { remote, startRunner: async () => { started++; return true; } });
    claim(s.coordinator);
    const before = seen.syncs.length;
    await s.tick(true);
    await until(() => seen.syncs.length > before);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(started, 0);
    assert.equal(seen.whoami, 0);
    assert.ok(seen.syncs.every((sync) => sync.leases.every((lease) => !lease.status?.run_id)));
    s.close(); // The next case reuses this home and its exclusive writer lock.
  }
});

test("a key without a person behind it can't accept prompts", async (t) => {
  let started = 0;
  const { s, seen } = await coordinator(t, { remote: true, who: { auth: "api_key", agent_id: "agent-1", user_id: null }, startRunner: async () => { started++; return true; } });
  await s.tick(true);
  await until(() => seen.whoami > 0 && seen.syncs.length > 0);
  assert.equal(started, 0);
});

test("the runner starts once at launch, then only for queued commands, one at a time", async (t) => {
  let queued = false;
  const calls = [];
  let finish;
  const { s, seen } = await coordinator(t, { remote: true, queued: () => queued, startRunner: (options) => {
    calls.push(options);
    return new Promise((resolve) => { finish = resolve; });
  } });
  const sync = async () => { const n = seen.syncs.length; await s.tick(true); await until(() => seen.syncs.length > n); await new Promise((r) => setTimeout(r, 20)); };
  await until(() => calls.length === 1);
  finish(true);
  claim(s.coordinator);
  await sync();
  assert.equal(calls.length, 1, "nothing queued");
  queued = true;
  await sync();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].machineId, s.machine);
  assert.equal(calls[1].runs[0].session_id, session);
  assert.equal(calls[1].runs[0].run_id, seen.syncs.at(-1).leases[0].status.run_id, "the runner checks the run the server saw");
  await sync();
  assert.equal(calls.length, 2, "still busy");
  finish(true);
});

test("the real runner process delivers a signed prompt to the inbox and never shows the key", async (t) => {
  const key = "memro_sk_secret";
  const run = { run_id: "r1", generation: "g1", session_id: session, machine_id: "m1", ...owner, state: "working" };
  const command = { action: "prompt", agent_id: owner.agent_id, command_id: "c1", expires_at: Date.now() + 60_000, generation: "g1",
    machine_id: "m1", run_id: "r1", sender_id: owner.owner_id, session_id: session, text: "caf\u00e9 <b> & \u2028" };
  const signature = createHmac("sha256", key).update(canonicalJson(command)).digest("hex");
  const posts = [];
  let commands = [{ ...command, signature }];
  let status = 200;
  const api = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.method === "POST") posts.push([req.url, JSON.parse(raw), req.headers.authorization]);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ commands }));
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => api.close());
  const options = { api: `http://127.0.0.1:${api.address().port}`, key, machineId: "m1", runs: [run] };
  assert.equal(await startRemoteRunner(options), true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0][0], "/coordination/intent");
  assert.equal(posts[0][1].resource, "inbox/" + session);
  assert.equal(posts[0][1].intent, command.text);
  assert.equal(posts[0][2], "Bearer " + key);
  assert.equal(await startRemoteRunner(options), true);
  assert.equal(posts.length, 1, "the journal survives between processes");
  status = 500;
  commands = [];
  assert.equal(await startRemoteRunner(options), false, "a failed poll is retried");
});

test("memro-cli local remote changes only its own setting", async () => {
  settings({ enabled: true, token: "keep", share_intents: false });
  const cli = (...args) => new Promise((resolve, reject) => execFile(process.execPath,
    [fileURLToPath(new URL("../bin/memro.js", import.meta.url)), "local", ...args], { env: process.env },
    (error, stdout) => error ? reject(error) : resolve(stdout)));
  const read = () => JSON.parse(fs.readFileSync(path.join(HOME, ".memro", "local.json"), "utf8"));
  assert.match(await cli(), /other devices: off/);
  await cli("remote", "on");
  assert.deepEqual(read(), { enabled: true, token: "keep", share_intents: false, remote_control: true });
  assert.match(await cli(), /other devices: accepted/);
  await cli("remote", "off");
  assert.equal(read().remote_control, false);
  await assert.rejects(cli("remote", "maybe"));
});

test.after(() => fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));

test("a ready task for an agent here starts at the next sync, and again once a busy agent goes idle (#544)", async (t) => {
  settings({ start_tasks: true });
  let readyAt = null;
  const pickups = [];
  const syncs = [];
  const s = await serve({ port: 0, cloud: { api: "https://api.test", apiKey: "key" },
    startRunner: async (options, script) => { if (script === "./task-pickup.js") pickups.push(options.runs.map((run) => run.session_id)); return true; },
    fetchImpl: async (url, init) => {
      if (url.endsWith("/coordination/sync")) { syncs.push(JSON.parse(init.body)); return Response.json({ presence: [], intents: [], tasks_ready_at: readyAt }); }
      return Response.json({ claims: [] });
    } });
  t.after(() => s.close());
  const sync = async () => { const n = syncs.length; await s.tick(true); await until(() => syncs.length > n); await new Promise((r) => setTimeout(r, 20)); };
  claim(s.coordinator, "idle", { workspace: { verified: true } });
  await sync();
  assert.equal(syncs.at(-1).host, os.hostname(), "tasks are pinned by hostname");
  assert.equal(pickups.length, 0, "no ready task");
  readyAt = "2026-12-28T17:00:00Z";
  await sync();
  assert.deepEqual(pickups, [[session]]);
  await sync();
  assert.equal(pickups.length, 1, "the same task is not retried at once");
  claim(s.coordinator, "working", { workspace: { verified: true } });
  readyAt = "2026-12-28T17:00:05Z";
  await sync();
  assert.equal(pickups.length, 1, "a working agent is not woken");
  claim(s.coordinator, "idle", { workspace: { verified: true } });
  await new Promise((r) => setTimeout(r, 350));
  await sync();
  assert.deepEqual(pickups.at(-1), [session], "the waiting task is offered once the agent is idle");
});

test("remote prompts match the attempt advertised by a supervised worker", async () => {
  for (const shareIntents of [true, false]) {
    const c = createCoordinator({ shareIntents });
    claim(c, "idle", { task_id: "tsk_current", attempt_id: "att_current",
      workspace: { verified: true, kind: "t3", id: "thread1" } });
    const card = c.syncPayload("m1", owner).payload.leases[0].status;
    assert.equal(card.attempt_id, shareIntents ? "att_current" : undefined);
    const calls = [];
    const options = { machineId: "m1", runs: c.controllableRuns("m1", owner),
      has: bin => bin === "t3", run: (bin, args) => calls.push([bin, args]) };
    const command = { ...card, machine_id: "m1", sender_id: owner.owner_id, action: "prompt", text: "continue" };
    assert.equal((await executeRemoteCommand({ ...command, attempt_id: "att_old" }, options)).status, "rejected");
    assert.deepEqual(calls, []);
    assert.equal((await executeRemoteCommand(command, options)).status, "applied");
    assert.deepEqual(calls, [["t3", ["thread", "send", "thread1", "continue"]]]);
  }
});
