// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Compile only. Never run the instrumented program or open a socket.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../coordinator/", import.meta.url));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memro-effects-"));
const probe = `
priv fn network_probe() needs { std.sys.Net } {
    let fd = http.listen(0u16) ?? return
    std.sys.Net.close(move fd) ?? ()
}
`;
function check() {
  const result = spawnSync("blood", ["--frozen", "check"], {
    cwd: scratch, encoding: "utf8", timeout: 120_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return { status: result.status, log: result.stdout + result.stderr };
}

try {
  for (const name of fs.readdirSync(source)) {
    if (name.endsWith(".blood") || name === "package.lock") {
      fs.copyFileSync(path.join(source, name), path.join(scratch, name));
    }
  }
  // Positive control prevents an unrelated compiler error from passing the test.
  fs.appendFileSync(path.join(scratch, "tests.blood"), probe);
  const control = check();
  assert.equal(control.status, 0, control.log);
  const failures = [];
  for (const [file, marker] of [
    ["main.blood", 'let root = std.sys.Env.var("MEMRO_HOME")'],
    ["main.blood", "let id = req.route_id"],
    ["client.blood", "let session = \"mcp-window:"],
    ["client.blood", "let row = std.json.decode_bytes"],
  ]) {
    const target = path.join(scratch, file);
    const original = fs.readFileSync(target, "utf8");
    assert.equal(original.split(marker).length, 2, "expected one insertion point for " + marker);
    fs.writeFileSync(target, original.replace(marker, "network_probe()\n    " + marker));
    const result = check();
    fs.writeFileSync(target, original);
    if (result.status === 0) failures.push(file + " at " + marker);
    else {
      assert.match(result.log, /service_wiring:.*std\.sys\.Net/, result.log);
      assert.match(result.log, /network_probe\(\)/, result.log);
    }
  }
  assert.deepEqual(failures, [], "unexpected raw network authority");
  console.log("Offline startup, request handler, MCP and hook reject raw network effects.");
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
