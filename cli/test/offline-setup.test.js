// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "../src/child.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/memro.js", import.meta.url));

for (const args of [["connect", "--offline"], ["offline"]]) {
  test(args.join(" ") + " sets up Codex without a first-run update request", t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "offline setup "));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const guard = path.join(home, "offline.cjs");
    fs.writeFileSync(guard, `
      Object.defineProperty(process.stderr, "isTTY", { value: true });
      global.fetch = async () => {
        require("node:fs").writeFileSync("attempted", "fetch");
        throw new Error("offline");
      };
    `);
    const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, MEMRO_HOME: home,
      CODEX_HOME: path.join(home, ".codex"), SystemRoot: process.env.SystemRoot };
    const output = execFileSync(process.execPath, ["--require", guard, bin, ...args, "--client", "codex"],
      { env, cwd: home, encoding: "utf8", timeout: 30000 });
    assert.equal(fs.existsSync(path.join(home, "attempted")), false);
    assert.match(fs.readFileSync(path.join(env.CODEX_HOME, "config.toml"), "utf8"), /memro-mcp.mjs/);
    assert.doesNotMatch(output, /api\.memro\.co/);
  });
}

test("offline cannot start remote setup", async () => {
  const { parseArgs } = await import("../src/cli.js");
  assert.throws(() => parseArgs(["offline", "--ssh", "example"]), /cannot use --ssh/);
});

function offlineHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "offline setup "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));
  // Codex is installed but has never run, so it has no ~/.codex yet (#568).
  const tools = path.join(home, "bin");
  fs.mkdirSync(tools);
  fs.writeFileSync(path.join(tools, "codex"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(path.join(tools, "codex.cmd"), "@echo off\r\n");
  const env = { PATH: tools + path.delimiter + path.dirname(process.execPath), HOME: home, USERPROFILE: home, MEMRO_HOME: home,
    CODEX_HOME: path.join(home, ".codex"), SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT };
  const run = (...args) => execFileSync(process.execPath, [bin, ...args],
    { env, cwd: home, encoding: "utf8", timeout: 30000 });
  return { env, run };
}

test("connect --offline finds a Codex that has never run and says to approve its hooks", (t) => {
  const { env, run } = offlineHome(t);
  const output = run("connect", "--offline", "--yes");
  assert.match(output, /Codex/);
  assert.match(fs.readFileSync(path.join(env.CODEX_HOME, "config.toml"), "utf8"), /memro-mcp.mjs/);
  assert.match(output, /run \/hooks once/);
});

test("connect --offline --no-memory sets up coordination only", (t) => {
  const { env, run } = offlineHome(t);
  const output = run("connect", "--offline", "--client", "codex", "--no-memory");
  assert.match(output, /Local coordination/);
  assert.ok(fs.existsSync(path.join(env.CODEX_HOME, "hooks.json")));
  const config = path.join(env.CODEX_HOME, "config.toml");
  assert.ok(!fs.existsSync(config) || !/memro-mcp/.test(fs.readFileSync(config, "utf8")), "no memory tools");
});
