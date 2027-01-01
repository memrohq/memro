// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Fully local mode (#364): with no account and no network, agents on one
// machine see each other, are warned before editing the same file and can
// message each other, and nothing is sent anywhere but 127.0.0.1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { coordinatorHome } from "../test-support/coordinator.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync, spawn } from "../src/child.js";
import http from "node:http";
import "../test-support/workspace-env.js";

const home = coordinatorHome(test, "memro-offline-");
process.env.MEMRO_LOCAL_PORT = "0"; // even a fallback must bind an ephemeral port
process.env.MEMRO_HOOKS_DIR = path.join(home, ".memro", "hooks");
delete process.env.MEMRO_API_KEY;
process.env.MEMRO_HOOK_WAIT_SECONDS = "0"; // refuse at once instead of waiting in line for the holder
delete process.env.MEMRO_API_URL;
for (const dir of ["CODEX_HOME", "XDG_CONFIG_HOME", "OPENCODE_CONFIG_DIR", "COPILOT_HOME"]) delete process.env[dir];
fs.mkdirSync(path.join(home, ".memro"), { recursive: true });
fs.writeFileSync(path.join(home, ".memro", "credentials.json"), JSON.stringify({ mode: "local" }));
fs.writeFileSync(path.join(home, ".memro", "local.json"), JSON.stringify({ enabled: true }));

const { handle, loadConfig, flushReports, forgetLocalCoordinator } = await import("../src/hook.js");
const { drainSymbolScans } = await import("../src/symbol-status.js");
const { serve } = await import("../src/local.js");
const cli = fileURLToPath(new URL("../test-support/offline-cli.js", import.meta.url));
// Asynchronous: the coordinator runs in this process and must keep answering.
const run = (env, ...args) => new Promise((resolve) => {
  const child = spawn(process.execPath, [cli, ...args], { env, cwd: env.MEMRO_TEST_CWD || process.cwd() });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  child.on("close", (status) => resolve({ status, stdout, stderr }));
});

test("offline: agents see each other, are warned on the same file and can message, without the network", async (t) => {
  const contacted = [];
  const request = http.request;
  t.mock.method(http, "request", (options, callback) => {
    contacted.push(options.hostname);
    assert.equal(options.hostname, "127.0.0.1");
    return request({ ...options, signal: AbortSignal.timeout(10_000) }, callback);
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const host = new URL(String(url)).hostname;
    contacted.push(host);
    assert.equal(host, "127.0.0.1");
    // The hook and coordinator share this test's event loop. Synchronous Git
    // probes can otherwise exhaust the request budget before the server runs.
    return realFetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  };
  const coordinator = await serve({ port: 0, cloud: null });
  t.after(async () => {
    try {
      await flushReports();
      await drainSymbolScans();
    } finally {
      await coordinator.close();
      globalThis.fetch = realFetch;
    }
  });

  const cfg = loadConfig();
  assert.deepEqual(cfg, { api: "", apiKey: "", localOnly: true });

  const repo = path.join(home, "shop");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  fs.writeFileSync(path.join(repo, "src", "cart.js"), "export const total = 0;\n");
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args]);
  git("add", "."); git("commit", "-qm", "init");
  git("remote", "add", "origin", "https://github.com/acme/shop.git"); // names the repo; never fetched
  const other = repo; // same checkout: the second edit is refused, naming the holder
  const env = { ...process.env, HOME: home, USERPROFILE: home, MEMRO_TEST_CWD: repo }; // the CLI runs inside the project

  await handle({ hook_event_name: "UserPromptSubmit", session_id: "aaaa1111-0000", cwd: repo, prompt: "Fix the cart total" }, cfg, "claude-code");
  await handle({ hook_event_name: "UserPromptSubmit", session_id: "bbbb2222-0000", cwd: other, prompt: "Add a discount" }, cfg, "claude-code");
  await handle({ hook_event_name: "UserPromptSubmit", session_id: "cccc3333-0000", cwd: repo, prompt: "Write the docs" }, cfg, "codex");

  const edit = (session, root) => handle({ hook_event_name: "PreToolUse", session_id: session, cwd: root, tool_name: "Edit",
    tool_input: { file_path: path.join(root, "src", "cart.js"), old_string: "0", new_string: "1" } }, cfg, "claude-code");
  const first = await edit("aaaa1111-0000", repo);
  assert.notEqual(first?.hookSpecificOutput?.permissionDecision, "deny", "the first agent may edit");
  const second = JSON.stringify(await edit("bbbb2222-0000", other));
  assert.match(second, /aaaa1111/, "the second agent is told who holds the file");

  const sent = await run(env, "send", "claude-code:bbbb2222", "I'm on cart.js, take discounts.js");
  assert.equal(sent.status, 0, sent.stderr + sent.stdout);
  const delivered = JSON.stringify(await handle({ hook_event_name: "UserPromptSubmit", session_id: "bbbb2222-0000", cwd: other, prompt: "continue" }, cfg, "claude-code"));
  assert.match(delivered, /take discounts\.js/, "the message reaches the other agent");

  const board = await run(env, "agents");
  assert.equal(board.status, 0, board.stderr);
  for (const s of ["claude-code:aaaa1111", "claude-code:bbbb2222", "codex:cccc3333"]) assert.match(board.stdout, new RegExp(s));

  // Memory stays on this machine: remember, recall, and the fact shows up when
  // an agent first edits the file it names.
  const kept = await run(env, "remember", "--from", "codex:cccc3333", "shop/src/tax.js rounds every total to whole cents");
  assert.equal(kept.status, 0, kept.stderr + kept.stdout);
  assert.match(kept.stdout, /on this machine/);
  const found = await run(env, "recall", "tax rounding");
  assert.match(found.stdout, /rounds every total to whole cents/);
  assert.doesNotMatch(found.stdout, /codex:cccc3333/);
  const sourced = await run(env, "recall", "--sources", "tax rounding");
  assert.match(sourced.stdout, /local · writer "codex:cccc3333"/);
  fs.writeFileSync(path.join(repo, "src", "tax.js"), "export const tax = 0;\n");
  const note = JSON.stringify(await handle({ hook_event_name: "PreToolUse", session_id: "cccc3333-0000", cwd: repo, tool_name: "Edit",
    tool_input: { file_path: path.join(repo, "src", "tax.js"), old_string: "0", new_string: "1" } }, cfg, "claude-code"));
  assert.match(note, /whole cents/, "the remembered fact is shown on the first edit of that file");

  const doctor = await run(env, "doctor");
  assert.match(doctor.stdout, /offline only/);
  const recall = await run(env, "summary");
  assert.match(recall.stderr + recall.stdout, /offline-only/, "account features say so instead of reaching the network");

  assert.deepEqual([...new Set(contacted)], ["127.0.0.1"], "only the local coordinator was contacted");
});

