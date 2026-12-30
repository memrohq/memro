// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";
import { run, flushReports } from "../src/hook.js";

const prompt = "Review a change.";
const standard = { hook_event_name: "UserPromptSubmit", session_id: "offline1", prompt };
const prompts = {
  codex: standard,
  "claude-code": standard,
  "gemini-cli": { ...standard, hook_event_name: "BeforeAgent" },
  cursor: { hook_event_name: "beforeSubmitPrompt", conversation_id: "cursor-1", prompt },
  opencode: { ...standard, session_id: "ses_abcdefghijklmnop" },
  antigravity: { hookEventName: "PreInvocation", conversationId: "ag-1", lastUserInput: prompt },
  vscode: standard,
  windsurf: { agent_action_name: "pre_user_prompt", trajectory_id: "w-1", tool_info: { user_prompt: prompt } },
};

for (const [tool, input] of Object.entries(prompts)) {
  test(tool + " clears the prompt timer and fails open when offline", async (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "memro offline "));
    const home = process.env.MEMRO_HOME;
    const conflictScan = process.env.MEMRO_DISABLE_CONFLICT_SCAN;
    process.env.MEMRO_HOME = cwd;
    process.env.MEMRO_DISABLE_CONFLICT_SCAN = "1";
    t.after(() => {
      if (home === undefined) delete process.env.MEMRO_HOME;
      else process.env.MEMRO_HOME = home;
      if (conflictScan === undefined) delete process.env.MEMRO_DISABLE_CONFLICT_SCAN;
      else process.env.MEMRO_DISABLE_CONFLICT_SCAN = conflictScan;
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    fs.mkdirSync(path.join(cwd, ".memro"));
    fs.writeFileSync(path.join(cwd, ".memro", "local.json"), '{"enabled":false}');
    fs.writeFileSync(path.join(cwd, ".memro", "rules.md"), "- Never deploy on Fridays.\n");
    t.mock.method(globalThis, "fetch", async () => { throw Error("offline"); });
    // Inspect the actual timer without sleeping through the six-second budget.
    const budget = 6103;
    const timers = t.mock.method(globalThis, "setTimeout");
    const cleared = t.mock.method(globalThis, "clearTimeout");
    const result = await run({ ...input, cwd }, { api: "https://example.invalid" }, tool, budget);
    await flushReports();
    const timer = timers.mock.calls.find((call) => call.arguments[1] === Math.floor(budget * 0.8))?.result;
    assert.ok(timer && cleared.mock.calls.some((call) => call.arguments[0] === timer));
    assert.equal(result?.decision, undefined);
    assert.equal(result?.permission, undefined);
    if (["codex", "claude-code", "gemini-cli"].includes(tool)) {
      assert.match(result.hookSpecificOutput.additionalContext, /Never deploy on Fridays/);
    }
    const events = fs.readFileSync(path.join(cwd, ".memro", "hooks", "log.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    // A developer may have herdr installed but not running, which logs its own line.
    assert.deepEqual(events.filter((e) => e.tool === tool && e.outcome !== "herdr-unavailable").map((e) => e.outcome), ["prompt-failed"]);
  });
}
