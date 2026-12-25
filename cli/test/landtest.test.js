// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkLocations, landCheckContext } from "../src/landdone.js";
import { landChecks, landTestCommand, runLandChecks } from "../src/landtest.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro-landtest-detect-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let next = 0;

function project(files = {}) {
  const dir = path.join(root, String(next++));
  fs.mkdirSync(dir);
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  return dir;
}

test("detects npm test from a package.json test script", () => {
  const dir = project({ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) });
  assert.deepEqual(landTestCommand(dir), { command: "npm test", source: "package.json" });
});

test("uses package.json before other detected project files", () => {
  const dir = project({
    "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
    "go.mod": "module example.test/app\n",
    "pyproject.toml": "[tool.pytest.ini_options]\n",
  });
  assert.deepEqual(landTestCommand(dir), { command: "npm test", source: "package.json" });
});

test("ignores npm's default no-test script and detects Go", () => {
  const dir = project({
    "package.json": JSON.stringify({ scripts: { test: "echo \\\"Error: no test specified\\\" && exit 1" } }),
    "go.mod": "module example.test/app\n",
  });
  assert.deepEqual(landTestCommand(dir), { command: "go test ./...", source: "go.mod" });
});

test("does not treat package.json without a test script as a test setup", () => {
  const dir = project({ "package.json": JSON.stringify({ scripts: { build: "vite build" } }) });
  assert.equal(landTestCommand(dir), null);
});

test("detects pytest from pyproject.toml", () => {
  const dir = project({ "pyproject.toml": "[tool.pytest.ini_options]\n" });
  assert.deepEqual(landTestCommand(dir), { command: "python -m pytest", source: "pyproject.toml" });
});

test("detects pytest from pytest.ini", () => {
  const dir = project({ "pytest.ini": "[pytest]\n" });
  assert.deepEqual(landTestCommand(dir), { command: "python -m pytest", source: "pytest.ini" });
});

test("returns no command when there is no recognized test setup", () => {
  assert.equal(landTestCommand(project()), null);
});

test("explicit --test takes precedence over repo config and detection", () => {
  const dir = project({
    ".memro/land-test": "configured command\n",
    "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
  });
  assert.deepEqual(landTestCommand(dir, "custom command"), { command: "custom command", source: "--test" });
});

test(".memro/land-test takes precedence over project detection", () => {
  const dir = project({
    ".memro/land-test": "configured command\nsecond line is ignored\n",
    "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
  });
  assert.deepEqual(landTestCommand(dir), { command: "configured command", source: ".memro/land-test" });
});

test("detects all root project checks independently of the test command", () => {
  const dir = project({ "tsconfig.json": "{}", "go.mod": "", "pyproject.toml": "[tool.mypy]\n" });
  assert.deepEqual(landChecks(dir).map((c) => c.command), ["tsc --noEmit", "go build ./...", "go vet ./...", "mypy ."]);
  assert.deepEqual(landChecks(project({ "package.json": "{}", "pyproject.toml": "[project]\n" })), []);
  assert.deepEqual(landChecks(project({ "tsconfig.json": "{}" })), [{ command: "tsc --noEmit", source: "tsconfig.json" }]);
});

test("only configured Python checkers run, with pyright taking priority", () => {
  for (const [source, contents, command] of [
    ["pyrightconfig.json", "{}", "pyright"], ["pyproject.toml", "[tool.pyright]\n", "pyright"],
    ["mypy.ini", "[mypy]\n", "mypy ."], [".mypy.ini", "[mypy]\n", "mypy ."],
    ["setup.cfg", "[mypy]\n", "mypy ."], ["pyproject.toml", "[tool.mypy]\n", "mypy ."],
  ]) assert.deepEqual(landChecks(project({ [source]: contents })), [{ command, source }]);
  assert.deepEqual(landChecks(project({ "mypy.ini": "", "pyrightconfig.json": "{}" })).map((c) => c.command), ["pyright"]);
});

test("configured checks replace detection without changing first-line or explicit tests", () => {
  const dir = project({ ".memro/land-test": "custom test\r\nignored\r\ncheck: node first.js\r\ncheck: node second.js\r\n", "go.mod": "" });
  assert.equal(landTestCommand(dir).command, "custom test");
  assert.equal(landTestCommand(dir, "alternative").command, "alternative");
  assert.deepEqual(landChecks(dir).map((c) => c.command), ["node first.js", "node second.js"]);
  const blank = project({ ".memro/land-test": "\ncheck: node check.js\n", "go.mod": "" });
  assert.equal(landTestCommand(blank).command, "go test ./...");
  assert.equal(landChecks(blank)[0].command, "node check.js");
});

