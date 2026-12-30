// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "../test-support/workspace-env.js";
import { spawn } from "../src/child.js";
import { canonicalJson, executeRemoteCommand, pendingApproval, waitForApproval } from "../src/remote-runner.js";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "memro-approval-"));
process.env.HOME = process.env.USERPROFILE = process.env.MEMRO_HOME = HOME;
delete process.env.MEMRO_HOOKS_DIR;
// Remove all hook homes together after every test has closed its listeners.
// A Windows file lock in one case must never skip another server's teardown.
test.after(() => fs.promises.rm(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));

const extendedApiTimeout = new URL("../test-support/extended-api-timeouts.mjs", import.meta.url).href;

const key = "memro_sk_test";
const sign = ({ signature: _, ...command }) => ({ ...command, signature: createHmac("sha256", key).update(canonicalJson(command)).digest("hex") });
const bash = (command, extra = {}) => ({ tool_name: "Bash", tool_input: { command, ...extra } });
const target = (session, pending) => ({ run_id: "r1", generation: "g1", session_id: session, machine_id: "m1", agent_id: "a1", owner_id: "u1",
  state: "waiting_for_you", request_id: pending.request_id, action_digest: pending.action_digest });
const command = (session, pending, extra = {}) => sign({ command_id: randomUUID(), action: "approve", machine_id: "m1", run_id: "r1", generation: "g1", session_id: session,
  agent_id: "a1", sender_id: "u1", request_id: pending.request_id, action_digest: pending.action_digest, expires_at: Date.now() + 60_000, ...extra });
const run = (cmd, runs) => executeRemoteCommand(cmd, { machineId: "m1", runs });

test("only an action the board can show properly is offered", () => {
  const offered = (input) => pendingApproval(input)?.approval.summary;
  assert.equal(offered(bash("npm test", { description: "Run tests", timeout: 1000 })), "npm test");
  assert.equal(offered(bash("a\n\tb")), "a\n\tb");
  assert.match(offered(bash("npm test", { dangerouslyDisableSandbox: true })), /dangerouslyDisableSandbox/);
  assert.equal(offered({ tool_name: "Write", tool_input: { file_path: "/w/a.js", content: "x".repeat(5000) } }), "/w/a.js");
  assert.equal(offered(bash("x".repeat(1001))), undefined, "too long to show");
  for (const hidden of ["\u202e", "\u200b", "\x1b[2K", "\x00", "\u2066", "\ufeff"]) assert.equal(offered(bash("ls " + hidden + " x")), undefined, JSON.stringify(hidden));
  for (const tool_name of ["AskUserQuestion", "ExitPlanMode", "", undefined]) assert.equal(pendingApproval({ tool_name, tool_input: { plan: "x" } }), null);
  const [one, two] = [pendingApproval(bash("npm test")), pendingApproval(bash("npm test"))];
  assert.equal(one.action_digest, two.action_digest);
  assert.notEqual(one.request_id, two.request_id, "the same command asked twice needs two answers");
  assert.notEqual(pendingApproval(bash("npm test ")).action_digest, one.action_digest);
});

test("the runner hands an answer to the waiting prompt, once", async () => {
  for (const action of ["approve", "deny"]) {
    const pending = pendingApproval(bash("npm test"));
    const cmd = command("claude-code:1", pending, { action });
    const waiting = waitForApproval(pending, { key, session: "claude-code:1", current: () => true, waitMs: 5000, everyMs: 20 });
    assert.equal((await run(cmd, [target("claude-code:1", pending)])).status, "applied");
    assert.equal(await waiting, action);
  }
  assert.deepEqual(fs.readdirSync(path.join(HOME, ".memro", "approvals")), []);
});

test("a changed, unknown or finished prompt refuses the answer", async () => {
  const pending = pendingApproval(bash("npm test"));
  const other = pendingApproval(bash("rm -rf build"));
  const refused = async (cmd, runs) => { const out = await run(cmd, runs); assert.equal(out.status, "rejected"); return out.reason; };
  assert.match(await refused(command("s", pending), [target("s", other)]), /no longer waiting/);
  assert.match(await refused(command("s", { ...pending, action_digest: other.action_digest }), [target("s", pending)]), /no longer waiting/);
  assert.match(await refused(command("s", pending), [{ ...target("s", pending), request_id: undefined }]), /no longer waiting/);
  assert.match(await refused(command("s", pending, { sender_id: "u2" }), [{ ...target("s", pending), team_control: true }]), /delegation/);
  const odd = { ...pending, request_id: "../../escape" };
  assert.match(await refused(command("s", odd), [target("s", odd)]), /unknown/);
  assert.match(await refused(command("s", pending), [target("s", pending)]), /no longer waiting/, "no hook is waiting");
  assert.deepEqual(fs.readdirSync(path.join(HOME, ".memro", "approvals")), []);
});

