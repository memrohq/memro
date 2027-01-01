// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { windowsLaunchCode } from "../src/hook.js";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { stopCoordinator } from "../test-support/coordinator.js";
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

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) {
    if (err.code === "ESRCH") return false;
    throw err;
  }
}

function coldStart() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro hook & cold "));
  const dir = path.join(home, ".memro");
  const hooks = path.join(dir, "hooks");
  const settings = path.join(dir, "local.json");
  // PowerShell detaches the daemon. Record ownership before its entry point
  // runs, even when the hook fails before local.json contains a PID.
  const starting = path.join(home, "starting");
  const stopping = path.join(home, "stopping");
  fs.mkdirSync(starting);
  const preload = path.join(home, "owner.mjs");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import path from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    if (process.argv[1]?.endsWith("memro-local.mjs")) {
      const gate = path.join(process.env.MEMRO_HOME, "starting");
      try { fs.mkdirSync(path.join(gate, String(process.pid))); }
      catch (err) {
        if (err.code === "ENOENT") process.exit(0); // Cleanup already closed the gate.
        throw err;
      }
      if (process.send) { // Only the delayed-start regression has IPC.
        process.send("owned");
        while (fs.existsSync(gate)) await delay(10);
      }
    }
  `);
  async function close() {
    // Atomic with respect to mkdir above. Later launches cannot enter.
    fs.renameSync(starting, stopping);
    const pids = fs.readdirSync(stopping).map(Number);
    const deadline = Date.now() + 10000;
    let registered;
    while (pids.some(alive)) {
      let pid;
      try { pid = JSON.parse(fs.readFileSync(settings, "utf8")).pid; }
      catch (err) {
        if (!(err instanceof SyntaxError) && !["ENOENT", "EBUSY", "EPERM"].includes(err.code)) throw err;
      }
      if (pids.includes(pid)) {
        registered = pid;
        fs.rmSync(settings, { force: true });
      }
      assert.ok(Date.now() < deadline, "coordinator did not exit during cleanup");
      await delay(50);
    }
    await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10 });
    return registered;
  }
  installHookFiles(hooks);
  fs.writeFileSync(path.join(dir, "credentials.json"), JSON.stringify({ mode: "local" }));
  fs.writeFileSync(settings, JSON.stringify({ enabled: true }));
  const env = {
    ...process.env, MEMRO_HOME: home, MEMRO_API_KEY: "", MEMRO_LOCAL_PORT: "0",
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    MEMRO_DISABLE_CONFLICT_SCAN: "1", TEST_NODE: process.execPath, TEST_HOOK: path.join(hooks, "memro-hook.mjs"),
  };
  return { home, hooks, settings, env, close };
}

test("cleanup waits for a coordinator that registers after teardown starts", {
  skip: !sqliteAvailable(),
}, async () => {
  const { home, hooks, settings, env, close } = coldStart();
  const child = spawn(process.execPath, [path.join(hooks, "memro-local.mjs")], {
    env, stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  try {
    const [message] = await once(child, "message", { signal: AbortSignal.timeout(10000) });
    assert.equal(message, "owned");
    assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).pid, undefined);
    const registered = await close();
    assert.ok(!alive(child.pid), "cleanup returned with the daemon still alive");
    assert.equal(registered, child.pid);
    assert.ok(!fs.existsSync(home));
  } finally {
    await stopCoordinator(child);
    await fs.promises.rm(home, { recursive: true, force: true });
  }
});

// Report only milestones. The hook log and local settings can contain
// session details, paths and credentials. Either file may still be mid-write.
function coldStartProgress(child, hooks, settings) {
  let registered = false, events = [];
  try { registered = Number.isInteger(JSON.parse(fs.readFileSync(settings, "utf8")).pid); } catch {}
  try {
    for (const line of fs.readFileSync(path.join(hooks, "log.jsonl"), "utf8").split("\n")) {
      if (line.trim()) events.push(JSON.parse(line));
    }
  } catch {}
  return {
    registered,
    launchFailed: events.some(e => e?.outcome === "coordinator-launch-failed"),
    readinessTimeout: events.some(e => e?.outcome === "coordinator-readiness-timeout"),
    hookDone: events.some(e => e?.event === "SessionStart" && e.outcome === "hook-done"),
    shellExited: child.exitCode !== null || child.signalCode !== null,
    stdoutEnded: child.stdout.readableEnded,
    stderrEnded: child.stderr.readableEnded,
  };
}

test("cold start diagnostics separate hook completion from pipe closure without printing private data", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro milestones "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settings = path.join(dir, "local.json");
  const child = { exitCode: 0, signalCode: null, stdout: { readableEnded: false }, stderr: { readableEnded: true } };
  assert.equal(coldStartProgress(child, dir, settings).registered, false);
  fs.writeFileSync(settings, JSON.stringify({ pid: 42, token: "private" }));
  fs.writeFileSync(path.join(dir, "log.jsonl"), JSON.stringify({
    event: "SessionStart", outcome: "hook-done", session: "private",
  }) + "\n{");
  assert.deepEqual(coldStartProgress(child, dir, settings), {
    registered: true, launchFailed: false, readinessTimeout: false, hookDone: true,
    shellExited: true, stdoutEnded: false, stderrEnded: true,
  });
});

test("a Windows cold start closes the Codex hook pipes while the coordinator stays available", {
  skip: process.platform !== "win32" || !sqliteAvailable(),
}, async (t) => {
  const { home, hooks, settings, env, close } = coldStart();
  let expected;
  t.after(async () => {
    const registered = await close();
    if (expected) assert.equal(registered, expected);
  });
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
  } catch (err) {
    t.diagnostic("Cold start progress " + JSON.stringify(coldStartProgress(child, hooks, settings)));
    throw err;
  } finally {
    if (child.exitCode === null) child.kill();
  }
  const events = fs.readFileSync(path.join(hooks, "log.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(events.some(e => e.event === "SessionStart" && e.outcome === "hook-done"), JSON.stringify(events));
  const { port, pid } = JSON.parse(fs.readFileSync(settings, "utf8"));
  expected = pid;
  const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000), redirect: "error" });
  assert.equal(res.ok, true);
  assert.equal((await res.json()).pid, pid);
});