/** Run the CLI with fetch replaced: every host it asks for is recorded, none is reached. */
async function runRecorded(env, status, ...args) {
  const log = path.join(home, `contacted-${args[0]}-${status}.log`);
  const guard = path.join(home, "record-fetch.mjs");
  fs.writeFileSync(log, "");
  fs.writeFileSync(guard, `import fs from "node:fs";
globalThis.fetch = async (url) => {
  fs.appendFileSync(process.env.FETCH_LOG, new URL(String(url)).hostname + "\\n");
  return new Response("{}", { status: Number(process.env.FETCH_STATUS) });
};\n`);
  const result = await run({ ...env, FETCH_LOG: log, FETCH_STATUS: String(status), NODE_OPTIONS: `--import=${pathToFileURL(guard).href}` }, ...args);
  return { ...result, contacted: fs.readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

test("offline: status and rules answer from this machine and contact nobody", async () => {
  const repo = path.join(home, "secret-project");
  fs.mkdirSync(path.join(repo, ".memro"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".memro", "rules.md"), "- always run the tests\n");
  const settings = path.join(home, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, MEMRO_TEST_CWD: repo };
  const { hasHooks, installHooks, removeHooks } = await import("../src/clients.js");

  fs.writeFileSync(settings, JSON.stringify({ permissions: { deny: ["mcp__memro__remember"] } }));
  const denied = await runRecorded(env, 401, "status");
  assert.doesNotMatch(denied.stdout, /Claude Code/, "a permission rule that names Memro isn't a hook");

  for (const tool of ["codex", "cursor", "gemini-cli", "antigravity", "opencode"]) {
    assert.equal(hasHooks({ tool }), false, tool);
    installHooks({ tool });
    assert.equal(hasHooks({ tool }), true, tool);
    removeHooks({ tool });
    assert.equal(hasHooks({ tool }), false, tool);
  }
  installHooks({ tool: "claude-code" });

  const status = await runRecorded(env, 401, "status");
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /offline only/);
  assert.match(status.stdout, /Tools:.*Claude Code/, "tools set up with hooks only are listed");
  assert.doesNotMatch(status.stdout, /not valid/);
  assert.deepEqual(status.contacted, []);

  const rules = await runRecorded(env, 200, "rules");
  assert.match(rules.stdout, /1\. always run the tests/);
  assert.deepEqual(rules.contacted, [], "the project's name stays here");

  const imported = await runRecorded(env, 200, "rules", "import");
  assert.match(imported.stderr + imported.stdout, /offline-only/);
  assert.deepEqual(imported.contacted, []);
});

test("status calls a key invalid only when the server refuses it, not when the server is down", async () => {
  const connected = path.join(home, "connected");
  fs.mkdirSync(connected, { recursive: true });
  const env = { ...process.env, HOME: connected, USERPROFILE: connected, MEMRO_HOME: connected, MEMRO_API_KEY: "memro_sk_test" };
  const down = await runRecorded(env, 503, "status", "--local");
  assert.match(down.stdout, /couldn't check \(the API returned 503\)/);
  assert.doesNotMatch(down.stdout, /not valid/);
  const refused = await runRecorded(env, 401, "status", "--local");
  assert.match(refused.stdout, /not valid \(401\)/);
});

test("offline remember requires a save receipt and never retries an ambiguous write", async (t) => {
  const settings = path.join(home, ".memro", "local.json");
  const original = fs.readFileSync(settings);
  t.after(() => fs.writeFileSync(settings, original));
  fs.writeFileSync(settings, JSON.stringify({ enabled: true, port: 47931, token: "test" }));
  const result = await runRecorded(process.env, 200, "remember", "missing receipt");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /confirm.*recall/i);
  assert.deepEqual(result.contacted, ["127.0.0.1", "127.0.0.1"]);

  // A pre-upgrade listener would slice this valid memory through its last character.
  const legacy = await runRecorded(process.env, 200, "remember", "x".repeat(9999) + "🧭");
  assert.notEqual(legacy.status, 0);
  assert.match(legacy.stderr + legacy.stdout, /restart/i);
  assert.deepEqual(legacy.contacted, ["127.0.0.1"], "only the health probe reaches the old listener");
});

test("offline CLI does not acknowledge a truncated memory", async (t) => {
  const coordinator = await serve({ port: 0, cloud: null });
  t.after(() => coordinator.close());
  const result = await run(process.env, "remember", "overflow " + "x".repeat(9992));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /10,000/);
  const found = await run(process.env, "recall", "overflow");
  assert.doesNotMatch(found.stdout, /overflow/);
});

