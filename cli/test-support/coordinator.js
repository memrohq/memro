// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";

// The hook prefers MEMRO_HOME to HOME. Never inherit a developer's setting.
// Removing the home also stops any fallback coordinator spawned by a CLI child.
export function coordinatorHome(t, prefix) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.env.HOME = process.env.USERPROFILE = process.env.MEMRO_HOME = home;
  for (const name of ["MEMRO_API_KEY", "MEMRO_API_URL", "MEMRO_LOCAL_PORT"]) delete process.env[name];
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 }));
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
