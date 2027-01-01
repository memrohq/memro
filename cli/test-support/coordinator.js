// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { channel } from "node:diagnostics_channel";
import { fileURLToPath } from "node:url";

// Observe the actual ChildProcess at construction, before the CLI can
// detach it or the coordinator can publish (or replace) local.json.
// Each node:test file runs in its own process. A CLI subprocess needs its
// own observer too, since the parent cannot wait on a grandchild.
export function watchCoordinators(home) {
  const scripts = new Set([
    fileURLToPath(new URL("../src/local.js", import.meta.url)),
    path.join(home, ".memro", "hooks", "memro-local.mjs"),
  ]);
  const children = new Set();
  const launches = channel("child_process");
  const observe = ({ process: child }) => {
    if (process.env.MEMRO_HOME !== home) return;
    // spawnargs is initialized after this notification.
    children.add(child);
    child.once("close", () => children.delete(child));
  };
  launches.subscribe(observe);
  return async () => {
    launches.unsubscribe(observe);
    await Promise.all([...children].filter(child =>
      child.spawnfile === process.execPath && scripts.has(child.spawnargs?.[1])
    ).map(stopCoordinator));
  };
}

// The hook prefers MEMRO_HOME to HOME. Never inherit a developer's setting.
export function coordinatorHome(t, prefix) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.env.HOME = process.env.USERPROFILE = process.env.MEMRO_HOME = home;
  for (const name of ["MEMRO_API_KEY", "MEMRO_API_URL", "MEMRO_LOCAL_PORT"]) delete process.env[name];
  const drain = watchCoordinators(home);
  t.after(async () => {
    await drain();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  });
  return home;
}

// Register at spawn time, before any assertion. Only signal a ChildProcess
// owned by this test, never a PID read from disk.
export function trackCoordinator(t, child) {
  t.after(() => stopCoordinator(child));
  return child;
}

export async function stopCoordinator(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  child.ref();
  const exited = once(child, "exit");
  const force = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    child.kill();
    await exited;
  } finally {
    clearTimeout(force);
  }
}

// Installing local.json can briefly leave it absent or incomplete on Windows.
// Check the actual child and its loopback listener before handing it off.
export async function waitForCoordinator(child, file) {
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    if (child.exitCode !== null || child.signalCode) {
      throw Error("Coordinator exited before registration " + (child.signalCode || child.exitCode));
    }
    let local;
    try { local = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) {
      if (!(error instanceof SyntaxError) && !["ENOENT", "EBUSY", "EPERM"].includes(error.code)) throw error;
    }
    if (child.pid && local?.pid === child.pid && local.token && Number.isInteger(local.port)
        && local.port > 0 && local.port <= 65535 && local.port !== 47817) {
      const res = await fetch("http://127.0.0.1:" + local.port + "/health", {
        redirect: "error", signal: AbortSignal.timeout(1000),
      }).catch(() => null);
      if (res) {
        await res.body?.cancel();
        if (res.ok) return local;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error("Coordinator never became ready for pid " + child.pid);
}
