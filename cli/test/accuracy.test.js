// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-board-accuracy-"));
process.env.MEMRO_HOME = process.env.HOME = home;
process.env.USERPROFILE = home;
// Detached scanners cannot inherit this process's fetch mock and may outlive
// the fixture. Conflict scheduling is exercised in conflicts.test.js.
process.env.MEMRO_DISABLE_CONFLICT_SCAN = "1";
process.env.MEMRO_HOOKS_DIR = path.join(home, ".memro", "hooks");
fs.mkdirSync(path.join(home, ".memro"), { recursive: true });
fs.writeFileSync(path.join(home, ".memro", "local.json"), JSON.stringify({ enabled: false }));

const { flushReports, handle } = await import("../src/hook.js");
const { drainSymbolScans } = await import("../src/symbol-status.js");

// The fixture belongs to the file, even when only the sampler test runs.
after(async () => {
  try {
    await flushReports();
    await drainSymbolScans();
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    assert.equal(fs.existsSync(home), false, "board accuracy fixture survived teardown");
  }
});

const { createCoordinator } = await import("../src/local.js");
const { readState, writeState } = await import("../src/status.js");
const { observeHerdrState, tallyAccuracy } = await import("../test-support/board-accuracy-live.mjs");

test("live accuracy sampler maps Herdr truth and reports per-state correctness", () => {
  const run = (_bin, args) => {
    const expected = args[args.indexOf("--until") + 1];
    if (expected === "blocked") return "blocked";
    const error = new Error("state did not match"); error.status = 1; throw error;
  };
  assert.equal(observeHerdrState("pane-1", run), "waiting_for_you");
  assert.deepEqual(tallyAccuracy([
    { board: "working", actual: "working" },
    { board: "idle", actual: "working" },
    { board: "idle", actual: "idle" },
    { board: "crashed", actual: "offline" },
    { board: "unknown", actual: "unknown" },
  ]), {
    working: { samples: 2, correct: 1, percent_correct: 50 },
    idle: { samples: 1, correct: 1, percent_correct: 100 },
    offline: { samples: 1, correct: 0, percent_correct: 0 },
  });
});

test("scripted Claude and Codex sessions match board reality within 30 seconds", async () => {
  const originalHostname = os.hostname;
  let machine = "accuracy-machine-a";
  os.hostname = () => machine;
  const rows = new Map();
  const history = [];
  const cfg = { api: "https://accuracy.test", apiKey: "test" };
  globalThis.fetch = async (url, init = {}) => {
    const route = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    if (route === "/coordination/claim") {
      rows.set(body.resource, { ...body, heartbeat_at: new Date().toISOString() });
      return { ok: true, json: async () => ({ granted: true }) };
    }
    if (route === "/coordination/active") return { ok: true, json: async () => ({ claims: [...rows.values()], intents: [] }) };
    if (route === "/coordination/release") {
      const previous = rows.get(body.resource);
      if (body.resource.startsWith("agents/") && previous) history.push(previous);
      rows.delete(body.resource);
      return { ok: true, json: async () => ({ released: true }) };
    }
    return { ok: true, json: async () => ({}) };
  };

  const started = Date.now();
  let stage = "setup";
  const repo = path.join(home, "workspace");
  fs.mkdirSync(repo, { recursive: true });
  const waitFor = async (session, predicate) => {
    const until = Date.now() + 5_000;
    while (Date.now() < until) {
      const status = rows.get(`agents/${session}`)?.status
        || history.findLast((row) => row.resource === `agents/${session}`)?.status;
      if (status && predicate(status)) return status;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`${stage}: ${session} did not match expected board state within 30s; seen ${JSON.stringify([...rows.keys()])}`);
  };
  const claude = "claude-code:claud001";
  const codex = "codex:codex001";
  try {
    stage = "Claude start";
    await handle({ hook_event_name: "UserPromptSubmit", session_id: "claud001", cwd: repo, prompt: "Ship the board" }, cfg, "claude-code");
    let status = await waitFor(claude, (s) => s.state === "working" && s.task === "Ship the board");
    assert.ok(!readState(claude).conflict_tool_scan_at, "mock board must not detach a conflict worker");
    assert.equal(status.workspace.verified, false, "plain terminal identity is never trusted for wake actions");

    stage = "Claude step";
    await handle({ hook_event_name: "PostToolUse", session_id: "claud001", cwd: repo, tool_name: "Bash", tool_input: { command: "go test ./..." }, tool_response: "ok" }, cfg, "claude-code");
    status = await waitFor(claude, (s) => s.now.includes("go test ./...") && s.results.tests.command === "go test ./...");
    assert.equal(status.task, "Ship the board", "the original goal survives concrete steps");

    stage = "Claude waiting";
    await handle({ hook_event_name: "Notification", session_id: "claud001", cwd: repo, notification_type: "permission_prompt", message: "Allow the test command?" }, cfg, "claude-code");
    status = await waitFor(claude, (s) => s.state === "waiting_for_you" && s.waiting_reason === "approval");

    // Codex goal mode has no UserPromptSubmit event. Tool activity alone must
    // make it visible, and a long-running session must keep the same state.
    stage = "Codex goal";
    await handle({ hook_event_name: "PreToolUse", session_id: "codex001", cwd: repo, tool_name: "Bash", tool_input: { command: "npm test" } }, cfg, "codex");
    status = await waitFor(codex, (s) => s.state === "working" && s.now.includes("npm test"));
    const state = readState(codex);
    writeState(codex, { ...state, at: Date.now() - 31 * 60_000 });
    await handle({ hook_event_name: "PreToolUse", session_id: "codex001", cwd: repo, tool_name: "Bash", tool_input: { command: "npm test" } }, cfg, "codex");
    status = await waitFor(codex, (s) => s.state === "working" && s.now.includes("npm test"));
    assert.ok(status.state_since);

    // A second simulated machine reports a separate live card in the same API.
    machine = "accuracy-machine-b";
    stage = "second machine";
    await handle({ hook_event_name: "UserPromptSubmit", session_id: "claud002", cwd: repo, prompt: "Review the build" }, cfg, "claude-code");
    status = await waitFor("claude-code:claud002", (s) => s.state === "working");
    assert.equal(status.machine, "accuracy-machine-b");

    stage = "Claude finish";
    await handle({ hook_event_name: "SessionEnd", session_id: "claud001", cwd: repo, reason: "completed", last_assistant_message: "Board shipped" }, cfg, "claude-code");
    status = await waitFor(claude, (s) => s.state === "finished" && s.summary === "Board shipped");
    assert.ok(Date.now() - started < 30_000, `board accuracy took ${Date.now() - started}ms`);

    const dead = createCoordinator({ isProcessAlive: () => false });
    dead.routes["POST /coordination/claim"]({ resource: "agents/codex:crash", session_id: "codex:crash", process_pid: 987654321, intent: "working", status: { v: 1, state: "working", task: "crash test" } });
    const crashed = dead.routes["GET /coordination/active"]({})[1].claims.find((c) => c.session_id === "codex:crash");
    assert.equal(crashed.status.state, "crashed");
  } finally {
    os.hostname = originalHostname;
  }
});