test("the hook checks the answer itself and ignores a forged or mismatched one", async () => {
  const pending = pendingApproval(bash("npm test"));
  const good = command("s", pending);
  const bad = [
    { ...good, action: "deny" }, // signature no longer matches
    { ...good, signature: undefined },
    command("s", pending, { expires_at: Date.now() - 1 }),
    command("another", pending),
    command("s", { ...pending, action_digest: "0".repeat(64) }),
    command("s", { ...pending, request_id: randomUUID() }),
    command("s", pending, { action: "prompt" }),
    null, "approve",
  ];
  const file = path.join(HOME, ".memro", "approvals", pending.request_id + ".json");
  for (const answer of bad) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(answer) ?? "");
    assert.equal(await waitForApproval(pending, { key, session: "s", current: () => true, waitMs: 120, everyMs: 20 }), null, JSON.stringify(answer));
  }
  assert.equal(await waitForApproval(pending, { key, session: "s", current: () => false, waitMs: 5000 }), null, "answered at the machine");
});

/** The real hook process against a fake cloud, with a fake local coordinator. */
async function hook(t, { local = { enabled: true, remote_control: true }, tool = "claude-code", input = bash("npm test"), env = {} } = {}) {
  const claims = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.url.startsWith("/health")) {
      const nonce = new URL(req.url, "http://x").searchParams.get("nonce") || "";
      return res.end(JSON.stringify({ ok: true, proof: createHmac("sha256", "t").update(nonce).digest("hex") }));
    }
    if (req.url.startsWith("/coordination/claim")) claims.push(JSON.parse(raw));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ granted: true, claims: [], intents: [] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const { port } = server.address();
  const home = fs.mkdtempSync(path.join(HOME, "hook-"));
  fs.mkdirSync(path.join(home, ".memro"), { recursive: true });
  fs.writeFileSync(path.join(home, ".memro", "local.json"), JSON.stringify({ port, token: "t", ...local }));
  const session = "11112222-3333-4444-5555-666677778888";
  const start = (event) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../src/hook.js", import.meta.url)), tool], { cwd: home, stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, HOME: home, USERPROFILE: home, MEMRO_HOME: home, MEMRO_API_KEY: key,
        MEMRO_API_URL: `http://127.0.0.1:${port}`,
        // A delayed health response must not start a real detached coordinator.
        NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${extendedApiTimeout}`].filter(Boolean).join(" "), ...env } });
    let out = "";
    child.stdout.on("data", (data) => { out += data; });
    child.stdin.end(JSON.stringify({ session_id: session, cwd: home, ...event }));
    return new Promise((resolve) => child.once("close", () => resolve(out ? JSON.parse(out) : null)));
  };
  const reply = start({ hook_event_name: "PermissionRequest", ...input });
  const card = async () => {
    for (let i = 0; i < 400; i++) {
      const claim = claims.find((item) => item.status?.state === "waiting_for_you");
      if (claim) return claim;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail("no waiting status");
  };
  const answer = async (extra) => {
    const { session_id, status } = await card();
    const previous = process.env.MEMRO_HOME;
    process.env.MEMRO_HOME = home;
    try { return await run(command(session_id, status, extra), [target(session_id, status)]); }
    finally { process.env.MEMRO_HOME = previous; }
  };
  return { reply, claims, card, answer, start };
}

test("Claude Code gets the remote answer, and the card stops offering it", async (t) => {
  for (const [action, behavior] of [["approve", "allow"], ["deny", "deny"]]) {
    const h = await hook(t);
    const { status } = await h.card();
    assert.deepEqual(status.approval, { tool: "Bash", summary: "npm test" });
    assert.equal((await h.answer({ action })).status, "applied");
    const { hookSpecificOutput } = await h.reply;
    assert.equal(hookSpecificOutput.hookEventName, "PermissionRequest");
    assert.equal(hookSpecificOutput.decision.behavior, behavior);
    const last = h.claims.at(-1).status;
    assert.equal(last.state, "working");
    assert.equal(last.request_id, undefined);
  }
});

test("with no answer the hook decides nothing, and an answer at the machine ends the wait", async (t) => {
  const quiet = await hook(t, { env: { MEMRO_APPROVAL_WAIT_MS: "300" } });
  assert.equal(await quiet.reply, null);
  assert.equal(quiet.claims.at(-1).status.state, "waiting_for_you", "still waiting for the person");
  assert.equal(quiet.claims.at(-1).status.request_id, undefined, "but no longer offered");

  const local = await hook(t);
  await local.card();
  await local.start({ hook_event_name: "PostToolUse", ...bash("npm test"), tool_response: {} });
  assert.equal(await local.reply, null);
  assert.equal((await local.answer()).status, "rejected");
});

test("nothing is offered, and nothing waits, unless this machine allows it", async (t) => {
  const cases = [
    { local: { enabled: true } }, { local: { enabled: true, remote_control: "yes" } },
    { local: { enabled: true, remote_control: true, share_intents: false } },
    { tool: "codex" }, { input: { tool_name: "ExitPlanMode", tool_input: { plan: "x" } } },
  ];
  await Promise.all(cases.map(async (options) => {
    const h = await hook(t, options);
    assert.equal(await h.reply, null);
    assert.ok(h.claims.length > 0);
    assert.ok(h.claims.every((claim) => !claim.status.request_id && !claim.status.approval), JSON.stringify(options));
  }));
});