test("uses an installed TypeScript compiler and runs it in the candidate checkout", () => {
  const main = project({ "tsconfig.json": "{}", "node_modules/typescript/bin/tsc":
    'if (process.argv[2] !== "--noEmit" || !require("fs").existsSync("candidate")) process.exit(2);' });
  const top = project({ candidate: "" });
  assert.equal(runLandChecks(main, top), null);
});

test("missing automatic tools emit one notice per binary and later checks run", (t) => {
  const dir = project({ "go.mod": "", "mypy.ini": "" });
  const log = t.mock.method(console, "log", () => {});
  const calls = [];
  assert.equal(runLandChecks(dir, dir, (bin) => {
    calls.push(bin);
    return bin === "go" ? { error: { code: "ENOENT" } } : { status: 0 };
  }), null);
  assert.deepEqual(calls, ["go", "mypy"]);
  assert.equal(log.mock.calls.filter(({ arguments: [line] }) => /skipping go.*Install go.*check:/.test(line)).length, 1);
});

test("a missing tsc on an empty PATH skips the automatic check", (t) => {
  const dir = project({ "tsconfig.json": "{}" });
  const log = t.mock.method(console, "log", () => {});
  const saved = process.env.PATH;
  t.after(() => { process.env.PATH = saved; });
  process.env.PATH = dir;
  assert.equal(runLandChecks(dir, dir), null);
  assert.match(log.mock.calls.at(-1).arguments[0], /skipping tsc.*Install tsc.*check:/);
});

test("explicit checks fail closed for missing commands and ENOENT", () => {
  const dir = project({ ".memro/land-test": "\ncheck: memro-unavailable-checker-312\n" });
  assert.equal(runLandChecks(dir, dir).command, "memro-unavailable-checker-312");
  assert.equal(runLandChecks(dir, dir, () => ({ error: { code: "ENOENT" } })).reason, "ENOENT");
});

test("each checker has a hard cap and an installed tool failure or timeout stops the sequence", (t) => {
  const dir = project({ "go.mod": "" });
  const previous = process.env.MEMRO_LAND_CHECK_SECONDS;
  t.after(() => {
    if (previous === undefined) delete process.env.MEMRO_LAND_CHECK_SECONDS;
    else process.env.MEMRO_LAND_CHECK_SECONDS = previous;
  });
  process.env.MEMRO_LAND_CHECK_SECONDS = "9999";
  const calls = [];
  const failure = runLandChecks(dir, dir, (file, args, opts) => {
    calls.push([file, args, opts.timeout]);
    return { status: 1 };
  });
  assert.deepEqual(calls, [["go", ["build", "./..."], 120000]]);
  assert.equal(failure.reason, "exit 1");
  process.env.MEMRO_LAND_CHECK_SECONDS = "0.1";
  const slow = project({ "tsconfig.json": "{}", "node_modules/typescript/bin/tsc": "setTimeout(() => {}, 30000)" });
  assert.match(runLandChecks(slow, slow).reason, /timed out/);
});

test("diagnostics resolve POSIX and Windows locations without printing the source", () => {
  const dir = project({ "src code/client.ts": 'service.greet("private");\n', "main.py": "post()\n" });
  const ts = path.join(dir, "src code", "client.ts");
  const windows = process.platform === "win32" ? ts[0].toLowerCase() + ts.slice(1) : "src code\\client.ts";
  for (const file of [windows, ts.replace(/\\/g, "/")]) {
    assert.deepEqual(checkLocations(dir, file + "(1,12): error TS2554: Expected 2 arguments."), [
      { file: "src code/client.ts", number: 1, symbols: ["greet"] },
    ]);
  }
  assert.deepEqual(checkLocations(dir, 'main.py:1: error: Too few arguments for "post"\nmain.py:1:3 - error: Missing argument'), [
    { file: "main.py", number: 1, symbols: ["post"] }, { file: "main.py", number: 1, symbols: ["post"] },
  ]);
  assert.deepEqual(checkLocations(dir, "../outside.ts(1,2): error"), []);
  assert.match(landCheckContext({ top: dir, target: "main", output: "", handoff: "bot landed api-update: done" }),
    /api-update \(involvement unverified\)/);
});
