// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "../src/child.js";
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
    const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, MEMRO_HOME: home, MEMRO_LOCAL_PORT: "0",
      CODEX_HOME: path.join(home, ".codex"), SystemRoot: process.env.SystemRoot };
    const output = execFileSync(process.execPath, ["--require", guard, bin, ...args, "--client", "codex"],
      { env, cwd: home, encoding: "utf8", timeout: 30000 });
    assert.equal(fs.existsSync(path.join(home, "attempted")), false);
    assert.match(fs.readFileSync(path.join(home, ".agents", "skills", "memro", "SKILL.md"), "utf8"), /memro-cli agents/);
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
  const env = { PATH: tools + path.delimiter + path.dirname(process.execPath), HOME: home, USERPROFILE: home, MEMRO_HOME: home, MEMRO_LOCAL_PORT: "0",
    CODEX_HOME: path.join(home, ".codex"), SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT };
  // The isolated PATH must still let Node launch cmd.exe for the Windows shim.
  if (process.platform === "win32") {
    env.ComSpec = path.join(process.env.SystemRoot, "System32", "cmd.exe");
  }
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
  assert.doesNotMatch(output, /embeddings use local/);
  assert.ok(fs.existsSync(path.join(env.CODEX_HOME, "hooks.json")));
  const config = path.join(env.CODEX_HOME, "config.toml");
  assert.ok(!fs.existsSync(config) || !/memro-mcp/.test(fs.readFileSync(config, "utf8")), "no memory tools");
});

