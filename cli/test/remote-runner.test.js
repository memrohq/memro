import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canonicalJson, pollRemoteCommands, REMOTE_RUNNER_ROUTES } from "../src/remote-runner.js";

const secret = "test-secret";
const base = { command_id: "c1", machine_id: "machine-a", run_id: "r1", agent_id: "codex", session_id: "s1", generation: "g1", action: "prompt", text: "continue", expires_at: 2000 };
const sign = (command) => ({ ...command, signature: createHmac("sha256", secret).update(canonicalJson(command)).digest("hex") });
const run = { run_id: "r1", machine_id: "machine-a", agent_id: "codex", session_id: "s1", generation: "g1", team_control: true, workspace: { kind: "herdr", id: "w1:p2", verified: true }, pane_id: "w1:p2", session_name: "main" };
const fixture = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memro-remote-runner-"));
  return { dir, journalPath: path.join(dir, ".memro", "remote-command-journal.json"), cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
};
const fakeApi = (commands, { failReceipt = false } = {}) => {
  const posted = [];
  const fetchImpl = async (url, init = {}) => {
    if (init.method === "POST") {
      posted.push(JSON.parse(init.body));
      if (failReceipt) { failReceipt = false; return new Response("offline", { status: 503 }); }
      return new Response(null, { status: 204 });
    }
    return Response.json({ commands: typeof commands === "function" ? commands() : commands });
  };
  return { fetchImpl, posted };
};

test("routes stay together and canonical JSON sorts nested object keys", () => {
  assert.equal(REMOTE_RUNNER_ROUTES.poll("machine a"), "/coordination/commands?machine_id=machine%20a");
  assert.equal(canonicalJson({ z: 1, nested: { b: 2, a: 1 }, a: 0 }), '{"a":0,"nested":{"a":1,"b":2},"z":1}');
});

test("poll executes an opted-in same-machine prompt and reports its receipt", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  const api = fakeApi([sign(base)]);
  const calls = [];
  const herdr = async (args) => { calls.push(args); return args[1] === "list" ? JSON.stringify({ agents: [{ pane_id: "w1:p2", agent_session: { value: "s1" } }] }) : ""; };
  const receipts = await pollRemoteCommands({ api: "https://api", key: "key", secret, machineId: "machine-a", runs: [run], fetchImpl: api.fetchImpl, runHerdrCli: herdr, now: 1000, journalPath: f.journalPath });
  assert.equal(receipts[0].status, "applied");
  assert.equal(calls.filter((args) => args[1] === "prompt").length, 1);
  assert.equal(api.posted.length, 1);
  assert.equal(api.posted[0].command_id, "c1");
});

test("every rejected command case is receipted and none prompts", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  const otherMachine = { ...run, run_id: "r2", machine_id: "machine-a" };
  const notOptedIn = { ...run, run_id: "r3", team_control: false };
  const staleGeneration = { ...run, run_id: "r4", generation: "old" };
  const changedSession = { ...run, run_id: "r5", session_id: "s5", pane_id: "w1:p5" };
  const approveRun = { ...run, run_id: "r6", delegates: [] };
  const stopRun = { ...run, run_id: "r7" };
  const commands = [
    sign({ ...base, command_id: "other-machine", machine_id: "machine-b", run_id: "r2" }),
    sign({ ...base, command_id: "not-opted-in", run_id: "r3" }),
    sign({ ...base, command_id: "stale-generation", run_id: "r4", generation: "g-new" }),
    sign({ ...base, command_id: "changed-herdr-session", run_id: "r5" }),
    sign({ ...base, command_id: "approve-no-delegate", run_id: "r6", action: "approve", request_id: "q1", action_digest: "d1", sender_id: "admin" }),
    sign({ ...base, command_id: "stop-unsupported", run_id: "r7", action: "stop" }),
  ];
  let promptCalls = 0;
  const api = fakeApi(commands);
  const herdr = async (args) => {
    if (args[1] === "prompt") promptCalls++;
    if (args[1] === "list") return JSON.stringify({ agents: [{ pane_id: "w1:p5", agent_session: { value: "wrong-session" } }] });
    return "";
  };
  const receipts = await pollRemoteCommands({ api: "https://api", key: "key", secret, machineId: "machine-a", runs: [otherMachine, notOptedIn, staleGeneration, changedSession, approveRun, stopRun], fetchImpl: api.fetchImpl, runHerdrCli: herdr, now: 1000, journalPath: f.journalPath });
  assert.equal(promptCalls, 0);
  assert.equal(receipts.length, commands.length);
  assert.equal(api.posted.length, commands.length);
  assert.deepEqual(api.posted.map((item) => item.command_id), commands.map((item) => item.command_id));
  assert.ok(receipts.every((item) => item.status === "rejected"));
});

