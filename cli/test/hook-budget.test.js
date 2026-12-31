// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";
import { run } from "../src/hook.js";

// Hook logs and state go to a temporary home, never the developer's real ~/.memro.
const budgetHome = fs.mkdtempSync(path.join(os.tmpdir(), "memro-hook-budget-home-"));
process.env.MEMRO_HOME = budgetHome;
fs.mkdirSync(path.join(budgetHome, ".memro"));
fs.writeFileSync(path.join(budgetHome, ".memro", "local.json"), '{"enabled":false}');
test.after(() => fs.rmSync(budgetHome, { recursive: true, force: true, maxRetries: 5 }));

// The slow-Git and SessionEnd cases also run against the suite home.
test.before(() => {
  const settings = path.join(process.env.MEMRO_HOME, ".memro");
  fs.mkdirSync(settings, { recursive: true });
  fs.writeFileSync(path.join(settings, "local.json"), '{"enabled":false}');
});

const stalledFetch = (_url, { signal } = {}) => new Promise((_resolve, reject) => {
  const abort = () => reject(signal.reason || new Error("stalled request aborted"));
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
});

const stalledPrompts = {
  "claude-code": { hook_event_name: "UserPromptSubmit", session_id: "budget-claude", prompt: "Continue" },
  codex: { hook_event_name: "UserPromptSubmit", session_id: "budget-codex", prompt: "Continue" },
  "gemini-cli": { hook_event_name: "BeforeAgent", session_id: "budget-gemini", prompt: "Continue" },
  cursor: { hook_event_name: "beforeSubmitPrompt", conversation_id: "budget-cursor", prompt: "Continue" },
  opencode: { hook_event_name: "UserPromptSubmit", session_id: "budget-opencode", prompt: "Continue" },
  antigravity: { hookEventName: "PreInvocation", conversationId: "budget-antigravity", lastUserInput: "Continue" },
  vscode: { hook_event_name: "UserPromptSubmit", session_id: "budget-vscode", prompt: "Continue" },
  windsurf: { agent_action_name: "pre_user_prompt", trajectory_id: "budget-windsurf", tool_info: { user_prompt: "Continue" } },
};

for (const [tool, input] of Object.entries(stalledPrompts)) {
  test(`${tool} returns within 80% of its budget when the API never resolves`, async (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "memro hook budget "));
    const previousHome = process.env.MEMRO_HOME;
    const conflictScan = process.env.MEMRO_DISABLE_CONFLICT_SCAN;
    process.env.MEMRO_HOME = cwd;
    process.env.MEMRO_DISABLE_CONFLICT_SCAN = "1";
    t.after(() => {
      if (previousHome === undefined) delete process.env.MEMRO_HOME;
      else process.env.MEMRO_HOME = previousHome;
      if (conflictScan === undefined) delete process.env.MEMRO_DISABLE_CONFLICT_SCAN;
      else process.env.MEMRO_DISABLE_CONFLICT_SCAN = conflictScan;
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    fs.mkdirSync(path.join(cwd, ".memro"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".memro", "local.json"), '{"enabled":false}');
    t.mock.method(globalThis, "fetch", stalledFetch);
    const budgetMs = 5000;
    const started = performance.now();
    await run({ ...input, cwd }, { api: "https://example.invalid", apiKey: "test-only" }, tool, budgetMs);
    assert.ok(performance.now() - started < budgetMs * 0.8, `${tool} exceeded ${budgetMs * 0.8}ms`);
  });
}

test("the shorter Codex SessionEnd deadline is bounded too", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "memro hook end "));
  // Isolate the stalled API deadline from host Git startup. The next test
  // explicitly exercises slow Git.
  const previous = process.env;
  // Windows may inherit Path instead of PATH. A replacement object loses
  // case-insensitive lookup and can leave the real Git visible to spawn.
  const isolated = Object.fromEntries(Object.entries(previous).filter(([key]) => key.toUpperCase() !== "PATH"));
  process.env = { ...isolated, MEMRO_HOME: cwd, PATH: cwd };
  t.after(() => { process.env = previous; });
  const conflictScan = process.env.MEMRO_DISABLE_CONFLICT_SCAN;
  process.env.MEMRO_DISABLE_CONFLICT_SCAN = "1";
  fs.mkdirSync(path.join(cwd, ".memro"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".memro", "local.json"), '{"enabled":false}');
  t.after(() => {
    if (conflictScan === undefined) delete process.env.MEMRO_DISABLE_CONFLICT_SCAN;
    else process.env.MEMRO_DISABLE_CONFLICT_SCAN = conflictScan;
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  t.mock.method(globalThis, "fetch", stalledFetch);
  const started = performance.now();
  await run({ hook_event_name: "SessionEnd", session_id: "budget-end", cwd }, { api: "https://example.invalid", apiKey: "test-only" }, "codex", 3000);
  assert.ok(performance.now() - started < 3000 * 0.8);
});

test("Codex stays under its real 10 second budget with a stalled API and slow Git", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro slow git "));
  const cwd = path.join(root, "repo");
  const bins = path.join(root, "bin");
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  fs.mkdirSync(bins);
  const gitFile = path.join(bins, process.platform === "win32" ? "git.cmd" : "git");
  const slow = process.platform === "win32"
    ? '@echo off\r\nnode -e "setTimeout(() => {}, 3000)"\r\n'
    : '#!/bin/sh\nexec node -e \'setTimeout(() => {}, 3000)\'\n';
  fs.writeFileSync(gitFile, slow);
  if (process.platform !== "win32") fs.chmodSync(gitFile, 0o755);
  const previousPath = process.env.PATH;
  const conflictScan = process.env.MEMRO_DISABLE_CONFLICT_SCAN;
  process.env.PATH = `${bins}${path.delimiter}${previousPath || ""}`;
  process.env.MEMRO_DISABLE_CONFLICT_SCAN = "1";
  t.after(() => {
    process.env.PATH = previousPath;
    if (conflictScan === undefined) delete process.env.MEMRO_DISABLE_CONFLICT_SCAN;
    else process.env.MEMRO_DISABLE_CONFLICT_SCAN = conflictScan;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  t.mock.method(globalThis, "fetch", stalledFetch);
  const started = performance.now();
  await run({ hook_event_name: "UserPromptSubmit", session_id: "slow-git-codex", prompt: "Continue", cwd },
    { api: "https://example.invalid", apiKey: "test-only" }, "codex", 10_000);
  assert.ok(performance.now() - started < 8000, `Codex hook took ${(performance.now() - started).toFixed(0)}ms`);
});
