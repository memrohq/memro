// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-connect-star-"));
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  // These tests cover the star invitation, with the short command already installed.
  fs.writeFileSync(path.join(bin, process.platform === "win32" ? "memro.cmd" : "memro"), "", { mode: 0o755 });
  const previous = process.env;
  process.env = { ...previous, HOME: home, USERPROFILE: home, MEMRO_HOME: home,
    CODEX_HOME: path.join(home, ".codex"), NO_COLOR: "1", MEMRO_KEYCHAIN: "off",
    MEMRO_NO_UPDATE_CHECK: "1", MEMRO_DISABLE_AUTO_UPDATE: "1", PATH: bin, npm_config_prefix: path.join(home, "prefix") };
  for (const key of ["MEMRO_API_KEY", "MEMRO_HOOKS_DIR", "CI"]) delete process.env[key];
  t.after(() => {
    process.env = previous;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  function set(stream, key, value) {
    const original = Object.getOwnPropertyDescriptor(stream, key);
    Object.defineProperty(stream, key, { configurable: true, writable: true, value });
    t.after(() => original ? Object.defineProperty(stream, key, original) : delete stream[key]);
  }
  set(process.stdin, "isTTY", true);
  set(process.stdout, "isTTY", true);
  set(process.stdout, "columns", 40);
  const { main } = await import("../src/cli.js");
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(String(url));
    return Response.json({ agent_id: "test" });
  });
  let output = "";
  t.mock.method(process.stdout, "write", chunk => { output += chunk; return true; });
  const run = async (...args) => {
    output = "";
    await main(args);
    return output;
  };
  const connect = (...args) => run("connect", "--client", "codex", "--no-instructions", ...args);
  return { home, run, connect, calls };
}

test("offline setup verifies configuration without a demo and invites once after the next steps", async t => {
  const { connect, run, calls } = await fixture(t);
  const first = await connect("--offline");
  assert.match(first, /Configuration verified[\s\S]+Restart .* to load Memro\.[\s\S]+run \/hooks once[\s\S]+★ A GitHub star helps more developers like you discover Memro\./);
  const prompt = "Ask me how to run tests in this project. Save my answer in Memro for this project, then recall it and show me what you found.";
  assert.ok(first.includes(prompt));
  assert.ok(first.indexOf("Restart ") < first.indexOf(prompt) && first.indexOf(prompt) < first.indexOf("★"));
  assert.ok(first.includes("https://github.com/memrohq/memro"));
  assert.doesNotMatch(first, /Local demo|Saved and recalled|handoff|memro-cli (tour|demo)/);
  assert.equal(first.split("★").length, 2);
  assert.doesNotMatch(await connect("--offline"), /★|Ask me how to run tests/);
  assert.deepEqual(calls, []);
  assert.match(await run("demo"), /Local demo · temporary data/);
});

test("unattended and stopped setups leave the invitation for a verified interactive setup", async t => {
  const { connect, home, calls } = await fixture(t);
  process.env.CI = "true";
  assert.doesNotMatch(await connect("--offline"), /★|Ask me how to run tests/);
  delete process.env.CI;
  process.stdout.isTTY = false;
  assert.doesNotMatch(await connect("--offline"), /★|Ask me how to run tests/);
  process.stdout.isTTY = true;
  assert.doesNotMatch(await connect("--offline", "--yes"), /★|Ask me how to run tests/);
  const file = path.join(home, ".memro", "credentials.json");
  fs.writeFileSync(file, JSON.stringify({ api_key: "memro_sk_test" }));
  assert.doesNotMatch(await connect("--offline"), /★|Configuration verified/);
  fs.unlinkSync(file);
  const cloud = await connect("--key", "memro_sk_test", "--no-hooks");
  assert.match(cloud, /Configuration verified[\s\S]+Ask me how to run tests[\s\S]+★/);
  assert.doesNotMatch(cloud, /memro_sk_test|\/hooks/);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/auth\/whoami$/);
  assert.doesNotMatch(await connect("--offline"), /★|Ask me how to run tests/);
});

test("a missing config or partial setup cannot claim success or consume the invitation", async t => {
  const { run, connect } = await fixture(t);
  const { findClient } = await import("../src/clients.js");
  const add = t.mock.method(findClient("cursor"), "add", () => {});
  const setup = clients => run("connect", "--offline", "--client", clients, "--no-hooks");
  const failed = await setup("cursor");
  assert.match(failed, /No tool was configured/);
  assert.doesNotMatch(failed, /★|Configuration verified|Restart/);
  const partial = await setup("cursor,codex");
  assert.match(partial, /memro doctor/);
  assert.doesNotMatch(partial, /★|Configuration verified|Setup complete|Ask me how to run tests/);
  add.mock.restore();
  assert.match(await connect("--offline"), /★/);
});

test("a stale launcher with the right filename does not pass verification", async t => {
  const { connect } = await fixture(t);
  const { findClient } = await import("../src/clients.js");
  const codex = findClient("codex");
  const add = codex.add;
  t.mock.method(codex, "add", ({ stdio }, options) =>
    add({ stdio: { ...stdio, args: ["stale/memro-mcp.mjs", ...stdio.args.slice(1)] } }, options));
  const stale = await connect("--offline");
  assert.match(stale, /No tool was configured/);
  assert.doesNotMatch(stale, /★|Configuration verified/);
});

test("a warning about disabled hooks defers the invitation until a clean run", async t => {
  const { home, run } = await fixture(t);
  const settings = path.join(home, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ disableAllHooks: true }));
  const setup = (...args) => run("connect", "--offline", "--client", "claude-code", ...args);
  const disabled = await setup();
  assert.match(disabled, /memro doctor/);
  assert.doesNotMatch(disabled, /★|Configuration verified/);
  assert.match(await setup("--no-hooks"), /★/);
});

test("coordination-only setup never suggests saving through an unconfigured memory tool", async t => {
  const { connect, calls } = await fixture(t);
  const output = await connect("--offline", "--no-memory");
  assert.match(output, /Configuration verified/);
  assert.doesNotMatch(output, /Ask me how to run tests/);
  assert.match(await connect("--offline"), /Ask me how to run tests/);
  assert.deepEqual(calls, []);
});
