// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// --api, --local and --staging name the server, whatever account is saved, and
// a saved key only ever goes to the server it was made for.
import { tempDir } from "../test-support/temp.js";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "../src/child.js";
import "../test-support/workspace-env.js";

const home = tempDir("memro-api-flag-");
process.env.MEMRO_HOME = process.env.HOME = home;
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

test("board and run use the saved server with an environment key and no URL", async (t) => {
  save({ ...SAVED, api_url: "https://staging.example.com" });
  process.env.MEMRO_API_KEY = "memro_sk_env";
  process.env.MEMROD_BIN = path.join(home, "absent-memrod");
  t.after(() => { delete process.env.MEMRO_API_KEY; delete process.env.MEMROD_BIN; });
  for (const command of ["board", "run"]) {
    const result = await cli(command, "--api", SAVED.api_url);
    assert.match(result.error, /works with the server this machine is connected to/);
  }
});

test("board and run refuse a server this machine isn't connected to", async () => {
  for (const command of [["board"], ["run", "codex", "a task"]]) {
    const { calls, error } = await cli(...command, "--local", "--key", "memro_sk_mine");
    assert.match(error, /works with the server this machine is connected to, not http:\/\/localhost:8081/);
    assert.deepEqual(calls, []);
  }
});

test("MEMRO_API_URL names the server for commands and hooks alike, without the saved key", async (t) => {
  const { loadConfig } = await import("../src/hook.js");
  const { cloudConfig } = await import("../src/local.js");
  t.after(() => { delete process.env.MEMRO_API_URL; delete process.env.MEMRO_API_KEY; });
  process.env.MEMRO_API_URL = "https://memro.example.com/";
  for (const command of COMMANDS) {
    const { calls, error } = await cli(...command);
    assert.deepEqual(calls, [], command[0]);
    assert.match(error, /No saved key for https:\/\/memro\.example\.com/, command[0]);
  }
  assert.equal(loadConfig(), null);
  assert.equal(cloudConfig(), null);

  process.env.MEMRO_API_KEY = "memro_sk_env";
  const there = { api: "https://memro.example.com", apiKey: "memro_sk_env" };
  assert.deepEqual((await cli("agents")).calls, ["https://memro.example.com Bearer memro_sk_env"]);
  assert.deepEqual(loadConfig(), there);
  assert.deepEqual(cloudConfig(), there);

  delete process.env.MEMRO_API_KEY;
  process.env.MEMRO_API_URL = "https://api.memro.co/";
  assert.deepEqual((await cli("agents")).calls, ["https://api.memro.co Bearer memro_sk_saved"]);
  assert.deepEqual(loadConfig(), { api: "https://api.memro.co", apiKey: "memro_sk_saved" });

  process.env.MEMRO_API_URL = "https://memro.example.com";
  save({ mode: "local" });
  assert.equal(loadConfig().localOnly, true, "an offline machine stays offline");
  assert.equal((await cli("agents")).calls.some((c) => c.includes("example.com")), false);
});

test("the Claude Code plugin's session hook sends a saved key only to its own server", async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(req.headers.authorization); res.end("{}"); });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => server.close());
  const here = `http://127.0.0.1:${server.address().port}`;
  const hook = fileURLToPath(new URL("../../integrations/claude-code/hooks/session-start.mjs", import.meta.url));
  const start = (env) => new Promise((done) => {
    const child = spawn(process.execPath, [hook], { env: { ...process.env, ...env }, stdio: ["pipe", "ignore", "ignore"] });
    child.on("close", done);
    child.stdin.end(JSON.stringify({ cwd: home, source: "startup" }));
  });
  await start({ MEMRO_API_URL: here });
  assert.deepEqual(seen, [], "the saved key is for api.memro.co");
  save({ ...SAVED, api_url: here });
  await start({});
  assert.ok(seen.length > 0, "a saved self-hosted server is used without the variable");
  assert.deepEqual([...new Set(seen)], ["Bearer memro_sk_saved"]);
});

test("connect again moves offline memories that an earlier upload left behind", async (t) => {
  const file = path.join(home, ".memro", "local-memory.json");
  fs.writeFileSync(file, JSON.stringify([{ id: "a", content: "deploys go out on Tuesdays" }]));
  t.after(() => fs.rmSync(file, { force: true }));
  const { fetch } = globalThis;
  const routes = [];
  globalThis.fetch = async (url) => { routes.push(new URL(String(url)).pathname); return new Response("{}", { status: 200 }); };
  const { log } = console;
  const write = process.stdout.write;
  console.log = () => {};
  process.stdout.write = () => true;
  try { await main(["connect", "--yes", "--client", "cursor", "--no-hooks", "--no-instructions"]); } finally {
    globalThis.fetch = fetch;
    console.log = log;
    process.stdout.write = write;
  }
  assert.ok(routes.includes("/memories/batch"), routes.join(" "));
  assert.equal(fs.existsSync(file), false);
});

test("status --staging skips the connected machine's daemon and uses only the staging key", async (t) => {
  const previous = process.env.MEMROD_BIN;
  const cwd = process.cwd();
  const marker = path.join(home, "daemon-probed");
  fs.writeFileSync(path.join(home, "status"), 'require("node:fs").writeFileSync("daemon-probed", "yes")');
  t.after(() => {
    process.chdir(cwd);
    if (previous === undefined) delete process.env.MEMROD_BIN;
    else process.env.MEMROD_BIN = previous;
  });
  process.chdir(home);
  process.env.MEMROD_BIN = process.execPath;
  const refused = await cli("status", "--staging");
  assert.deepEqual(refused.calls, []);
  assert.match(refused.error, /No saved key/);
  const named = await cli("status", "--staging", "--key", "memro_sk_test");
  assert.deepEqual(named.calls, ["https://api-staging.memro.co Bearer memro_sk_test"]);
  assert.equal(fs.existsSync(marker), false);
  await cli("status");
  assert.equal(fs.existsSync(marker), true);
});

test("signed-in status requires a Memro server entry, not a mention of its name (#72)", async (t) => {
  const codex = path.join(home, "status-codex");
  const claude = path.join(home, ".claude.json");
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codex;
  t.after(() => {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
    fs.rmSync(claude, { force: true });
  });
  fs.mkdirSync(codex);
  const toml = path.join(codex, "config.toml");
  fs.writeFileSync(toml, "# [mcp_servers.memro]\n[mcp_servers.other]\ncommand = 'memro-example'\n");
  fs.writeFileSync(claude, JSON.stringify({ mcpServers: { "memro-example": { url: SAVED.mcp_url } } }));
  const before = await cli("status");
  assert.equal(before.error, "");
  assert.doesNotMatch(before.out, /^Tools: .*(?:Claude Code|Codex)/m);
  fs.appendFileSync(toml, '\n[mcp_servers.memro]\nurl = "https://mcp.memro.co/mcp"\n');
  fs.writeFileSync(claude, JSON.stringify({ mcpServers: { memro: { url: SAVED.mcp_url } } }));
  const after = await cli("status");
  assert.equal(after.error, "");
  assert.match(after.out, /^Tools: .*Codex/m);
  assert.match(after.out, /^Tools: .*Claude Code/m);
});
