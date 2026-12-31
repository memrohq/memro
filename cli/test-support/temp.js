// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

// node:test binds after() to the current test, or the file for shared roots.
// Capture the directory itself, never an environment variable another test can change.
export function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  return dir;
}
