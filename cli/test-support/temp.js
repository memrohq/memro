// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

// node:test binds after() to the current test, or the file for shared roots.
// Capture the directory itself, never an environment variable another test can change.
export function tempDir(prefix, { workerLifetime = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const remove = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  // A mock HOME shared by all hooks in an isolated test worker must
  // outlive late status writes. The parent still checks for leaked roots.
  if (workerLifetime) process.once("exit", remove);
  else after(remove);
  return dir;
}
