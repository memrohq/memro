// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canonicalJson, pollRemoteCommands, REMOTE_RUNNER_ROUTES, verifyCommandSignature } from "../src/remote-runner.js";

const key = "test-key";
const session = "codex:0123abcd4567";
const base = { command_id: "c1", machine_id: "machine-a", run_id: "r1", agent_id: "agent", session_id: session, generation: "g1", sender_id: "owner", action: "prompt", text: "continue", expires_at: 61_000 };
const sign = (command) => ({ ...command, signature: createHmac("sha256", key).update(canonicalJson(command)).digest("hex") });
const run = { run_id: "r1", machine_id: "machine-a", agent_id: "agent", session_id: session, generation: "g1", owner_id: "owner", team_control: false, state: "idle", workspace: { kind: "herdr", id: "w1:p2", verified: true }, session_name: "main" };
const pane = { pane_id: "w1:p2", agent: "codex", agent_status: "idle", agent_session: { value: session } };

/** One runner with a fake account API and fake programs. */
async function runner(t, { commands = [sign(base)], runs = [run], agents = [pane], installed = ["herdr"], exec, onPost = () => 204 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memro-remote-runner-"));
  const home = process.env.MEMRO_HOME;
  process.env.MEMRO_HOME = dir; // no T3 installed under the real home
  t.after(async () => {
    if (home === undefined) delete process.env.MEMRO_HOME; else process.env.MEMRO_HOME = home;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const r = { commands, runs, agents, now: 1000, calls: [], receipts: [], inbox: [], journalPath: path.join(dir, ".memro", "journal.json") };
  r.prompts = () => r.calls.filter(([, args]) => !args.includes("list"));
  r.journal = async () => JSON.parse(await fs.readFile(r.journalPath, "utf8")).commands;
  const fetchImpl = async (url, init = {}) => {
    assert.equal(init.headers.Authorization, "Bearer " + key);
    const route = url.replace("https://api", "");
    if (init.method !== "POST") return Response.json({ commands: r.commands });
    const body = JSON.parse(init.body);
    (route === REMOTE_RUNNER_ROUTES.receipt ? r.receipts : r.inbox).push(body);
    const status = await onPost(route, body);
    return new Response(status === 204 ? null : "{}", { status });
  };
  const program = (bin, args, options) => {
    r.calls.push([bin, args, options]);
    if (args.includes("list")) return JSON.stringify({ result: { agents: r.agents } });
    return exec ? exec(bin, args) : "";
  };
  r.poll = () => pollRemoteCommands({ api: "https://api", key, machineId: "machine-a", runs: r.runs, fetchImpl, run: program,
    has: (name) => installed.includes(name), now: () => r.now, journalPath: r.journalPath });
  return r;
}

test("routes stay together and canonical JSON sorts nested object keys", () => {
  assert.equal(REMOTE_RUNNER_ROUTES.poll("machine a"), "/coordination/commands?machine_id=machine%20a");
  assert.equal(canonicalJson({ z: 1, nested: { b: 2, a: 1 }, a: 0 }), '{"a":0,"nested":{"a":1,"b":2},"z":1}');
});

test("the signature covers the server's exact bytes, unicode and HTML characters included", () => {
  // Written out by hand in the server's field order, not built by canonicalJson.
  const text = "caf\u00e9 \u2028 <b> & \ud83d\ude80 \"q\" \\ \n";
  const bytes = '{"action":"prompt","agent_id":"agent","command_id":"c1","expires_at":61000,"generation":"g1","machine_id":"machine-a","run_id":"r1","sender_id":"owner","session_id":"' + session
    + '","text":"caf\u00e9 \u2028 <b> & \ud83d\ude80 \\"q\\" \\\\ \\n"}';
  const signature = createHmac("sha256", key).update(bytes, "utf8").digest("hex");
  assert.equal(verifyCommandSignature({ ...base, text, signature }, key), true);
  assert.equal(verifyCommandSignature({ ...base, text: text + "!", signature }, key), false);
  assert.equal(verifyCommandSignature({ ...base, text, signature }, "another-key"), false);
  assert.equal(verifyCommandSignature({ ...base, text }, key), false);
});

test("an owner's prompt runs in their verified herdr pane and is receipted", async (t) => {
  const r = await runner(t);
  const [receipt] = await r.poll();
  assert.equal(receipt.status, "applied");
  assert.deepEqual(r.calls.map(([bin, args]) => [bin, ...args]), [
    ["herdr", "--session", "main", "agent", "list"],
    ["herdr", "--session", "main", "agent", "prompt", "w1:p2", "continue"],
  ]);
  assert.deepEqual(r.receipts, [receipt]);
  assert.equal(r.inbox.length, 0);
});

test("other people need team control, and a run without a known owner refuses everyone", async (t) => {
  const from = (id, run_id, sender_id) => sign({ ...base, command_id: id, run_id, sender_id });
  const r = await runner(t, {
    commands: [from("closed", "r1", "admin"), from("open", "r2", "admin"), from("unowned", "r3", "owner"), from("no-sender", "r2", undefined)],
    runs: [run, { ...run, run_id: "r2", team_control: true }, { ...run, run_id: "r3", owner_id: undefined, team_control: true }],
  });
  assert.deepEqual((await r.poll()).map((x) => [x.command_id, x.status]),
    [["closed", "rejected"], ["open", "applied"], ["unowned", "rejected"], ["no-sender", "rejected"]]);
  assert.equal(r.prompts().length, 1);
});

test("every rejected command case is receipted and none prompts", async (t) => {
  const command = (id, extra) => sign({ ...base, command_id: id, ...extra });
  const commands = [
    command("other-machine", { machine_id: "machine-b", run_id: "r2" }),
    command("not-opted-in", { run_id: "r3", sender_id: "admin" }),
    command("stale-generation", { run_id: "r4", generation: "g-new" }),
    command("stale-attempt", { run_id: "r4", attempt_id: "old" }),
    command("changed-herdr-session", { run_id: "r5" }),
    command("approve-no-delegate", { run_id: "r6", action: "approve", request_id: "q1", action_digest: "d1", sender_id: "admin" }),
    command("stop-unsupported", { run_id: "r7", action: "stop" }),
    command("unknown-action", { run_id: "r7", action: "shell" }),
  ];
  const runs = ["r2", "r3", "r4", "r5", "r6", "r7"].map((run_id) => ({ ...run, run_id, team_control: run_id === "r6", delegates: [] }));
  const r = await runner(t, { commands, runs, agents: [{ ...pane, agent_session: { value: "codex:ffff00001111" } }] });
  const receipts = await r.poll();
  assert.equal(r.prompts().length, 0);
  assert.equal(r.inbox.length, 0);
  assert.deepEqual(r.receipts.map((x) => x.command_id), commands.map((x) => x.command_id));
  assert.deepEqual(r.receipts, receipts);
  assert.ok(receipts.every((x) => x.status === "rejected"));
});

test("without herdr, Orca or T3 the prompt waits in the agent's inbox and is not called applied", async (t) => {
  for (const workspace of [run.workspace, { kind: "terminal", id: "tty1", verified: false }, undefined]) {
    const r = await runner(t, { installed: [], runs: [{ ...run, workspace }] });
    const [receipt] = await r.poll();
    assert.equal(receipt.status, "delivered");
    assert.deepEqual(r.inbox, [{ resource: "inbox/" + session, session_id: "user", ttl_seconds: 60, intent: "continue" }]);
    assert.equal(r.calls.length, 0);
    await r.poll(); // the server offers it again until it expires
    assert.equal(r.inbox.length, 1);
    assert.equal(r.receipts.length, 0);
  }
});

test("a teammate's inbox prompt is not shown as the owner's own words", async (t) => {
  const r = await runner(t, { installed: [], commands: [sign({ ...base, sender_id: "admin" })], runs: [{ ...run, team_control: true }] });
  await r.poll();
  assert.equal(r.inbox[0].session_id, "teammate");
  assert.match(r.inbox[0].intent, /^From a teammate .*: continue$/);
});

test("a busy pane, an unidentified pane and a stopped herdr all fall back to the inbox", async (t) => {
  const { agent_session: _, ...anonymous } = pane;
  for (const agents of [[{ ...pane, agent_status: "working" }], [anonymous], null]) {
    const r = await runner(t, { agents });
    if (!agents) r.agents = { get length() { throw Error("herdr is down"); } };
    assert.equal((await r.poll())[0].status, "delivered");
    assert.equal(r.prompts().length, 0);
    assert.equal(r.inbox.length, 1);
  }
});

test("a verified T3 thread gets the prompt as one argument", async (t) => {
  const text = 'a & b "c" $(d) `e` %PATH%';
  const r = await runner(t, { installed: ["t3"], commands: [sign({ ...base, text })], runs: [{ ...run, workspace: { kind: "t3", id: "mcp:1", verified: true } }] });
  assert.equal((await r.poll())[0].status, "applied");
  assert.deepEqual(r.calls[0].slice(0, 2), ["t3", ["thread", "send", "mcp:1", text]]);
  assert.ok(!r.calls[0][2].shell);
});

test("Orca gets the prompt directly, but never through cmd.exe", async (t) => {
  const orca = { ...run, workspace: { kind: "orca", id: "term_1", verified: true } };
  const name = process.platform === "win32" ? "orca.exe" : process.platform === "linux" ? "orca-ide" : "orca";
  const direct = await runner(t, { installed: [name], runs: [orca] });
  assert.equal((await direct.poll())[0].status, "applied");
  assert.deepEqual(direct.calls[0][1].slice(0, 7), ["terminal", "send", "--terminal", "term_1", "--text", "continue", "--enter"]);
  if (process.platform !== "win32") return;
  const cmd = await runner(t, { installed: ["orca.cmd"], runs: [orca], commands: [sign({ ...base, text: 'x" & calc & "' })] });
  assert.equal((await cmd.poll())[0].status, "delivered");
  assert.equal(cmd.calls.length, 0);
});

test("text that looks like an option or carries terminal controls only goes to the inbox", async (t) => {
  for (const text of ["--wait", "ok\x1b[201~\rrm -rf .", "stop\x03", "nul\0"]) {
    const r = await runner(t, { commands: [sign({ ...base, text })] });
    assert.equal((await r.poll())[0].status, "delivered", JSON.stringify(text));
    assert.equal(r.calls.length, 0);
    assert.equal(r.inbox[0].intent, text);
  }
});

test("an unconfirmed submission is failed, never sent a second way and never leaks the prompt", async (t) => {
  const r = await runner(t, { commands: [sign({ ...base, text: "private words" })],
    exec: () => { throw Object.assign(Error("Command failed: herdr agent prompt w1:p2 private words"), { code: "ETIMEDOUT" }); } });
  const [receipt] = await r.poll();
  assert.equal(receipt.status, "failed");
  assert.match(receipt.reason, /outcome unknown.*not retried/);
  assert.doesNotMatch(receipt.reason, /private/);
  await r.poll();
  assert.equal(r.prompts().length, 1);
  assert.equal(r.inbox.length, 0);
});

test("a launch that certainly sent nothing falls back to the inbox", async (t) => {
  for (const error of [{ code: "ENOENT" }, { status: 1, stderr: '{"error":{"code":"agent_blocked"}}' }]) {
    const r = await runner(t, { exec: () => { throw Object.assign(Error("x"), error); } });
    assert.equal((await r.poll())[0].status, "delivered");
    assert.equal(r.inbox.length, 1);
  }
});

test("an inbox that refuses is rejected, and one that may have stored the prompt is failed", async (t) => {
  for (const [code, status] of [[403, "rejected"], [502, "failed"]]) {
    const r = await runner(t, { installed: [], onPost: (route) => route === REMOTE_RUNNER_ROUTES.inbox ? code : 204 });
    assert.equal((await r.poll())[0].status, status);
    assert.equal(r.receipts[0].status, status);
  }
});

test("missing command_id is rejected without a receipt and later commands still run", async (t) => {
  const r = await runner(t, { commands: [{ ...base, command_id: undefined }, null, sign({ ...base, command_id: "valid-after-malformed" })] });
  const receipts = await r.poll();
  assert.deepEqual(receipts.map((x) => [x.command_id, x.status]), [[null, "rejected"], [null, "rejected"], ["valid-after-malformed", "applied"]]);
  assert.equal(r.prompts().length, 1);
  assert.deepEqual(r.receipts.map((x) => x.command_id), ["valid-after-malformed"]);
});

test("a forged or expired command can't use up a real command's ID", async (t) => {
  const r = await runner(t, { commands: [{ ...base, text: "evil", signature: "0".repeat(64) }, sign({ ...base, expires_at: 999 })] });
  assert.deepEqual((await r.poll()).map((x) => x.status), ["rejected", "rejected"]);
  assert.equal(r.receipts.length, 0);
  assert.equal(r.prompts().length, 0);
  r.commands = [sign(base)];
  assert.equal((await r.poll())[0].status, "applied");
});

test("duplicate delivery is journaled and never acts twice", async (t) => {
  for (const command_id of ["c1", "__proto__"]) {
    const r = await runner(t, { commands: [sign({ ...base, command_id })] });
    await r.poll();
    await r.poll();
    assert.equal(r.prompts().length, 1, command_id);
    assert.equal(r.receipts.length, 2, "duplicate delivery receives the stored result again");
    assert.deepEqual(r.receipts[0], r.receipts[1]);
  }
});

test("overlapping polls share one run", async (t) => {
  const r = await runner(t);
  await Promise.all([r.poll(), r.poll()]);
  assert.equal(r.prompts().length, 1);
  assert.equal(r.receipts.length, 1);
});

test("a receipt lost after the action is sent again with its real result, without replaying", async (t) => {
  let offline = true;
  const r = await runner(t, { onPost: () => offline ? 503 : 204 });
  await r.poll();
  offline = false;
  r.commands = [];
  assert.equal((await r.poll())[0].status, "applied");
  assert.equal(r.prompts().length, 1);
  assert.equal((await r.journal()).c1.confirmed, true);
  assert.equal((await r.poll()).length, 0);
});

test("a crash while acting reports an unknown outcome and never retries", async (t) => {
  const r = await runner(t);
  await fs.mkdir(path.dirname(r.journalPath), { recursive: true });
  await fs.writeFile(r.journalPath, JSON.stringify({ commands: { c1: { started_at: "x", expires_at: base.expires_at } } }));
  const receipts = await r.poll();
  assert.deepEqual(receipts.map((x) => x.status), ["failed"]);
  assert.match(receipts[0].reason, /outcome unknown/);
  assert.equal(r.prompts().length, 0);
});

test("one failing receipt doesn't block other commands, and a command the server forgot is let go", async (t) => {
  let code = 503;
  const r = await runner(t, { commands: [sign(base), sign({ ...base, command_id: "c2" })], onPost: (_, body) => body.command_id === "c1" ? code : 204 });
  assert.deepEqual((await r.poll()).map((x) => x.status), ["applied", "applied"]);
  assert.equal((await r.journal()).c1.confirmed, undefined);
  r.commands = [];
  code = 404;
  await r.poll();
  assert.equal((await r.journal()).c1.confirmed, true);
});

test("finished IDs are pruned long after expiry, unconfirmed ones are kept", async (t) => {
  const r = await runner(t, { commands: [sign(base), sign({ ...base, command_id: "c2" })], onPost: (_, body) => body.command_id === "c2" ? 503 : 204 });
  await r.poll();
  r.commands = [sign({ ...base, command_id: "c3", expires_at: base.expires_at + 23 * 3600_000 })];
  r.now = base.expires_at + 23 * 3600_000 - 1000;
  await r.poll();
  assert.deepEqual(Object.keys(await r.journal()), ["c1", "c2", "c3"]);
  r.now = base.expires_at + 25 * 3600_000;
  r.commands = [];
  await r.poll();
  assert.deepEqual(Object.keys(await r.journal()), ["c2", "c3"]);
});

test("API errors, a damaged journal and missing configuration fail closed", async (t) => {
  const options = { api: "https://api", key, machineId: "machine-a", runs: [], journalPath: path.join(os.tmpdir(), "memro-absent-" + process.pid, "j.json") };
  await assert.rejects(() => pollRemoteCommands({ ...options, api: "" }), /configuration incomplete/);
  await assert.rejects(() => pollRemoteCommands({ ...options, key: "" }), /configuration incomplete/);
  await assert.rejects(() => pollRemoteCommands({ ...options, fetchImpl: async () => new Response("", { status: 500 }) }), /returned 500/);
  const r = await runner(t);
  await fs.mkdir(path.dirname(r.journalPath), { recursive: true });
  await fs.writeFile(r.journalPath, "{}");
  await assert.rejects(r.poll, /journal unavailable/);
  assert.equal(r.calls.length, 0);
});
