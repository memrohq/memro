import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { landTestCommand } from "../src/landtest.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro-landtest-detect-"));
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
