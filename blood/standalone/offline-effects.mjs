// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Compile only. Never run the instrumented program or open a socket.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../coordinator/", import.meta.url));
// The compiler restricts application code. Review the small exception separately:
// the raw socket providers, fixed Git history command, self-only tour launcher, entry point and pinned HTTP and terminal packages.
const reviewed = {
  "loopback.blood": "105bf0d6867569989d0bfd721592a5b3463e47f27e5b6c59a99b5629246bb2fc",
  "tour_host.blood": "e2684cc43970762d202aaaacd1813250a51b95a5297890d6da3badcbb53390cc",
  "package.blood": "e9828a87028e17e000ece4d8263f35e11708a8892c4c86c518eb3ca72d852b4d",
  "package.lock": "b843720473f57df3a2346e260a7a0720fa5c93b1f9e0a230a24f36048bb2c57b",
};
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
  for (const [name, expected] of Object.entries(reviewed)) {
    const contents = fs.readFileSync(path.join(source, name), "utf8").replaceAll("\r\n", "\n");
    assert.equal(createHash("sha256").update(contents).digest("hex"), expected,
      name + " changed. Review loopback binding, literal host, redirects, Git arguments and grants before updating the digest.");
  }
  for (const name of fs.readdirSync(source, { recursive: true })) {
    if (name.endsWith(".blood") || name === "package.lock") {
      const file = path.join(source, name);
      if (name !== "loopback.blood" && name !== "tour_host.blood" && name.endsWith(".blood")) {
        assert.doesNotMatch(fs.readFileSync(file, "utf8"), /\bstd\s*\.\s*sys\s*\.\s*(Net|Host|Unix|Process)\b/,
          name + " must use the typed local services");
      }
      fs.mkdirSync(path.dirname(path.join(scratch, name)), { recursive: true });
      fs.copyFileSync(file, path.join(scratch, name));
    }
  }
  // Positive control prevents an unrelated compiler error from passing the test.
  fs.appendFileSync(path.join(scratch, "tests.blood"), probe);
  const control = check();
  assert.equal(control.status, 0, control.log);
  const failures = [];
  for (const [file, marker] of [
    ["main.blood", "let args = std.os.args()"],
    ["main.blood", 'let root = std.sys.Env.var("MEMRO_HOME")'],
    ["main.blood", "let id = req.route_id"],
    ["dashboard.blood", "let tick = std.sys.Clock.now()"],
    ["terminal-board.blood", "let host = terminal.Host.open_options("],
    ["tour.blood", "let file = std.path.join(workspace,"],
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
  console.log("Dispatch, offline startup, request handler, dashboard, terminal board, tour, MCP and hook reject raw network effects.");
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