test("missing command_id is rejected without execution and later commands still run", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  const api = fakeApi([{ ...base }, sign({ ...base, command_id: "valid-after-malformed" })]);
  delete (await Promise.resolve(api));
  let prompts = 0;
  const fetchImpl = async (url, init = {}) => {
    if (init.method === "POST") { api.posted.push(JSON.parse(init.body)); return new Response(null, { status: 204 }); }
    return Response.json({ commands: [{ ...base, command_id: undefined }, sign({ ...base, command_id: "valid-after-malformed" })] });
  };
  const herdr = async (args) => { if (args[1] === "list") return JSON.stringify({ agents: [{ pane_id: "w1:p2", agent_session: { value: "s1" } }] }); prompts += args[1] === "prompt" ? 1 : 0; return ""; };
  const receipts = await pollRemoteCommands({ api: "https://api", key: "key", secret, machineId: "machine-a", runs: [run], fetchImpl, runHerdrCli: herdr, now: 1000, journalPath: f.journalPath });
  assert.equal(prompts, 1);
  assert.equal(receipts.length, 2);
  assert.equal(receipts[0].command_id, null);
  assert.equal(receipts[1].status, "applied");
  assert.equal(api.posted.length, 2);
});

test("duplicate delivery is journaled and never acts twice", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  const api = fakeApi([sign(base)]);
  let prompts = 0;
  const herdr = async (args) => { if (args[1] === "list") return JSON.stringify({ agents: [{ pane_id: "w1:p2", agent_session: { value: "s1" } }] }); prompts += args[1] === "prompt" ? 1 : 0; return ""; };
  const options = { api: "https://api", key: "key", secret, machineId: "machine-a", runs: [run], fetchImpl: api.fetchImpl, runHerdrCli: herdr, now: 1000, journalPath: f.journalPath };
  await pollRemoteCommands(options);
  await pollRemoteCommands(options);
  assert.equal(prompts, 1);
  assert.equal(api.posted.length, 2, "duplicate delivery receives the stored result again");
});

test("a crash after action but before receipt reports uncertain and never retries", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  const api = fakeApi([sign(base)], { failReceipt: true });
  let prompts = 0;
  const herdr = async (args) => { if (args[1] === "list") return JSON.stringify({ agents: [{ pane_id: "w1:p2", agent_session: { value: "s1" } }] }); prompts += args[1] === "prompt" ? 1 : 0; return ""; };
  const options = { api: "https://api", key: "key", secret, machineId: "machine-a", runs: [run], fetchImpl: api.fetchImpl, runHerdrCli: herdr, now: 1000, journalPath: f.journalPath };
  await pollRemoteCommands(options);
  const second = await pollRemoteCommands(options);
  assert.equal(prompts, 1);
  assert.ok(second.some((item) => item.reason.includes("uncertain outcome")));
  assert.ok(api.posted.some((item) => item.reason.includes("uncertain outcome")));
});

test("API errors and missing configuration fail closed", async (t) => {
  const f = await fixture(); t.after(f.cleanup);
  await assert.rejects(() => pollRemoteCommands({ api: "", key: "k", secret, machineId: "machine-a", runs: [], journalPath: f.journalPath }), /configuration incomplete/);
  await assert.rejects(() => pollRemoteCommands({ api: "https://api", key: "k", secret, machineId: "machine-a", runs: [], fetchImpl: async () => new Response("", { status: 500 }), journalPath: f.journalPath }), /returned 500/);
});