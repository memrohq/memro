// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { shellFiles } from "../src/hook.js";
import { shellCommand } from "../src/conflicts.js";

test("PowerShell here-strings and escaped node -e source never create leases", () => {
  const source = "const s = `value`;\n  input.map(x => x).replace('>', '');\n  rm bogus.js";
  for (const quote of ["'", '"']) {
    const script = "node -e @" + quote + "\r\n" + source + "\r\n" + quote + "@ > 'C:\\Work Dir\\real.log'";
    assert.deepEqual(shellFiles(script), ["C:\\Work Dir\\real.log"]);
  }
  assert.deepEqual(shellFiles('node -e "s.replace(`"x`", () => ).replace(y)" > real.log'), ["real.log"]);
});

test("quoted script fragments do not hide real redirects in shell adapters", () => {
  for (const tool_name of ["Bash", "PowerShell", "pwsh", "exec_command", "shell", "run_shell_command"]) {
    const command = "node -e 'a.map(x => x).replace(/>/g, b)' > '/Users/dev/real output' && touch ok.txt";
    assert.deepEqual(shellFiles(shellCommand({ tool_name, tool_input: { command } })),
      ["/Users/dev/real output", "ok.txt"]);
  }
  assert.deepEqual(shellFiles("node -e s.map(x=>x).replace(y)"), []);
  assert.deepEqual(shellFiles("node -e 'a.map(x => x)' > c:/repo/real.txt"), ["c:/repo/real.txt"]);
});
