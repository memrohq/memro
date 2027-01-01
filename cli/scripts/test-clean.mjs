// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "../src/child.js";

// Only inspect this run's fixtures, including any left by a crashed worker.
const cwd = fileURLToPath(new URL("../", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-suite-"));
function run(files, concurrency) {
  const result = spawnSync(process.execPath,
    ["--test", "--test-timeout=90000", "--test-concurrency=" + concurrency, ...files], {
      cwd, stdio: "inherit", env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root },
    });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}
try {
  const selected = process.argv.slice(2);
  if (selected.length) run(selected, 8);
  else {
    // Exercise real deadlines outside the parallel Git workload, including
    // the Windows cold launch through two PowerShell processes.
    const isolated = ["test/agent-events.test.js", "test/hook-budget.test.js", "test/windows-hook-start.test.js"];
    const others = fs.readdirSync(path.join(cwd, "test"), { recursive: true })
      .filter(file => /\.[cm]?js$/.test(file)).map(file => "test/" + file.replaceAll("\\", "/"))
      .filter(file => !isolated.includes(file));
    run(isolated, 1);
    run(others, 8);
  }
  const leaked = fs.readdirSync(root).filter(name => /^memro[- ]/i.test(name));
  if (leaked.length) {
    console.error("Test fixtures left in TMPDIR", leaked);
    process.exitCode = 1;
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
}
