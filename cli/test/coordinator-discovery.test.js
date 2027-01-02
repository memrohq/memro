// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "../src/child.js";
import { acquireWriter } from "../src/light-store.js";
import { discoverCoordinator } from "../src/coordinator-discovery.js";

const bin = fileURLToPath(new URL("../bin/memro.js", import.meta.url));

function fixture(t, mode) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro discovery "));
  let release;
  t.after(() => {
    release?.();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const root = path.join(home, ".memro");
  const env = { PATH: path.dirname(process.execPath), HOME: home, USERPROFILE: home, MEMRO_HOME: home,
    CODEX_HOME: path.join(home, ".codex"), MEMRO_LOCAL_PORT: "0", SystemRoot: process.env.SystemRoot };
  const preload = path.join(home, "sandbox.cjs");
  // Simulate the sandbox in each client without using real PIDs or sockets.
  fs.writeFileSync(preload, `
    const mode = ${JSON.stringify(mode)};
    process.kill = (pid, signal) => {
      if (pid !== 12345 || signal !== 0) process.exit(90);
      if (mode === "denied") throw Object.assign(Error(), { code: "EPERM" });
      if (mode === "dead") throw Object.assign(Error(), { code: "ESRCH" });
      return true;
    };
    // A sandbox that won't launch a daemon. The CLI and MCP entry
    // points themselves are started by the real Node executable.
    if (process.argv[2] !== "connect") process.execPath = require("node:path").join(__dirname, "no-node");
    global.fetch = async (url, { signal, headers }) => {
      if (!url.startsWith("http://127.0.0.1:49001/health") || headers?.Authorization) process.exit(91);
      if (mode === "timeout") await new Promise((_, reject) => {
        const timer = setTimeout(() => process.exit(92), 3000);
        signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); });
      });
      throw Object.assign(Error("refused"), { code: "ECONNREFUSED" });
    };
  `);
  function run(args, input = "") {
    const r = spawnSync(process.execPath, ["--require", preload, ...args],
      { env, cwd: home, encoding: "utf8", timeout: 6500, input });
    assert.ifError(r.error);
    return r;
  }
  const setup = run([bin, "connect", "--offline", "--client", "codex"]);
  assert.equal(setup.status, 0, setup.stderr);
  const file = path.join(root, "local.json");
  if (mode === "missing") fs.unlinkSync(file);
  else fs.writeFileSync(file, JSON.stringify({ enabled: true, pid: 12345, port: 49001, token: "fixture-only" }));
  if (!["dead", "missing"].includes(mode)) release = acquireWriter(root);
  return { run, mcp: path.join(root, "hooks", "memro-mcp.mjs") };
}

for (const mode of ["missing", "dead", "refused", "denied", "timeout"]) {
  test("offline discovery: " + mode + " reaches MCP, agents, agent list and doctor", t => {
    const { run, mcp } = fixture(t, mode);
    const stopped = mode === "dead" || mode === "missing";
    const call = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "recall", arguments: { query: "hello" } } });
    const response = run([mcp], call + "\n");
    assert.equal(response.status, 0, response.stderr);
    const { result } = JSON.parse(response.stdout);
    assert.equal(result.isError, true);
    const message = result.content[0].text;
    assert.match(message, stopped ? /not running.*memro local on/i : /running.*unreachable.*127\.0\.0\.1:49001/i);
    for (const args of [["agents"], ["agent", "list"], ["doctor"]]) {
      const r = run([bin, ...args]);
      const text = r.stdout + r.stderr;
      if (args[0] !== "doctor") assert.equal(r.status, 1, text);
      assert.ok(text.includes(message), text);
      assert.doesNotMatch(text, /fixture-only|API returned 503|launch denied/);
    }
  });
}

test("a cold coordinator can take six seconds to register", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro slow launch "));
  const root = path.join(home, ".memro");
  fs.mkdirSync(root);
  const file = path.join(root, "local.json");
  const script = path.join(home, "delayed.cjs");
  const before = process.env.MEMRO_HOME;
  process.env.MEMRO_HOME = home;
  t.after(() => {
    if (before === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = before;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  fs.writeFileSync(script, `
    setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(file)},
      JSON.stringify({ pid: process.pid, port: 49002, token: "fixture" })), 6000);
  `);
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(url, "http://127.0.0.1:49002/health");
    return Response.json({ ok: true });
  });
  const result = await discoverCoordinator(() => script, { verify: false });
  assert.equal(result.port, 49002);
});