test("offline send --wait confirms hook pickup once and keeps the message out of durable state", async t => {
  const { server, coordinator, close } = await serve({ port: 0, cloud: null });
  forgetLocalCoordinator();
  t.after(async () => {
    await flushReports();
    forgetLocalCoordinator();
    await close();
  });
  const cwd = path.join(home, "pickup");
  fs.mkdirSync(cwd);
  const sender = "codex:11111111", recipient = "codex:22222222";
  const text = "Review the violet cart policy";
  const send = () => run({ ...process.env, MEMRO_TEST_CWD: cwd }, "send", recipient, text, "--from", sender, "--wait", "15");
  const inbox = () => coordinator.routes["GET /coordination/active"]({ session_id: sender })[1].intents
    .filter(m => m.resource === "inbox/" + recipient);
  const prompt = async () => {
    const result = await handle({ hook_event_name: "UserPromptSubmit", session_id: "22222222", cwd,
      prompt: "Continue the review" }, loadConfig(), "codex");
    await flushReports();
    return JSON.stringify(result ?? null);
  };

  // Synchronize with the real POST instead of guessing when the CLI started.
  const queued = new Promise(resolve => {
    function observe(req, res) {
      if (req.method !== "POST" || req.url !== "/coordination/intent") return;
      server.off("request", observe);
      res.once("finish", resolve);
    }
    server.on("request", observe);
  });
  const pending = send();
  const early = await Promise.race([queued, pending]);
  assert.equal(early, undefined, "Sender exited before queueing the message");
  const [message] = inbox();
  assert.ok(message?.id && message.receipt_requested);
  assert.equal(message.received_at, undefined);
  assert.ok(!JSON.stringify(coordinator.snapshot()).includes(text));

  assert.ok((await prompt()).includes(text));
  const result = await pending;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /receiving client picked up/);
  const received = inbox()[0].received_at;
  assert.ok(received);
  const retry = await send();
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /already picked up/);
  assert.deepEqual(inbox().map(m => [m.id, m.received_at]), [[message.id, received]]);
  assert.ok(!(await prompt()).includes(text), "A retry must not deliver the same message twice");
  assert.ok(!JSON.stringify(coordinator.snapshot()).includes(text));
});

test("offline doctor distinguishes coordination-only hooks from a local memory server", async (t) => {
  const coordinator = await serve({ port: 0, cloud: null });
  t.after(() => coordinator.close());
  const env = { ...process.env, MEMRO_TEST_CWD: home };
  const client = ["--client", "claude-code"];
  const setup = await run(env, "connect", "--offline", ...client, "--no-memory");
  assert.equal(setup.status, 0, setup.stderr);
  const hooks = await run(env, "doctor", ...client);
  assert.equal(hooks.status, 0, hooks.stderr + hooks.stdout);
  assert.match(hooks.stdout, /Claude Code +coordination only/);
  assert.doesNotMatch(hooks.stdout, /MCP not configured/);

  const enabled = await run(env, "connect", "--offline", ...client);
  assert.equal(enabled.status, 0, enabled.stderr);
  const memory = await run(env, "doctor", ...client);
  assert.equal(memory.status, 0, memory.stderr + memory.stdout);
  assert.match(memory.stdout, /Claude Code .*local stdio .*2 tools/);
  assert.doesNotMatch(memory.stdout, /coordination only|MCP not configured/);
});
