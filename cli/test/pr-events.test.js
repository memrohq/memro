// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";
import { observePR, ownedPRs, prIntent, prNotices } from "../src/pr-events.js";
import { ADAPTERS, handle, run, flushReports } from "../src/hook.js";
import { installHooks } from "../src/clients.js";

const url = "https://github.com/example/repo/pull/42";
const post = (cmd, result, name = "exec_command") => ({
  hook_event_name: "PostToolUse", tool_name: name, tool_input: { cmd }, tool_result: result,
});
const view = (state, updatedAt) => (bin, args, options) => {
  assert.equal(bin, "gh");
  assert.deepEqual(args.slice(0, 2), ["pr", "view"]);
  assert.equal(options.windowsHide, true);
  assert.ok(options.timeout <= 1000);
  return JSON.stringify({ url, state, updatedAt, headRefOid: "abc" });
};
function isolate(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "memro-pr-"));
  const old = process.env.MEMRO_HOME;
  process.env.MEMRO_HOME = cwd;
  process.env.MEMRO_DISABLE_CONFLICT_SCAN = "1";
  fs.mkdirSync(path.join(cwd, ".memro"));
  fs.writeFileSync(path.join(cwd, ".memro", "local.json"), '{"enabled":false}');
  t.after(async () => {
    await flushReports();
    if (old === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = old;
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return cwd;
}

test("successful mutations produce canonical events and distinct revisions, reads never query gh", () => {
  let calls = 0;
  const offline = () => { calls++; throw Error("offline"); };
  for (const cmd of ["git status", "gh pr list", "echo gh pr create", "git push --dry-run", "gh pr merge 42 --auto", "gh pr create --dry-run"]) {
    assert.equal(observePR(post(cmd, url), "codex", "a", offline), null);
  }
  assert.equal(observePR(post("gh pr create", { exit_code: 1, stdout: url }), "codex", "a", offline), null);
  assert.equal(calls, 0);
  const opened = observePR(post("gh pr create", url), "codex", "a", offline);
  assert.equal(opened.action, "opened");
  const edit = post("gh pr edit 42", { exit_code: 0 }, "PowerShell");
  const update = observePR(edit, "claude-code", "a", view("OPEN", "1"));
  assert.equal(update.action, "updated");
  assert.equal(update.id, observePR(post("git push", "done", "Bash"), "claude-code", "b", view("OPEN", "1")).id);
  assert.notEqual(update.id, observePR(edit, "codex", "a", view("OPEN", "2")).id);
  const merge = post("gh pr merge 42", { exit_code: 0 });
  assert.equal(observePR(merge, "codex", "a", view("OPEN", "2")), null);
  assert.equal(observePR(merge, "codex", "a", view("MERGED", "3")).action, "merged");
  assert.equal(observePR(merge, "codex", "a", offline), null);
  assert.equal(calls, 1);
  assert.equal(observePR({ ...post("", { html_url: url }), tool_name: "mcp__github__create_pull_request" }, "codex", "a").url, url);
});

test("owned results follow verified creates, pushes and merges only, newest first", () => {
  const seen = "https://github.com/example/unrelated/pull/22";
  const apply = (previous, cmd, output, lookup) =>
    ownedPRs(previous, observePR(post(cmd, output), "codex", "sender", lookup));
  assert.deepEqual(apply([], "gh pr view 22", seen), []);
  assert.deepEqual(apply([], "echo " + seen, seen), []);
  assert.deepEqual(apply([], "gh pr edit 42", "ok", view("OPEN", "1")), []);
  assert.deepEqual(apply([], "git push", "Everything up-to-date", view("OPEN", "2")), []);
  assert.deepEqual(apply([], "git push", "done"), []);
  assert.deepEqual(apply([], "git push origin topic", "done", view("OPEN", "3")), [url]);
  assert.deepEqual(apply([], "gh pr merge 42", "done", view("MERGED", "4")), [url]);
  let list = [];
  const link = (n) => "https://github.com/example/repo/pull/" + n;
  for (let n = 1; n <= 12; n++) list = apply(list, "gh pr create", link(n));
  assert.deepEqual(list, [12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map(link));
  list = apply(list, "gh pr merge 6", "Merged " + link(6));
  assert.deepEqual(list, [6, 12, 11, 10, 9, 8, 7, 5, 4, 3].map(link));
});

test("Gemini exit information is optional and free-form display text cannot imply success", () => {
  const response = (tool_response) => ADAPTERS["gemini-cli"].in({
    hook_event_name: "AfterTool", tool_name: "run_shell_command", tool_input: { command: "npm test" }, tool_response,
  });
  assert.equal(response({ llmContent: "ok", returnDisplay: "Exit Code: 0" }).exit_code, "0");
  assert.equal(response({ llmContent: "Exit Code: -1" }).exit_code, "-1");
  for (const llmContent of ["", "Exit Code: unknown", "maybe Exit Code: 0", [{ text: "done" }]]) {
    assert.equal(response({ llmContent }).result_unknown, true);
  }
  assert.equal(response({ error: "interrupted" }).is_error, true);
});

test("post-tool failures cancel pending PRs even if a link appears in the error", (t) => {
  const cwd = isolate(t);
  const command = "gh pr create";
  for (const [tool, raw] of Object.entries({
    "gemini-cli": { hook_event_name: "AfterTool", tool_name: "run_shell_command", tool_input: { command },
      tool_response: { llmContent: url + "\nExit Code: 1" } },
    antigravity: { hookEventName: "PostToolUse", conversationId: "failed", toolCall: { name: "run_command", args: { CommandLine: command } }, result: url, error: "failed" },
    vscode: { hook_event_name: "PostToolUse", session_id: "failed", tool_name: "Bash", tool_input: { command }, tool_response: url, is_error: true },
    opencode: { ...post(command, url), exit_code: 1 },
  })) {
    const before = { ...post(command), cwd, hook_event_name: "PreToolUse" };
    const after = ADAPTERS[tool]?.in({ ...raw, cwd }) || { ...raw, cwd };
    assert.equal(observePR(before, tool, tool, () => ""), null);
    assert.equal(observePR(after, tool, tool, view("OPEN", "2")), null, tool);
    assert.equal(observePR({ cwd, hook_event_name: "Stop" }, tool, tool, view("OPEN", "2")), null, tool);
  }
});

test("registrations without results compare actual changes once without polling ordinary hooks", (t) => {
  const cwd = isolate(t);
  for (const tool of ["cursor", "opencode", "gemini-cli", "antigravity"]) {
    const before = { ...post("gh pr edit 42"), cwd, hook_event_name: "PreToolUse" };
    assert.equal(observePR(before, tool, tool, view("OPEN", "1")), null);
    assert.equal(observePR({ cwd, hook_event_name: "Stop" }, tool, tool, view("OPEN", "2")).action, "updated");
    assert.equal(observePR({ cwd, hook_event_name: "Stop" }, tool, tool, () => assert.fail()), null);
    const push = { ...before, tool_input: { cmd: "git push" } };
    observePR(push, tool, tool, view("OPEN", "1"));
    const change = observePR({ cwd, hook_event_name: "Stop" }, tool, tool, view("OPEN", "2"));
    assert.deepEqual(ownedPRs([], change), [url], tool);
    observePR(before, tool, tool, view("OPEN", "2"));
    assert.equal(observePR({ cwd, hook_event_name: "Stop" }, tool, tool, view("OPEN", "2")), null);
  }
});

test("deduplicate on each receiving machine and reject untrusted text", () => {
  const message = prIntent(observePR(post("gh pr create", url), "codex", "a"), "a");
  const seen = new Set();
  const first = (session, id) => !seen.has(session + id) && seen.add(session + id);
  assert.equal(prNotices([message], "a", first), "");
  assert.equal(prNotices([{ ...message, intent: message.intent + "\nextra" }], "b", first), "");
  for (const receiver of ["mac", "win", "linux"]) {
    assert.equal(prNotices([message, message], receiver, first), "Memro: PR opened " + url);
    assert.equal(prNotices([message], receiver, first), "");
  }
});

test("installed hook publishes once, shares board links, and delivers at prompt only", async (t) => {
  const cwd = isolate(t);
  installHooks({ tool: "claude-code" });
  assert.ok(fs.existsSync(path.join(cwd, ".memro", "hooks", "pr-events.js")));
  const intents = [], claims = [];
  const cfg = { api: "https://example.invalid" };
  t.mock.method(globalThis, "fetch", async (route, options) => {
    const body = JSON.parse(options.body || "{}");
    if (route.endsWith("/intent")) intents.push(body);
    if (route.endsWith("/claim")) claims.push(body);
    return { ok: true, json: async () => ({ granted: true, intents, claims: [] }) };
  });
  const change = { ...post("gh pr create", url), cwd, session_id: "sender01" };
  await handle(change, cfg, "codex");
  await handle(change, cfg, "codex");
  await flushReports();
  assert.equal(intents.length, 1);
  assert.deepEqual(claims[0].status.results.prs, [url]);
  assert.equal(claims[0].status.results.last_pr.action, "opened");
  assert.equal(claims[0].status.now, "PR opened " + url);
  for (const tool of ["cursor", "windsurf"]) {
    const fields = tool === "cursor" ? { hook_event_name: "beforeSubmitPrompt", conversation_id: "viewer01" }
      : tool === "windsurf" ? { agent_action_name: "pre_user_prompt", trajectory_id: "viewer01" }
      : { hook_event_name: "UserPromptSubmit", session_id: "viewer01" };
    assert.equal(await run({ cwd, ...fields }, cfg, tool), null);
  }
  const standard = { hook_event_name: "UserPromptSubmit", session_id: "peer1234", prompt: "Continue" };
  for (const [tool, fields] of Object.entries({
    "claude-code": standard, codex: standard, opencode: standard, vscode: standard,
    "gemini-cli": { ...standard, hook_event_name: "BeforeAgent" },
    antigravity: { hookEventName: "PreInvocation", conversationId: "peer1234", lastUserInput: "Continue" },
  })) {
    const prompt = () => run({ cwd, ...fields }, cfg, tool);
    assert.ok(JSON.stringify(await prompt()).includes(url), tool);
    assert.ok(!JSON.stringify(await prompt()).includes(url), tool);
  }
  fs.writeFileSync(path.join(cwd, ".memro", "local.json"), '{"enabled":false,"share_intents":false}');
  await handle({ ...change, session_id: "private1" }, cfg, "codex");
  await flushReports();
  assert.equal(intents.length, 1);
  assert.equal(claims.at(-1).status.results, undefined);
});