test("coordination only refuses a tool without hooks before any account step", (t) => {
  const { run } = offlineHome(t);
  assert.throws(() => run("connect", "--offline", "--client", "zed", "--no-memory"), /Zed can't coordinate without memory/);
});

test("connect --ssh --dry-run still starts", (t) => {
  const { run } = offlineHome(t);
  assert.match(run("connect", "--ssh", "buildbox", "--dry-run"), /Would check Node\.js on buildbox/);
});

test("moving an offline machine to an account without memory keeps its memories here", async (t) => {
  const { env } = offlineHome(t);
  fs.mkdirSync(path.join(env.HOME, ".memro"), { recursive: true });
  fs.writeFileSync(path.join(env.HOME, ".memro", "credentials.json"), JSON.stringify({ mode: "local" }));
  const notes = path.join(env.HOME, ".memro", "local-memory.json");
  fs.writeFileSync(notes, JSON.stringify([{ content: "We never deploy on Fridays." }]));
  const http = await import("node:http");
  const posted = [];
  const server = http.createServer((req, res) => {
    posted.push(req.method + " " + req.url);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.url.startsWith("/auth/whoami") ? { agent_id: "agent-1", auth: "api_key" } : {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const api = `http://127.0.0.1:${server.address().port}`;
  const connect = (...args) => new Promise((resolve, reject) => execFile(process.execPath, [bin, "connect", "--api", api, "--key", "memro_sk_test", "--client", "codex", ...args],
    { env, cwd: env.HOME, timeout: 30000, encoding: "utf8" }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout))));
  assert.match(await connect("--no-memory"), /Offline memories stay on this machine/);
  assert.ok(!posted.some((p) => p.includes("/memories/batch")), "offline memories were uploaded: " + posted.join(", "));
  assert.ok(fs.existsSync(notes), "the offline memory file was moved");

  // A sign-in saves the account, so the machine no longer looks offline. A later
  // connect with memory must still move what was kept back.
  fs.writeFileSync(path.join(env.HOME, ".memro", "credentials.json"), JSON.stringify({ api_url: api, mcp_url: api + "/mcp", agent_id: "agent-1", api_key: "memro_sk_test" }));
  assert.match(await connect(), /Moved 1 offline memory into your account/);
  assert.ok(posted.some((p) => p.includes("/memories/batch")), "kept memories were never moved: " + posted.join(", "));
  assert.ok(!fs.existsSync(notes), "the moved file is set aside so it is never sent twice");
});

test("a folder or a plain file named like a tool is not that tool", async (t) => {
  const { onPath } = await import("../src/workspace.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onpath "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));
  fs.mkdirSync(path.join(dir, "memro-folder-tool"));
  fs.writeFileSync(path.join(dir, "memro-plain-tool"), "", { mode: 0o644 });
  fs.writeFileSync(path.join(dir, "memro-real-tool"), "#!/bin/sh\n", { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => { process.env.PATH = saved; });
  assert.equal(onPath("memro-folder-tool"), false);
  if (process.platform !== "win32") {
    assert.equal(onPath("memro-plain-tool"), false);
    assert.equal(onPath("memro-real-tool"), true);
  }
});

// What developers hit setting up locally (#571): each case runs the real CLI.
test("without a terminal or flags, connect says what to pass instead of hanging", (t) => {
  const { env } = offlineHome(t);
  const result = spawnSync(process.execPath, [bin, "connect", "--offline"],
    { env, cwd: env.HOME, encoding: "utf8", timeout: 6500 });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr.trim(), /^.*connect --offline --client codex.*--yes.*$/);
  assert.ok(!fs.existsSync(path.join(env.HOME, ".memro", "credentials.json")));
});

test("offline setup reports a restricted profile in one line", t => {
  const { env } = offlineHome(t);
  const guard = path.join(env.HOME, "read-only.cjs");
  fs.writeFileSync(guard, `
    const fs = require("node:fs");
    const mkdir = fs.mkdirSync;
    fs.mkdirSync = function(dir, ...args) {
      if (dir === require("node:path").join(process.env.MEMRO_HOME, ".memro")) {
        throw Object.assign(Error("private path"), { code: "EPERM" });
      }
      return mkdir(dir, ...args);
    };
  `);
  const r = spawnSync(process.execPath, ["--require", guard, bin, "connect", "--offline", "--client", "codex"],
    { env, cwd: env.HOME, encoding: "utf8", timeout: 6500 });
  assert.ifError(r.error);
  assert.equal(r.status, 1);
  assert.match(r.stderr.trim(), /^.*write access.*writable MEMRO_HOME.*$/);
  assert.doesNotMatch(r.stdout + r.stderr, /private path|Setup complete/);
});

test("an account key in the environment is never replaced by offline mode", (t) => {
  const { env } = offlineHome(t);
  const output = execFileSync(process.execPath, [bin, "connect", "--offline", "--client", "codex"],
    { env: { ...env, MEMRO_API_KEY: "memro_sk_existing" }, cwd: env.HOME, encoding: "utf8", timeout: 30000 });
  assert.match(output, /connected to a Memro account/);
  assert.ok(!fs.existsSync(path.join(env.HOME, ".memro", "credentials.json")), "credentials were written");
});

test("an unavailable keychain cannot turn a saved account into a new offline install", t => {
  const { env } = offlineHome(t);
  const root = path.join(env.HOME, ".memro");
  fs.mkdirSync(root);
  const saved = JSON.stringify({ api_key_store: "keychain", api_url: "https://example.invalid" });
  const credentials = path.join(root, "credentials.json");
  fs.writeFileSync(credentials, saved);
  const guard = path.join(env.HOME, "guard.cjs");
  fs.writeFileSync(guard, `
    for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", { value: true });
    global.fetch = () => process.exit(88);
  `);
  for (const args of [["--require", guard, bin, "connect", "--offline"], [bin, "offline", "--client", "codex"]]) {
    const output = execFileSync(process.execPath, args, { env: { ...env, MEMRO_KEYCHAIN: "off" },
      cwd: env.HOME, encoding: "utf8", timeout: 15000 });
    assert.match(output, /connected to a Memro account/);
    assert.doesNotMatch(output, /Where should Memro|How should Memro search/);
    assert.equal(fs.readFileSync(credentials, "utf8"), saved);
    assert.equal(fs.existsSync(path.join(root, "light-search.json")), false);
    assert.equal(fs.existsSync(path.join(root, "local.json")), false);
    assert.equal(fs.existsSync(env.CODEX_HOME), false);
  }
});

test("running connect twice sets each tool up once", (t) => {
  const { env, run } = offlineHome(t);
  run("connect", "--offline", "--client", "codex");
  run("connect", "--offline", "--client", "codex");
  const config = fs.readFileSync(path.join(env.CODEX_HOME, "config.toml"), "utf8");
  assert.equal(config.match(/^\[mcp_servers\.memro\]/gm)?.length, 1, config);
  const hooks = fs.readFileSync(path.join(env.CODEX_HOME, "hooks.json"), "utf8");
  for (const event of Object.keys(JSON.parse(hooks).hooks || {})) {
    const commands = JSON.parse(hooks).hooks[event].flatMap((h) => h.hooks || []).map((h) => h.command).filter((c) => /memro/.test(c));
    assert.equal(new Set(commands).size, commands.length, `${event} has a duplicate Memro hook`);
  }
});

test("a broken tool config is reported, kept, and does not stop the other tools", (t) => {
  const { env, run } = offlineHome(t);
  fs.mkdirSync(env.CODEX_HOME, { recursive: true });
  const broken = "this is [not valid toml\n";
  fs.writeFileSync(path.join(env.CODEX_HOME, "config.toml"), broken);
  fs.mkdirSync(path.join(env.HOME, ".gemini"), { recursive: true });
  fs.writeFileSync(path.join(env.HOME, ".gemini", "settings.json"), "{}");
  let output = "";
  try { output = run("connect", "--offline", "--client", "codex,gemini"); } catch (err) { output = String(err.stdout) + String(err.stderr); }
  assert.match(output, /Gemini CLI\s+Local memory/, output);
  const kept = fs.readdirSync(env.CODEX_HOME).filter((f) => f.startsWith("config.toml")).map((f) => fs.readFileSync(path.join(env.CODEX_HOME, f), "utf8"));
  assert.ok(kept.includes(broken), "the broken config was lost: " + fs.readdirSync(env.CODEX_HOME).join(", "));
});

test("a tool that is installed but doesn't start gets a reinstall hint", (t) => {
  const { env, run } = offlineHome(t);
  const tools = env.PATH.split(path.delimiter)[0];
  fs.writeFileSync(path.join(tools, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(path.join(tools, "codex.cmd"), "@exit /b 1\r\n");
  const output = run("connect", "--offline", "--client", "codex");
  assert.match(output, /Codex is installed but doesn't start\. Reinstall it with: npm install -g @openai\/codex/);
});

async function fakeAccount(t) {
  const http = await import("node:http");
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.method + " " + req.url);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.url.startsWith("/auth/whoami") ? { agent_id: "agent-1", auth: "api_key" } : {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { api: `http://127.0.0.1:${server.address().port}`, seen };
}
const runAsync = (env, ...args) => new Promise((resolve, reject) => execFile(process.execPath, [bin, ...args],
  { env, cwd: env.HOME, timeout: 30000, encoding: "utf8" }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout))));

test("no /hooks reminder when Codex's hooks were not installed", async (t) => {
  const { env } = offlineHome(t);
  const { api } = await fakeAccount(t);
  const output = await runAsync(env, "connect", "--api", api, "--key", "memro_sk_test", "--client", "codex");
  assert.match(output, /Agent reporting needs the same key/);
  assert.doesNotMatch(output, /run \/hooks once/);
});

test("coordination only with nothing to coordinate stops before signing in", async (t) => {
  const { env } = offlineHome(t);
  for (const f of ["codex", "codex.cmd"]) fs.rmSync(path.join(env.PATH.split(path.delimiter)[0], f));
  const { api, seen } = await fakeAccount(t);
  const output = await runAsync({ ...env, MEMRO_NO_CLAUDE_CLI: "1" }, "connect", "--api", api, "--yes", "--no-memory");
  assert.match(output, /No tools selected\. Nothing changed\./);
  assert.deepEqual(seen, [], "it contacted the server");
});

test("a failed hook install never strands a new client in automatic Lite", t => {
  const { env, run } = offlineHome(t);
  fs.mkdirSync(env.CODEX_HOME, { recursive: true });
  const config = path.join(env.CODEX_HOME, "config.toml");
  fs.writeFileSync(path.join(env.CODEX_HOME, "hooks.json"), "{");
  assert.match(run("offline", "--client", "codex"), /No tool was configured/);
  assert.ok(!fs.existsSync(config) || !fs.readFileSync(config, "utf8").includes("--tools=lite"));
  run("offline", "--client", "codex", "--no-hooks");
  assert.doesNotMatch(fs.readFileSync(config, "utf8"), /--tools=lite/);
});

test("disabled hooks keep manual tools unless Lite is explicit", t => {
  const { env, run } = offlineHome(t);
  const dir = path.join(env.HOME, ".claude");
  fs.mkdirSync(dir, { recursive: true });
  const settings = path.join(dir, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ disableAllHooks: true }));
  const args = () => JSON.parse(fs.readFileSync(path.join(env.HOME, ".claude.json"), "utf8")).mcpServers.memro.args;
  assert.match(run("offline", "--client", "claude-code"), /Automatic coordination is off/);
  assert.equal(args().includes("--tools=lite"), false);
  run("offline", "--client", "claude-code", "--tools", "lite");
  assert.equal(args().includes("--tools=lite"), true);
  assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).disableAllHooks, true);
});

