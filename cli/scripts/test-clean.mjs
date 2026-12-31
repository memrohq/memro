// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "../src/child.js";

// Give this run a private temp root. Never scan or delete a developer's other
// fixtures. A crashed/timed-out test worker cannot run its own after hooks.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-suite-"));
try {
  const result = spawnSync(process.execPath,
    ["--test", "--test-timeout=90000", "--test-concurrency=8", ...process.argv.slice(2)], {
      cwd: new URL("../", import.meta.url), stdio: "inherit",
      env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root },
    });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
  const leaked = fs.readdirSync(root).filter(name => /^memro[- ]/i.test(name));
  if (leaked.length) {
    console.error("Test fixtures left in TMPDIR", leaked);
    process.exitCode = 1;
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
}
