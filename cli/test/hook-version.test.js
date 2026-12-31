// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import "../test-support/workspace-env.js";
import { installHookFiles, installHooks, HOOK_FILE, HOOK_MODULES, HOOK_TARGETS } from "../src/clients.js";
import { readHookVersion, expectedHookVersion } from "../src/hook-version.js";

function isolate(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "memro hook version "));
  const old = process.env;
  process.env = { ...old, MEMRO_HOME: cwd, MEMRO_DISABLE_CONFLICT_SCAN: "1" };
  t.after(() => {
    process.env = old;
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10 });
  });
  fs.mkdirSync(path.join(cwd, ".memro"));
  fs.writeFileSync(path.join(cwd, ".memro", "local.json"), '{"enabled":false}');
  return { cwd, stamp: path.join(path.dirname(HOOK_FILE()), "hook-version.json") };
}

test("installHookFiles stamps the requested runtime without registering a client", (t) => {
  const { cwd, stamp } = isolate(t);
  const hooks = path.join(cwd, "other machine", ".memro", "hooks");
  installHookFiles(hooks);
  assert.ok(HOOK_MODULES.includes("hook-version.js"));
  assert.ok(fs.existsSync(path.join(hooks, "hook-version.js")));
  const script = fs.readFileSync(path.join(hooks, "memro-hook.mjs"));
  const metadata = JSON.parse(fs.readFileSync(path.join(hooks, "hook-version.json")));
  assert.deepEqual(metadata, { hook: expectedHookVersion(script) });
  assert.equal(fs.existsSync(stamp), false);
  assert.equal(fs.existsSync(HOOK_FILE()), false);
});

const standard = { hook_event_name: "UserPromptSubmit", session_id: "sample01", prompt: "Verify" };
const prompts = {
  "claude-code": standard,
  codex: standard,
  opencode: { ...standard, session_id: "ses_abcdefghijklmnop" },
  "gemini-cli": { ...standard, hook_event_name: "BeforeAgent" },
  cursor: { hook_event_name: "beforeSubmitPrompt", conversation_id: "sample01", prompt: "Verify" },
  antigravity: { hookEventName: "PreInvocation", conversationId: "sample01", lastUserInput: "Verify" },
  vscode: standard,
  windsurf: { agent_action_name: "pre_user_prompt", trajectory_id: "sample01", tool_info: { user_prompt: "Verify" } },
};

for (const tool of Object.keys(HOOK_TARGETS)) {
  test(tool + " publishes the installed hook build", async (t) => {
    const { cwd, stamp } = isolate(t);
    installHooks({ scope: "project", cwd, tool });
    const bytes = fs.readFileSync(HOOK_FILE());
    assert.equal(bytes.includes(13), false);
    const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url)));
    const hook = version + "+" + createHash("sha256").update(bytes).digest("hex").slice(0, 12);
    assert.deepEqual(JSON.parse(fs.readFileSync(stamp)), { hook });
    assert.equal(expectedHookVersion(), hook);

    const claims = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (url.endsWith("/coordination/claim")) {
        const { status } = JSON.parse(options.body);
        if (status) claims.push(status);
      }
      return { ok: true, json: async () => ({ granted: true, intents: [], claims: [] }) };
    });
    const { run, flushReports } = await import(pathToFileURL(HOOK_FILE()).href);
    const report = async () => {
      await run({ cwd, ...prompts[tool] }, { api: "https://example.invalid" }, tool);
      await flushReports();
      return claims.shift();
    };
    assert.equal((await report()).hook, hook);
    fs.unlinkSync(stamp);
    assert.equal((await report()).hook, "unknown");
    installHooks({ scope: "project", cwd, tool });
    assert.equal((await report()).hook, hook);
  });
}

test("malformed version metadata fails open without echoing contents", (t) => {
  const { stamp } = isolate(t);
  fs.mkdirSync(path.dirname(stamp));
  for (const data of ["{", "null", "{}", '{"hook":"unrelated text"}', '{"hook":42}']) {
    fs.writeFileSync(stamp, data);
    assert.equal(readHookVersion(), "unknown");
  }
});