test("recall --sources adds bounded public origin fields without changing the search", async t => {
  const http = await import("node:http");
  const urls = [];
  const server = http.createServer((req, res) => {
    urls.push(req.url);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ results: [
      { memory_id: "a", content: "one", scope: "team", author: "team@example.test", saved_by: "codex:writer", session_id: "abc", evidence: "tests_passed", valid_from: "2024-01-01T00:00:00Z", valid_until: "2024-02-01T00:00:00Z" },
      { memory_id: "b", content: "two", scope: "personal", author: "private@example.test", saved_by: "user\n\x1b[31mmemro_sk_secret", evidence: "unverified" },
      { memory_id: "c", content: "three", metadata: { saved_by: "hidden" }, evidence: "forged" },
    ] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { env } = offlineHome(t);
  const args = ["--ids", "topic", "--api", "http://127.0.0.1:" + server.address().port, "--key", "memro_sk_test"];
  const plain = await runAsync(env, "recall", ...args);
  const withSources = await runAsync(env, "recall", "--sources", ...args);
  assert.equal(urls.length, 2);
  assert.equal(urls[0], urls[1]);
  assert.equal(withSources.split("\n").filter(line => !line.includes("↳")).join("\n"), plain);
  assert.match(withSources, /team · author "team@example.test" · writer "codex:writer" · session "abc" · tests passed/);
  assert.match(withSources, /personal · writer "user \[redacted\]" · unverified/);
  assert.match(withSources, /effective from 2024-01-01T00:00:00Z · until 2024-02-01T00:00:00Z \(exclusive\)/);
  assert.match(withSources, /source unavailable/);
  assert.doesNotMatch(withSources, /private@example|memro_sk_|\x1b|hidden|forged|person supplied/);
});

test("recall --ids accepts server memory_id and local id", async t => {
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ results: [{ memory_id: "from-server", content: "one" }, { id: "local-id", content: "two" }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { env } = offlineHome(t);
  const output = await runAsync(env, "recall", "--ids", "example", "--api", "http://127.0.0.1:" + server.address().port,
    "--key", "memro_sk_test");
  assert.match(output, /^from-server  undated  one/m);
  assert.match(output, /^local-id  undated  two/m);
});

test("connecting again keeps the tool set chosen with --tools", async (t) => {
  const { env } = offlineHome(t);
  const { api } = await fakeAccount(t);
  const key = { ...env, MEMRO_API_KEY: "memro_sk_test" };
  await runAsync(key, "connect", "--api", api, "--client", "codex", "--tools", "lite");
  const tools = () => fs.readFileSync(path.join(env.CODEX_HOME, "config.toml"), "utf8").match(/tools=(\w+)/)?.[1];
  assert.equal(tools(), "lite");
  await runAsync(key, "connect", "--api", api, "--client", "codex");
  assert.equal(tools(), "lite", "a plain reconnect reset the tool set");
  await runAsync(key, "connect", "--api", api, "--client", "codex", "--tools", "full");
  assert.equal(tools(), "full");
});

test("connect --ssh passes --tools to the remote machine", (t) => {
  const { run } = offlineHome(t);
  assert.match(run("connect", "--ssh", "buildbox", "--dry-run", "--tools", "lite"), /connect --yes --tools lite on the remote host/);
});

test("disconnecting an offline machine mentions no key or dashboard", (t) => {
  const { env, run } = offlineHome(t);
  run("connect", "--offline", "--client", "codex");
  const output = execFileSync(process.execPath, [bin, "disconnect", "--yes"],
    { env: { ...env, MEMRO_API_KEY: "memro_sk_in_env" }, cwd: env.HOME, encoding: "utf8", timeout: 30000 });
  assert.match(output, /Turned off offline mode\. Memories saved on this machine stay in ~[\\/]\.memro/);
  assert.doesNotMatch(output, /dashboard|Revoke/, "a key in the environment doesn't make this an account");
});

test("non-interactive offline connect explains keyword recall and how to enable the local model", (t) => {
  const { env, run } = offlineHome(t);
  const settings = path.join(env.HOME, ".memro", "light-search.json");
  const output = run("connect", "--offline", "--client", "codex");
  assert.match(output, /keyword search.*matches words.*paraphrases.*npx memro-cli embeddings use local --model Xenova\/bge-small-en-v1\.5 --yes/);
  assert.equal(fs.existsSync(settings), false, "showing the command must not change the search mode");

  fs.writeFileSync(settings, JSON.stringify({ provider: "local", model: "Xenova/bge-small-en-v1.5" }));
  assert.doesNotMatch(run("offline", "--client", "codex"), /embeddings use local|keyword search/);
});

test("Light reconnect discloses saved providers without starting them or printing settings", (t) => {
  const { env, run } = offlineHome(t);
  const dir = path.join(env.HOME, ".memro");
  const first = run("connect", "--offline", "--client", "codex");
  assert.match(first, /keyword search/);
  assert.match(first, /Configuration verified/);
  assert.doesNotMatch(first, /Local demo|memro-cli (tour|remember|recall|embeddings status)|★/);
  assert.match(first, /run \/hooks once/);
  const settings = path.join(dir, "light-search.json");
  for (const [provider, label] of [["openai", "OpenAI"], ["voyage", "Voyage AI"]]) {
    const saved = JSON.stringify({ provider, api_key: "private-value" });
    fs.writeFileSync(settings, saved);
    const output = run("offline", "--client", "codex");
    assert.match(output, new RegExp("notes and searches may be sent to " + label));
    assert.match(output, /API charges may apply/);
    assert.match(output, /embeddings use keywords/);
    assert.doesNotMatch(output, /private-value|Offline on this computer/);
    assert.equal(fs.readFileSync(settings, "utf8"), saved);
  }
  fs.writeFileSync(settings, "{private-value");
  const bad = run("offline", "--client", "codex");
  assert.match(bad, /Cannot verify search settings/);
  assert.doesNotMatch(bad, /private-value|keyword search/);
});

test("CLI and MCP share a conversation ID only for a known session", async t => {
  const http = await import("node:http");
  const saves = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    saves.push(JSON.parse(body));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ id: "saved" }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { env } = offlineHome(t);
  const args = ["remember", "invoice policy", "--api", "http://127.0.0.1:" + server.address().port, "--key", "memro_sk_test"];
  await runAsync(env, ...args, "--from", "codex:1234abcd");
  await runAsync(env, ...args);
  assert.equal(saves[0].saved_by, "codex:1234abcd");
  assert.equal(saves[0].session_id, "7b2f7911-206b-508b-80fc-8db398593a25");
  assert.equal(saves[1].session_id, undefined);
});
