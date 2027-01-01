// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { windowsLaunchCode } from "../src/hook.js";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "../src/child.js";
import { installHookFiles } from "../src/clients.js";
import { sqliteAvailable } from "../src/light-store.js";
import "../test-support/workspace-env.js";

test("Windows launch diagnostics keep only a bounded failure category", () => {
  assert.equal(windowsLaunchCode({ killed: true, code: 1 }), "timeout");
  assert.equal(windowsLaunchCode({ code: "ENOENT", message: "private" }), "ENOENT");
  assert.equal(windowsLaunchCode({ code: "EPERM" }), "EPERM");
  assert.equal(windowsLaunchCode({ code: 1, stderr: "private" }), "exit-1");
  assert.equal(windowsLaunchCode({ code: "private" }), "unknown");
});

test("a Windows cold start closes the Codex hook pipes while the coordinator stays available", {
  skip: process.platform !== "win32" || !sqliteAvailable(),
}, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro hook & cold "));
  const dir = path.join(home, ".memro");
  const hooks = path.join(dir, "hooks");
  const settings = path.join(dir, "local.json");
  t.after(async () => {
    // The coordinator observes removal of its registration and releases SQLite.
    const pid = fs.existsSync(settings) && JSON.parse(fs.readFileSync(settings, "utf8")).pid;
    fs.rmSync(settings, { force: true });
    if (Number.isSafeInteger(pid) && pid > 1) {
      const deadline = Date.now() + 10000;
      while (true) {
        try { process.kill(pid, 0); } catch (err) {
          if (err.code === "ESRCH") break;
          throw err;
        }
        assert.ok(Date.now() < deadline, "coordinator did not exit after registration was removed");
        await delay(100);
      }
    }
    await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10 });
  });
  installHookFiles(hooks);
  fs.writeFileSync(path.join(dir, "credentials.json"), JSON.stringify({ mode: "local" }));
  fs.writeFileSync(settings, JSON.stringify({ enabled: true }));
  const env = {
    ...process.env, MEMRO_HOME: home, MEMRO_API_KEY: "", MEMRO_LOCAL_PORT: "0",
    MEMRO_DISABLE_CONFLICT_SCAN: "1", TEST_NODE: process.execPath, TEST_HOOK: path.join(hooks, "memro-hook.mjs"),
  };
  // PowerShell exposes the inherited pipe that launching Node directly misses.
  // Waiting for 'exit' alone would pass even when the reader never receives EOF.
  const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(shell, ["-NoProfile", "-NonInteractive", "-Command",
    "[Console]::In.ReadToEnd() | & $env:TEST_NODE $env:TEST_HOOK codex"], { env, cwd: home });
  const closed = once(child, "close", { signal: AbortSignal.timeout(10000) });
  child.stdout.resume();
  child.stderr.resume();
  child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", session_id: "cold-start", cwd: home, source: "startup" }));
  try {
    assert.equal((await closed)[0], 0);
  } finally {
    if (child.exitCode === null) child.kill();
  }
  const events = fs.readFileSync(path.join(hooks, "log.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(events.some(e => e.event === "SessionStart" && e.outcome === "hook-done"), JSON.stringify(events));
  const { port, pid } = JSON.parse(fs.readFileSync(settings, "utf8"));
  const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000), redirect: "error" });
  assert.equal(res.ok, true);
  assert.equal((await res.json()).pid, pid);
});
