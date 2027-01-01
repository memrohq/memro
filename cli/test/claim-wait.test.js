// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync } from "../src/child.js";
import { coordinatorHome } from "../test-support/coordinator.js";
import { isolateGit } from "../test-support/git-env.js";
import "../test-support/workspace-env.js";

const home = coordinatorHome(test, "memro-wait-");
isolateGit(home);
process.env.MEMRO_LOCAL_PORT = "0";
process.env.MEMRO_HOOKS_DIR = path.join(home, ".memro", "hooks");
delete process.env.MEMRO_SESSION_ID;
fs.mkdirSync(process.env.MEMRO_HOOKS_DIR, { recursive: true });
fs.writeFileSync(path.join(home, ".memro", "credentials.json"), JSON.stringify({ mode: "local" }));
const { serve } = await import("../src/local.js");
const hook = fileURLToPath(new URL("../src/hook.js", import.meta.url));

test("two offline Codex sessions see a file wait before polling and on timeout or release", async t => {
  const cwd = path.join(home, "shop");
  execFileSync("git", ["init", "-q", cwd]);
  const { coordinator, server, close } = await serve({ port: 0, cloud: null });
  t.after(() => close());
  assert.notEqual(server.address().port, 47817);

  // Exercise the actual hook streams. Keep stdout a single JSON response.
  function edit(session_id, seconds, onStart) {
    return new Promise((resolve, reject) => {
      const env = { ...process.env };
      if (seconds == null) delete env.MEMRO_HOOK_WAIT_SECONDS;
      else env.MEMRO_HOOK_WAIT_SECONDS = String(seconds);
      const child = execFile(process.execPath, [hook, "codex"], {
        cwd, timeout: 20000, env,
      }, (err, stdout, stderr) => err ? reject(err) : resolve({ stdout, stderr }));
      let progress = "";
      if (onStart) child.stderr.on("data", chunk => {
        progress += chunk;
        if (onStart && progress.includes("Waiting up to")) {
          onStart();
          onStart = null;
        }
      });
      child.stdin.end(JSON.stringify({ cwd, session_id, hook_event_name: "PreToolUse", tool_name: "apply_patch",
        tool_input: { command: "*** Begin Patch\n*** Add File: cart.js\n+// test\n*** End Patch" } }));
    });
  }

  const owner = await edit("11111111", 1);
  assert.doesNotMatch(owner.stderr, /waiting/i);
  const blocked = await edit("22222222", 0.2);
  assert.match(blocked.stderr, /Waiting up to 0\.2s.*shop\/cart\.js.*codex:11111111.*Codex editing cart\.js/);
  assert.match(blocked.stderr, /Timed out.*shop\/cart\.js.*codex:11111111.*Codex editing cart\.js/);
  const timeout = JSON.parse(blocked.stdout);
  assert.match(timeout.systemMessage, /Timed out.*codex:11111111.*0\.2s/);
  const denial = timeout.hookSpecificOutput;
  assert.equal(denial.permissionDecision, "deny");
  assert.match(denial.permissionDecisionReason, /codex:11111111.*Codex editing cart\.js.*0\.2s/);

  // Only release in response to the live notice. Printing at exit cannot pass.
  const acquired = await edit("22222222", undefined, () => {
    coordinator.routes["POST /coordination/release"]({ resource: "shop/cart.js", session_id: "codex:11111111" });
  });
  assert.match(acquired.stderr, /Waiting up to 60s.*codex:11111111/);
  assert.match(acquired.stderr, /Acquired.*shop\/cart\.js.*codex:11111111.*Codex editing cart\.js/);
  const reply = JSON.parse(acquired.stdout);
  assert.match(reply.systemMessage, /Acquired.*codex:11111111.*60s/);
  const result = reply.hookSpecificOutput;
  assert.notEqual(result.permissionDecision, "deny");
  assert.match(result.additionalContext, /Acquired.*shop\/cart\.js.*codex:11111111.*Codex editing cart\.js.*60s/);
});
