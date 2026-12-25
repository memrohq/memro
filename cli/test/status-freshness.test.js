// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";
import { run, flushReports } from "../src/hook.js";
import { readState, writeState } from "../src/status.js";

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "memro status "));
  const old = process.env.MEMRO_HOME;
  process.env.MEMRO_HOME = cwd;
  process.env.MEMRO_DISABLE_CONFLICT_SCAN = "1";
  t.after(async () => {
    await flushReports();
    if (old === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = old;
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(cwd, ".memro"));
  fs.writeFileSync(path.join(cwd, ".memro", "local.json"), '{"enabled":false}');
  const claims = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/coordination/claim")) {
      const body = JSON.parse(options.body);
      if (body.status) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        claims.push(body.status);
      }
    }
    return { ok: true, json: async () => ({ granted: true, intents: [], claims: [] }) };
  });
  const event = (tool, input) => run({ cwd, ...input }, { api: "https://example.invalid" }, tool);
  return { claims, event };
}

const standard = { hook_event_name: "UserPromptSubmit", session_id: "sample01" };
for (const [tool, prompt] of Object.entries({
  "claude-code": (prompt) => ({ ...standard, prompt }),
  codex: (user_prompt) => ({ ...standard, user_prompt }),
  opencode: (prompt) => ({ ...standard, session_id: "ses_abcdefghijklmnop", prompt }),
  "gemini-cli": (prompt) => ({ ...standard, hook_event_name: "BeforeAgent", prompt }),
  cursor: (prompt) => ({ hook_event_name: "beforeSubmitPrompt", conversation_id: "sample01", prompt }),
  antigravity: (lastUserInput) => ({ hookEventName: "PreInvocation", conversationId: "sample01", lastUserInput }),
  vscode: (prompt) => ({ ...standard, prompt }),
  windsurf: (user_prompt) => ({ agent_action_name: "pre_user_prompt", trajectory_id: "sample01", tool_info: { user_prompt } }),
})) {
  test(tool + " replaces a greeting with the next task immediately", async (t) => {
    const { claims, event } = fixture(t);
    await event(tool, prompt("hi"));
    await event(tool, prompt("Verify the new feature\nMore details"));
    assert.deepEqual(claims.map((c) => c.task), ["hi", "Verify the new feature"]);
    assert.equal(claims[1].state, "working");
  });
}

for (const [tool, tool_name, field, command] of [
  ["codex", "exec_command", "cmd", "node --test test/"],
  ["claude-code", "PowerShell", "command", '"C:\\Program Files\\nodejs\\node.exe" --test test/'],
  ["claude-code", "Bash", "command", "/usr/local/bin/node --test test/"],
]) {
  test(tool_name + " coalesces commands and waits for the PR and test claims", async (t) => {
    const { claims, event } = fixture(t);
    const session = tool + ":sample01";
    const post = (cmd, result = {}) => event(tool, {
      ...standard, hook_event_name: "PostToolUse", tool_name, tool_input: { [field]: cmd }, ...result,
    });
    const seen = "https://github.com/example/other/pull/117";
    writeState(session, { prs: [seen], results: { prs: [seen] } });
    await post("gh pr view 117", { tool_result: { stdout: seen } });
    assert.deepEqual(claims.at(-1).results.prs, []);
    await post("echo pasted", { output: "See also https://github.com/example/pasted/pull/9" });
    for (let n = 0; n < 8; n++) await post("echo " + n);
    assert.equal(claims.length, 1);
    const last = readState(session);
    writeState(session, { ...last, at: Date.now() - 45_000 });
    await post("echo latest");
    assert.equal(claims.length, 2);
    assert.equal(claims.at(-1).now, "Running echo latest");
    assert.deepEqual(claims.at(-1).results.prs, []);
    await post(command, { tool_result: { exitCode: 1 } });
    assert.equal(claims.at(-1).results.tests.ok, false);
    await post(command, { tool_response: { exit_code: 0 } });
    assert.equal(claims.at(-1).results.tests.ok, true);
    await post(command, { tool_response: { session_id: 123 } });
    assert.equal(claims.at(-1).results.tests.ok, null);
    await post(command, { tool_response: "Process exited with code 1" });
    assert.equal(claims.at(-1).results.tests.ok, false);
    const url = "https://github.com/example/repo/pull/243";
    await post("gh pr create", { tool_result: { stdout: url } });
    assert.deepEqual(claims.at(-1).results.prs, [url]);
    await post("gh pr create", { output: url });
    assert.equal(claims.length, 7);
    assert.deepEqual(claims.at(-1).results.prs, [url]);
    await post("echo task", { plan: [{ step: "Verify results", status: "in_progress" }] });
    assert.equal(claims.at(-1).task, "Verify results");
    await event(tool, { ...standard, prompt: "Next task" });
    assert.equal(claims.at(-1).now, "");
    assert.equal(claims.at(-1).task, "Next task");
    assert.deepEqual(claims.at(-1).results.prs, [url]);
  });
}
