// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

function* scripts(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.isSymbolicLink()) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* scripts(file);
    else if (/\.[cm]?[jt]s$/.test(entry.name)) yield file;
  }
}

test("all CLI and test process launches use the hidden child module", () => {
  for (const file of scripts(root)) {
    const name = path.relative(root, file).split(path.sep).join("/");
    if (name === "src/child.js") continue;
    let source = fs.readFileSync(file, "utf8");
    // These standalone scripts run outside the package and cannot import it.
    if (name === "src/opencode-plugin.js" || name === "test/land.test.js") {
      const calls = name === "src/opencode-plugin.js"
        ? source.match(/\bspawn\s*\([^\n]+/g)
        : source.split('require("child_process");').at(-1).split("\n}")[0].match(/\bexecFileSync\s*\([^\n]+/g);
      assert.equal(calls?.length, 1, name);
      assert.match(calls[0], /windowsHide:\s*true\s*}\s*\)/, name);
      source = source.replace(name === "src/opencode-plugin.js"
        ? 'import { spawn } from "node:child_process";' : 'require("child_process");', "");
    }
    if (name === "test/child.test.js") continue; // import literals in this lint
    assert.doesNotMatch(source, /["'](?:node:)?child_process["']/, name + " must use src/child.js");
  }
});

test("all four wrappers preserve arguments and force windowsHide, including callback and shell overloads", async (t) => {
  const builtin = (await import("node:child_process")).default;
  for (const name of ["execFile", "execFileSync", "spawn", "spawnSync"]) {
    t.mock.method(builtin, name, (...args) => args);
  }
  const api = await import("../src/child.js?options");
  const callback = () => {};
  for (const name of ["execFile", "execFileSync", "spawn", "spawnSync"]) {
    const opts = { cwd: "C:\\Work Dir", windowsHide: false };
    const args = api[name]("git", ["status"], opts);
    assert.deepEqual(args.slice(0, 3), ["git", ["status"], { cwd: opts.cwd, windowsHide: true }]);
    assert.equal(opts.windowsHide, false);
    assert.equal(api[name]("git", ["status"])[2].windowsHide, true);
  }
  assert.deepEqual(api.execFile("open", ["url"], callback), ["open", ["url"], { windowsHide: true }, callback]);
  assert.deepEqual(api.spawnSync("npm test", { shell: true }), ["npm test", [], { shell: true, windowsHide: true }]);
});
