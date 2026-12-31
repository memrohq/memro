// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";
import { features, setupReview, practiceHandoff } from "../src/setup-review.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-review-"));
after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 }));
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, MEMRO_HOME: home, CODEX_HOME: path.join(home, ".codex"),
  XDG_CONFIG_HOME: path.join(home, ".config"), APPDATA: path.join(home, "AppData"),
  OPENCODE_CONFIG_DIR: path.join(home, ".opencode"),
});
fs.mkdirSync(path.join(home, ".memro"));
fs.writeFileSync(path.join(home, ".memro", "local.json"), '{"enabled":false}');
// A detached scanner cannot use this file's mocked API and can recreate
// the fixture after teardown. Scanner behavior has its own tests.
process.env.MEMRO_DISABLE_CONFLICT_SCAN = "1";
const { installHooks, checkHooks } = await import("../src/clients.js");
const { run, handle, sessionOf } = await import("../src/hook.js");
const choose = (...names) => features(names.map(value => ({ value })));

test("memory, file coordination and messages are independent", () => {
  for (const memory of [false, true]) {
    const base = memory ? ["memory"] : [];
    assert.deepEqual(choose(...base), { memory, hooks: false, hookMode: "both" });
    assert.deepEqual(choose(...base, "coordination"), { memory, hooks: true, hookMode: "coordination" });
    assert.deepEqual(choose(...base, "messages"), { memory, hooks: true, hookMode: "messages" });
    assert.deepEqual(choose(...base, "coordination", "messages"), { memory, hooks: true, hookMode: "both" });
  }
});

test("review explains the destination, scope, selected tools and provider without keys", () => {
  const targets = [{ name: "Codex" }];
  const opts = { ...choose("memory", "messages"), offline: true, key: "fake-secret" };
  const setup = { storage: "light", embeddings: "voyage", config: { key: "fake-secret" },
    disclosure: "All existing and new memories and searches go to Voyage." };
  const lines = setupReview({ opts, targets, setup, scope: "project" }).join("\n");
  assert.match(lines, /This computer · This project\nMemory · Messages\nCodex/);
  assert.ok(lines.includes(setup.disclosure));
  assert.doesNotMatch(lines, /fake-secret|Coordination/);
  const cloud = setupReview({ opts: choose("memory", "coordination"), targets }).join("\n");
  assert.match(cloud, /Memro Cloud · All projects/);
  assert.match(cloud, /claims/);
  assert.doesNotMatch(cloud, /Messages/);
  const only = setupReview({ opts: { ...choose("coordination"), offline: true }, targets }).join("\n");
  assert.doesNotMatch(only, /Memory|Search|Cloud|Messages/);
});

test("setup hands off once on request and keeps the retry command on skip or failure", async () => {
  const lines = [], collect = text => lines.push(text);
  const out = { warn: collect, line: collect, command: collect };
  let runs = 0;
  await practiceHandoff(true, out, async () => { runs++; });
  assert.deepEqual(lines, []);
  await practiceHandoff(false, out, async () => { runs++; });
  assert.equal(runs, 1);
  assert.equal(lines.pop(), "npx memro-cli tour");
  await practiceHandoff(true, out, async () => { throw Error("private path"); });
  assert.equal(lines.pop(), "npx memro-cli tour");
  assert.doesNotMatch(lines.join(" "), /private path/);
});

test("reconnecting changes the installed mode without leaving older hook commands", () => {
  for (const tool of ["codex", "opencode"]) {
    const install = mode => fs.readFileSync(installHooks({ tool, mode }), "utf8");
    assert.match(install("messages"), /--messages-only/);
    assert.equal(checkHooks({ tool }).configured, true);
    const coordination = install("coordination");
    assert.match(coordination, /--no-inbox/);
    assert.doesNotMatch(coordination, /--messages-only/);
    assert.doesNotMatch(install("both"), /--messages-only|--no-inbox/);
  }
});

test("messages alone read the inbox once without claiming edits or running the Git guard", async t => {
  const cfg = { api: "https://api.test", apiKey: "test", messagesOnly: true };
  const input = { session_id: "setup-123", cwd: home, hook_event_name: "UserPromptSubmit", prompt: "hi" };
  const session = sessionOf(input, "codex");
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(url);
    return { ok: true, json: async () => ({ granted: true, claims: [], intents: [
      { id: "one", session_id: "peer", resource: "inbox/" + session, intent: "ready for review" },
    ] }) };
  });
  const edit = { ...input, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "a.js" } };
  assert.equal(await run(edit, cfg, "codex", undefined, () => assert.fail("guard")), null);
  assert.deepEqual(calls, []);
  const muted = await handle(input, { ...cfg, messagesOnly: false, noInbox: true }, "codex");
  assert.doesNotMatch(JSON.stringify(muted ?? {}), /ready for review/);
  calls.length = 0;
  assert.match((await handle(input, cfg, "codex")).hookSpecificOutput.additionalContext, /ready for review/);
  assert.equal(await handle(input, cfg, "codex"), null);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(url => url.includes("/coordination/active?resource=inbox%2F")));
});
