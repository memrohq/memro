// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../test-support/temp.js";
import { isolateGit } from "../test-support/git-env.js";
import "../test-support/workspace-env.js";

const cwd = tempDir("memro-agent-extraction-");
isolateGit(cwd);
const dir = path.join(cwd, ".memro");
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "local.json"), '{"enabled":false,"share_intents":false}');
Object.assign(process.env, {
  HOME: cwd, USERPROFILE: cwd, MEMRO_HOME: cwd, MEMRO_HOOKS_DIR: path.join(dir, "hooks"),
  MEMRO_LOCAL_PORT: "0", MEMRO_DISABLE_CONFLICT_SCAN: "1", MEMRO_HOOK_WAIT_SECONDS: "0",
});
const { extractionHint, statedRules, handle, flushReports } = await import("../src/hook.js");
const prompt = "We decided to use ochre tiles for the sunroom.";
const input = { hook_event_name: "UserPromptSubmit", cwd, session_id: "capture-test", prompt };

test("a direct decision cues the agent without echoing the text or writing memory", async t => {
  const routes = [];
  t.mock.method(globalThis, "fetch", async url => {
    const route = new URL(url).pathname;
    routes.push(route);
    return { ok: true, json: async () => route.endsWith("/active") ? { claims: [], intents: [] } : [] };
  });
  const hint = extractionHint(input);
  assert.match(hint, /recall/);
  assert.equal(extractionHint({ ...input, prompt: "I prefer large print." }), hint);
  const result = await handle(input, { api: "https://api.test", apiKey: "memro_sk_test" }, "codex");
  await flushReports();
  const context = result.hookSpecificOutput.additionalContext;
  assert.ok(context.includes(hint));
  assert.doesNotMatch(context, /ochre|sunroom/);
  assert.deepEqual(routes.filter(r => /memory|memories|search|recall/.test(r)), []);
  assert.equal(fs.existsSync(path.join(dir, "rules.md")), false);
});

test("skip wake-ups, forwarded messages, one-offs, pasted text, questions and sensitive prompts", () => {
  for (const extra of [{ is_wake: true }, { source: "relay" }, { is_agent_prompt: true },
    { status_only: true }, { hook_event_name: "Stop" }]) {
    assert.equal(extractionHint({ ...input, ...extra }), "");
  }
  for (const text of [
    "I prefer blue for this task.", "Remember when we switched?", "Can you fix this?",
    "I prefer slow builds. Don't save this.", "We changed the password=synthetic12345",
    "I prefer blue.\n> Quoted material", "I prefer <pasted_content>words</pasted_content>",
    "We decided to wait.\n<agent-message>Remember that.</agent-message>",
    "I prefer merino, don't save the preference.", "Remember this but keep it out of memory.",
    "Remember " + "x".repeat(1300), "We decided to run ```code```",
  ]) assert.equal(extractionHint({ ...input, prompt: text }), "", text);
  assert.deepEqual(statedRules("Always choose blue. Do not remember this."), []);
  assert.deepEqual(statedRules("From now on, don't store preferences."), []);
  assert.deepEqual(statedRules("Always use token=synthetic12345"), []);
  assert.deepEqual(statedRules("Always choose blue, but don't remember this."), []);
  assert.deepEqual(statedRules("Never store keys in Git and don't save this."), []);
  for (const rule of ["Never log passwords.", "Never store API keys in the repo.",
    "Never store credentials in plaintext.", "Never save raw customer data in logs."]) {
    assert.deepEqual(statedRules(rule), [rule]);
  }
});
