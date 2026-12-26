// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// --api, --local and --staging name the server, whatever account is saved, and
// a saved key only ever goes to the server it was made for.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-api-flag-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.MEMRO_HOOKS_DIR = path.join(home, ".memro", "hooks");
for (const k of ["MEMRO_API_KEY", "MEMRO_API_URL", "MEMRO_HUMAN_SESSION_TOKEN"]) delete process.env[k];
fs.mkdirSync(path.join(home, ".memro"), { recursive: true });
const { main } = await import("../src/cli.js");

const SAVED = { api_url: "https://api.memro.co", mcp_url: "https://mcp.memro.co/mcp", agent_id: "saved-agent-0001", api_key: "memro_sk_saved" };
const save = (creds) => fs.writeFileSync(path.join(home, ".memro", "credentials.json"), JSON.stringify(creds));
beforeEach(() => save(SAVED));

/** Run a command against a fake network: what it printed, and each request's server and key. */
async function cli(...argv) {
  const calls = [];
  const out = [];
  const { fetch } = globalThis;
  const { log } = console;
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${new URL(String(url)).origin} ${init.headers?.Authorization || "no key"}`);
    return new Response("{}", { status: 200 });
  };
  console.log = (s) => out.push(String(s));
  let error = "";
  try { await main(argv); } catch (err) { error = err.message; } finally {
    globalThis.fetch = fetch;
    console.log = log;
    process.exitCode = 0; // `claim` sets 2 when the fake server grants nothing
  }
  return { calls: [...new Set(calls)], out: out.join("\n"), error };
}

const COMMANDS = [["status"], ["agents"], ["send", "codex:12345678", "hi"], ["remember", "a fact"], ["recall", "a fact"], ["claim", "port/3000"], ["release", "a/b.js"], ["summary"]];

test("a named server gets the request and the key given for it, not the saved account's server", async () => {
  for (const command of COMMANDS) {
    const { calls } = await cli(...command, "--local", "--key", "memro_sk_mine");
    assert.deepEqual(calls, ["http://localhost:8081 Bearer memro_sk_mine"], command[0]);
  }
});

test("the saved key is never sent to another server", async () => {
  for (const command of COMMANDS) {
    const { calls, error } = await cli(...command, "--api", "https://memro.example.com");
    assert.deepEqual(calls, [], command[0]);
    assert.match(error, /No saved key for https:\/\/memro\.example\.com\. Pass --key/, command[0]);
  }
});

test("without a server flag, or with the saved server named, the saved account is used", async () => {
  for (const flags of [[], ["--api", "https://api.memro.co/"]]) {
    for (const command of COMMANDS) {
      const { calls } = await cli(...command, ...flags);
      assert.deepEqual(calls, ["https://api.memro.co Bearer memro_sk_saved"], command[0]);
    }
  }
});

test("status on another server doesn't show the saved account's details", async () => {
  const { out } = await cli("status", "--local", "--key", "memro_sk_mine");
  assert.match(out, /API: +http:\/\/localhost:8081/);
  assert.doesNotMatch(out, /saved-agent|mcp\.memro\.co/);
});

test("an offline machine reaches a named server only with a key for it", async () => {
  save({ mode: "local" });
  assert.deepEqual((await cli("agents", "--local", "--key", "memro_sk_mine")).calls, ["http://localhost:8081 Bearer memro_sk_mine"]);
  const refused = await cli("agents", "--local");
  assert.match(refused.error, /No saved key for http:\/\/localhost:8081/);
  assert.deepEqual(refused.calls, []);
});

test("board and run refuse a server this machine isn't connected to", async () => {
  for (const command of [["board"], ["run", "codex", "a task"]]) {
    const { calls, error } = await cli(...command, "--local", "--key", "memro_sk_mine");
    assert.match(error, /works with the server this machine is connected to, not http:\/\/localhost:8081/);
    assert.deepEqual(calls, []);
  }
});
