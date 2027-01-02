// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { watchCoordinators } from "../test-support/coordinator.js";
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
    // Bound discovery itself independently of Node startup and the
    // rest of doctor, which may be slow on shared Windows runners.
    let probes = 0;
    global.fetch = async (url, { signal, headers }) => {
      if (++probes > (mode === "timeout" || mode === "dead" || mode === "reused" ? 2 : 1)) process.exit(93);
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
      { env, cwd: home, encoding: "utf8", timeout: 15000, input });
    assert.ifError(r.error);
    return r;
  }
  const setup = run([bin, "connect", "--offline", "--client", "codex"]);
  assert.equal(setup.status, 0, setup.stderr);
  const file = path.join(root, "local.json");
  if (mode === "missing") fs.unlinkSync(file);
  else fs.writeFileSync(file, JSON.stringify({ enabled: true, pid: 12345, port: 49001, token: "fixture-only" }));
  if (!["dead", "missing", "reused"].includes(mode)) release = acquireWriter(root);
  return { run, mcp: path.join(root, "hooks", "memro-mcp.mjs") };
}

for (const mode of ["missing", "dead", "reused", "refused", "denied", "timeout"]) {
  test("offline discovery: " + mode + " reaches MCP, agents, agent list and doctor", t => {
    const { run, mcp } = fixture(t, mode);
    const stopped = ["missing", "dead", "reused"].includes(mode);
    const call = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "recall", arguments: { query: "hello" } } });
    const response = run([mcp], call + "\n");
    assert.equal(response.status, 0, response.stderr);
    const { result } = JSON.parse(response.stdout);
    assert.equal(result.isError, true);
    const message = result.content[0].text;
    assert.match(message, stopped ? /not running.*(?:memro|npx memro-cli) doctor/i : /running.*unreachable.*127\.0\.0\.1:49001/i);
    for (const args of [["agents"], ["agent", "list"], ["doctor"]]) {
      const r = run([bin, ...args]);
      const text = r.stdout + r.stderr;
      if (args[0] !== "doctor") assert.equal(r.status, 1, text);
      assert.ok(text.includes(message), text);
      assert.doesNotMatch(text, /fixture-only|API returned 503|launch denied/);
    }
  });
}

function temporaryProfile(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro slow launch "));
  const root = path.join(home, ".memro");
  fs.mkdirSync(root);
  const file = path.join(root, "local.json");
  const before = process.env.MEMRO_HOME;
  process.env.MEMRO_HOME = home;
  t.after(() => {
    if (before === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = before;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  return { home, file };
}

test("a cold coordinator can take six seconds to register", async t => {
  const { home, file } = temporaryProfile(t);
  const script = path.join(home, "delayed.cjs");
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

test("a busy listener gets a second health probe before a sandbox diagnosis", async t => {
  const { file } = temporaryProfile(t);
  const release = acquireWriter(path.dirname(file));
  try {
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port: 49001, token: "fixture" }));
    let probes = 0;
    t.mock.method(globalThis, "fetch", async (url, { signal }) => {
      probes++;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 1100);
        signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); });
      });
      return Response.json({ ok: true });
    });
    const target = await discoverCoordinator(() => assert.fail("unexpected restart"), { verify: false });
    assert.equal(target.port, 49001);
    assert.equal(probes, 2);
  } finally { release(); }
});

test("a stale listener cannot block an explicit port override or receive the token", async t => {
  const { home, file } = temporaryProfile(t);
  const previous = process.env.MEMRO_LOCAL_PORT;
  process.env.MEMRO_LOCAL_PORT = "49002";
  t.after(() => {
    if (previous === undefined) delete process.env.MEMRO_LOCAL_PORT;
    else process.env.MEMRO_LOCAL_PORT = previous;
  });
  fs.writeFileSync(file, JSON.stringify({ port: 49001, token: "fixture" }));
  const script = path.join(home, "replace.cjs");
  fs.writeFileSync(script, `
    setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(file)},
      JSON.stringify({ pid: process.pid, port: Number(process.env.MEMRO_LOCAL_PORT), token: "fixture" })), 300);
  `);
  const probes = [];
  t.mock.method(globalThis, "fetch", async (address, options) => {
    const url = new URL(address);
    probes.push([url.port, options.headers]);
    const proof = createHmac("sha256", "fixture").update(url.searchParams.get("nonce")).digest("hex");
    return Response.json({ proof: url.port === "49002" ? proof : "wrong" });
  });
  const target = await discoverCoordinator(() => script);
  assert.equal(target.port, 49002);
  assert.equal(probes[0][0], "49001");
  assert.ok(probes.every(([, headers]) => headers === undefined));
});

for (const occupied of [false, true]) {
  test("signed-in discovery with a reused PID and " + (occupied ? "an occupied port" : "a free port"), async t => {
    const { home, file } = temporaryProfile(t);
    const server = createServer((req, res) => res.writeHead(404).end());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = server.address().port;
    const drain = watchCoordinators(home);
    try {
      // The previous daemon's PID belongs to this test, which must not
      // suppress a launch. All cloud requests stay on the fixture server.
      fs.writeFileSync(file, JSON.stringify({ enabled: true, pid: process.pid, port, token: "fixture" }));
      fs.writeFileSync(path.join(home, ".memro", "credentials.json"), JSON.stringify({
        api_url: "http://127.0.0.1:" + port, api_key: "fixture",
      }));
      const env = { HOME: home, USERPROFILE: home, MEMRO_HOME: home, SystemRoot: process.env.SystemRoot,
        MEMRO_LOCAL_PORT: occupied ? String(port) : "0", MEMRO_KEYCHAIN: "off" };
      let launches = 0;
      const start = () => {
        launches++;
        return fileURLToPath(new URL("../src/local.js", import.meta.url));
      };
      const result = discoverCoordinator(start, { localOnly: false, env });
      if (occupied) await assert.rejects(result, { code: "unreachable" });
      else {
        const target = await result;
        const health = await (await fetch(target.url + "/health")).json();
        assert.equal(health.offline_only, false);
        assert.notEqual(health.pid, process.pid);
        assert.equal(health.pid, JSON.parse(fs.readFileSync(file)).pid);
      }
      assert.equal(launches, 1);
      assert.equal(fs.existsSync(path.join(home, ".memro", "local-writer.sqlite")), false);
    } finally {
      await drain();
      server.close();
      server.closeAllConnections();
    }
  });
}

test("a failed signed-in launch without a bind conflict is not a firewall diagnosis", async t => {
  const { file } = temporaryProfile(t);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port: 49001, token: "fixture" }));
  t.mock.method(globalThis, "fetch", async () => { throw Error("refused"); });
  await assert.rejects(discoverCoordinator(() => { throw Error("launch denied"); }, { localOnly: false }),
    { code: "not_running" });
});
